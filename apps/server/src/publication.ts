import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

const required = [
  "manuscript.md",
  "manuscript.tex",
  "references.bib",
  "integrity-report.json",
  "provenance.json",
  "export-report.json",
];

export function verifyPublication(
  directory: string,
  expected?: Record<string, string>,
) {
  const root = path.resolve(directory);
  const stat = fs.lstatSync(root);
  if (!stat.isDirectory() || stat.isSymbolicLink())
    throw Error("Invalid publication directory");
  const files = new Set(fs.readdirSync(root));
  const file = (name: string) => {
    if (!files.has(name) || !fs.lstatSync(path.join(root, name)).isFile())
      throw Error("Missing or invalid file: " + name);
    return path.join(root, name);
  };
  const sums = file("checksums.sha256");
  if (fs.statSync(sums).size > 1024 * 1024)
    throw Error("Oversized checksum manifest");
  const hashes: Record<string, string> = Object.create(null);
  const block = Buffer.alloc(1024 * 1024);
  for (const line of fs.readFileSync(sums, "utf8").trimEnd().split(/\r?\n/)) {
    const match = /^([0-9a-f]{64})  ([\w.-]+)$/.exec(line);
    if (
      !match ||
      (!required.includes(match[2]) && match[2] !== "manuscript.pdf" &&
        !/^asset-[a-f0-9]{64}\.(svg|png|jpg|webp|pdf|json|csv|bin)$/.test(
          match[2],
        )) ||
      hashes[match[2]]
    )
      throw Error("Invalid checksum manifest");
    const [, wanted, name] = match;
    const fd = fs.openSync(file(name), "r"),
      hash = createHash("sha256");
    try {
      let count;
      while ((count = fs.readSync(fd, block)) > 0)
        hash.update(block.subarray(0, count));
    } finally {
      fs.closeSync(fd);
    }
    hashes[name] = hash.digest("hex");
    if (hashes[name] !== wanted || (expected && expected[name] !== wanted))
      throw Error("Digest mismatch: " + name);
  }
  if (
    files.size !== Object.keys(hashes).length + 1 ||
    (expected && Object.keys(expected).length !== Object.keys(hashes).length) ||
    required.some((name) => !hashes[name])
  )
    throw Error("Incomplete or unexpected publication content");
  const report = JSON.parse(
    fs.readFileSync(file("export-report.json"), "utf8"),
  );
  for (const name of Object.keys(hashes))
    if (name !== "export-report.json" && report.hashes?.[name] !== hashes[name])
      throw Error("Export report mismatch: " + name);
  if (Object.keys(report.hashes).length !== Object.keys(hashes).length - 1)
    throw Error("Unexpected export report content");
  const { tex } = JSON.parse(fs.readFileSync(file("provenance.json"), "utf8"));
  if (tex || hashes["manuscript.pdf"]) {
    if (!hashes["manuscript.pdf"] || tex?.pdfDigest !== hashes["manuscript.pdf"] ||
        tex.sourceDigest !== hashes["manuscript.tex"] ||
        ![tex.engineHash, tex.bundleHash, ...('noticesHash' in tex ? [tex.noticesHash] : [])].every(h => /^[a-f0-9]{64}$/.test(h)))
      throw Error("Inconsistent PDF provenance");
  }
  return { verified: true, hashes };
}
