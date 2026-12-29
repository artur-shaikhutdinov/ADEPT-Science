import fs from "node:fs";
import path from "node:path";
import { fileDigest, download } from "./archives.ts";
const targets: Record<string, [string, string, string]> = {
  "win32-x64": [
    "x86_64-pc-windows-msvc.zip",
    "4599e5fcab7f4eb1c1524c2ead0a95f825971b5d32015cdc22477193b4b7e27f",
    "299606d5465efeb44be5601366c4867e668ca0bad96cf3d4e25654f8e271853c",
  ],
  "linux-x64": [
    "x86_64-unknown-linux-gnu.tar.gz",
    "5ef099434875a9c9178db4c6d058b829f9b0619aaf9258ee38dec848acc216b9",
    "797beeb1244d07a6887942f85b32b5c03339c5a69adbb24ffa6ca747eb6bd5e4",
  ],
  "darwin-x64": [
    "x86_64-apple-darwin.tar.gz",
    "07fdb9ee2c47f75a690aa112499a47795d16f4d4c6003e1fb039d129a7f75f45",
    "bc2d0b6e303237480fe03080469f758748775a3f84d84c979e6ecce0517f425e",
  ],
  "darwin-arm64": [
    "aarch64-apple-darwin.tar.gz",
    "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1",
    "168e74a381e01c4d6d322f04dc72ab08fec416cbfb3aaa7805f209231f61acf6",
  ],
};
export function managerArtifacts(target: string) {
  const config = targets[target];
  if (!config) throw Error("Unsupported manager target");
  const [suffix, uv, elan] = config;
  return [
    { name: "uv", file: "uv-" + suffix, sha256: uv, version: "0.14.0", repo: "astral-sh/uv" },
    { name: "elan", file: "elan-" + suffix, sha256: elan, version: "v4.5.0", repo: "leanprover/elan" },
  ];
}
export async function prepareManager(
  dir: string,
  artifact: ReturnType<typeof managerArtifacts>[number],
  bundled = false,
  signal?: AbortSignal,
) {
  const { file, sha256, repo, version } = artifact;
  const dest = path.join(dir, file);
  if (!bundled) {
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(dest))
      await download("https://github.com/" + repo + "/releases/download/" + version + "/" + file, dest, sha256, signal);
  }
  if ((await fileDigest(dest, signal)) !== sha256) throw Error("Manager archive digest mismatch");
  return dest;
}
