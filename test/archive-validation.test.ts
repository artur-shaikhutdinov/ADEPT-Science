// A07: Archive validation & hostile-input hardening — corrupted headers, CRC32, SHA-256, journal,
// extra/unlisted entries, overlapping byte ranges, path traversal, backslashes, UNC, ADS, Windows
// device names, symlinks, Unicode NFC & case collisions, file/dir conflicts, zip-bomb & quota limits,
// unknown container version/features, and zero writes outside staging on every failure.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  failureOf,
  PROJECT_ARCHIVE_FORMAT,
  PROJECT_ARCHIVE_MAX_MANIFEST_BYTES,
  PROJECT_ARCHIVE_MIMETYPE,
} from "../packages/contracts/src/index.ts";
import {
  exportArchive,
  isAllowedArchivePath,
  Project,
  restoreArchive,
  validateArchiveEntryPath,
  validateManifestCompatibility,
  verifyArchive,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  Zip64Reader,
  Zip64Writer,
} from "../packages/storage/src/index.ts";

function makeTempDir(t: test.TestContext, prefix = "adept-a07-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/** Builds a raw minimal ZIP file directly from custom CDFH/LFH entries for crafting hostile/malformed archives. */
function buildRawZip(
  entries: Array<{
    name: string;
    data: Buffer;
    method?: number;
    flags?: number;
    crc32?: number;
    externalAttr?: number;
    versionMadeBy?: number;
    forceLfhOffset?: number;
    forceCompSize?: number;
    forceUncompSize?: number;
    skipLfhWrite?: boolean;
  }>,
  eocdOverrides: { diskNum?: number; cdStartDisk?: number } = {},
): Buffer {
  const parts: Buffer[] = [];
  const cds: Buffer[] = [];
  let offset = 0;

  for (const e of entries) {
    const nameBuf = Buffer.from(e.name, "utf8");
    const method = e.method ?? ZIP_METHOD_STORE;
    const flags = e.flags ?? 0x0800;
    const payload = method === ZIP_METHOD_DEFLATE ? zlib.deflateRawSync(e.data) : e.data;
    const crc = e.crc32 ?? zlib.crc32(e.data) >>> 0;
    const compSize = e.forceCompSize ?? payload.length;
    const uncompSize = e.forceUncompSize ?? e.data.length;
    const lfhOffset = e.forceLfhOffset ?? offset;

    if (!e.skipLfhWrite) {
      const lfh = Buffer.alloc(30 + nameBuf.length);
      lfh.writeUInt32LE(0x04034b50, 0);
      lfh.writeUInt16LE(20, 4);
      lfh.writeUInt16LE(flags, 6);
      lfh.writeUInt16LE(method, 8);
      lfh.writeUInt16LE(0, 10);
      lfh.writeUInt16LE(0, 12);
      lfh.writeUInt32LE(crc, 14);
      lfh.writeUInt32LE(compSize, 18);
      lfh.writeUInt32LE(uncompSize, 22);
      lfh.writeUInt16LE(nameBuf.length, 26);
      lfh.writeUInt16LE(0, 28);
      nameBuf.copy(lfh, 30);
      parts.push(lfh, payload);
      offset += lfh.length + payload.length;
    }

    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(e.versionMadeBy ?? 0x0314, 4); // Unix
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(flags, 8);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(compSize, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE((e.externalAttr ?? 0o100644 << 16) >>> 0, 38);
    cd.writeUInt32LE(lfhOffset, 42);
    nameBuf.copy(cd, 46);
    cds.push(cd);
  }

  const cdOffset = offset;
  const cdBuf = Buffer.concat(cds);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(eocdOverrides.diskNum ?? 0, 4);
  eocd.writeUInt16LE(eocdOverrides.cdStartDisk ?? 0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(cdOffset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...parts, cdBuf, eocd]);
}

/** Rewrites an existing valid `.adept` archive, applying a custom entry transform or adding/deleting entries. */
async function mutateArchiveEntries(
  srcArchive: string,
  outArchive: string,
  mutate: (
    entries: Array<{ name: string; data: Buffer; method: typeof ZIP_METHOD_STORE | typeof ZIP_METHOD_DEFLATE }>,
  ) => void,
) {
  const reader = await Zip64Reader.open(srcArchive);
  const list: Array<{ name: string; data: Buffer; method: typeof ZIP_METHOD_STORE | typeof ZIP_METHOD_DEFLATE }> = [];
  try {
    for await (const meta of reader.entries()) {
      const res = await reader.readEntryBuffer(meta, 8 * 1024 * 1024);
      list.push({ name: meta.name, data: res.data, method: meta.method });
    }
  } finally {
    await reader.close();
  }
  mutate(list);
  const writer = await Zip64Writer.create(outArchive);
  try {
    for (const item of list) {
      await writer.addBuffer(item.name, item.data, { method: item.method });
    }
    await writer.finalize();
  } catch (err) {
    await writer.abort();
    throw err;
  }
}

async function createSampleArchive(dir: string): Promise<{ archive: string; projectId: string }> {
  const root = path.join(dir, "src-proj");
  const archive = path.join(dir, "valid.adept");
  const p = new Project(root);
  try {
    const target = p.json({ k: 4.0 });
    p.commit({ requestId: "t1", type: "TargetChanged", data: { target } });
    fs.writeFileSync(path.join(root, "notes.txt"), "hello science\n");
    await exportArchive(p, archive);
    return { archive, projectId: p.projectId };
  } finally {
    p.close();
  }
}

test("A07: path validator rejects traversal, backslashes, absolute, UNC, ADS, device names, NUL, trailing dots/spaces, and disallowed layout", () => {
  const badPaths = [
    "",
    "../escape.txt",
    "workspace/../../etc/passwd",
    "workspace\\windows\\sep.txt",
    "/etc/passwd",
    "C:/Windows/win.ini",
    "C:\\Windows\\win.ini",
    "//server/share/file.txt",
    "\\\\server\\share\\file.txt",
    "workspace/file.txt:ads",
    "workspace/CON",
    "workspace/con.txt",
    "workspace/PRN",
    "workspace/AUX.csv",
    "workspace/NUL",
    "workspace/COM1",
    "workspace/LPT9.log",
    "workspace/bad\0name.txt",
    "workspace/trailing-dot.",
    "workspace/trailing-space ",
    "workspace/./dot",
  ];
  for (const p of badPaths) {
    assert.throws(() => validateArchiveEntryPath(p), `Expected rejection for hostile path: ${JSON.stringify(p)}`);
  }

  // Disallowed archive layout paths (outside fixed schema)
  assert.equal(isAllowedArchivePath("evil/payload.txt"), false);
  assert.equal(isAllowedArchivePath("workspace/.git/config"), false);
  assert.equal(isAllowedArchivePath("workspace/.adept/project.json"), false);
  assert.equal(isAllowedArchivePath("objects/sha256/aa/" + "b".repeat(64)), false); // prefix mismatch
  assert.equal(isAllowedArchivePath("workspace/notes.txt"), true);
  assert.equal(isAllowedArchivePath("objects/sha256/ab/ab" + "0".repeat(62)), true);
});

test("A07: hostile ZIPs rejected before extraction (overlapping ranges, symlinks, NFC/case collisions, file/dir conflict, encrypted, multi-volume)", async t => {
  const dir = makeTempDir(t, "adept-a07-hostile-");
  const outParent = path.join(dir, "targets");
  fs.mkdirSync(outParent, { recursive: true });

  const hostileCases: Array<[string, Buffer]> = [
    [
      "overlapping byte ranges",
      buildRawZip([
        { name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE) },
        { name: "workspace/a.txt", data: Buffer.from("aaaa") },
        // Second entry claims the exact same LFH offset as workspace/a.txt
        {
          name: "workspace/b.txt",
          data: Buffer.from("aaaa"),
          forceLfhOffset: 30 + 8 + PROJECT_ARCHIVE_MIMETYPE.length,
          skipLfhWrite: true,
        },
      ]),
    ],
    [
      "symlink externalAttr",
      buildRawZip([
        { name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE) },
        { name: "workspace/link.txt", data: Buffer.from("/etc/passwd"), externalAttr: 0o120777 << 16 },
      ]),
    ],
    [
      "unicode NFC vs NFD collision",
      buildRawZip([
        { name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE) },
        { name: "workspace/caf\u00e9.txt", data: Buffer.from("nfc") },
        { name: "workspace/cafe\u0301.txt", data: Buffer.from("nfd") },
      ]),
    ],
    [
      "case-insensitive collision",
      buildRawZip([
        { name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE) },
        { name: "workspace/Data.csv", data: Buffer.from("1") },
        { name: "workspace/data.csv", data: Buffer.from("2") },
      ]),
    ],
    [
      "file vs directory conflict",
      buildRawZip([
        { name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE) },
        { name: "workspace/sub", data: Buffer.from("file") },
        { name: "workspace/sub/child.txt", data: Buffer.from("child") },
      ]),
    ],
    [
      "encrypted entry flag",
      buildRawZip([{ name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE), flags: 0x0801 }]),
    ],
    [
      "multi-volume diskNum != 0",
      buildRawZip([{ name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE) }], { diskNum: 1 }),
    ],
    [
      "unsupported compression method 99",
      buildRawZip([{ name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE), method: 99 }]),
    ],
    [
      "path traversal inside raw ZIP",
      buildRawZip([
        { name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE) },
        { name: "../outside.txt", data: Buffer.from("pwned") },
      ]),
    ],
    ["truncated ZIP header", Buffer.from("PK\x03\x04\x14\x00\x00\x00")],
  ];

  for (let i = 0; i < hostileCases.length; i++) {
    const [label, buf] = hostileCases[i];
    const badFile = path.join(dir, `hostile-${i}.adept`);
    const dest = path.join(outParent, `dest-${i}`);
    fs.writeFileSync(badFile, buf);

    await assert.rejects(() => verifyArchive(badFile), `verifyArchive must reject: ${label}`);
    await assert.rejects(() => restoreArchive(badFile, dest), `restoreArchive must reject: ${label}`);
    assert.equal(fs.existsSync(dest), false, `Destination must not exist after rejection: ${label}`);
    assert.equal(fs.existsSync(path.join(dir, "outside.txt")), false, "Zero writes outside staging");
  }
  assert.deepEqual(fs.readdirSync(outParent), [], "Zero leaked staging folders or files in parent dir");
});

test("A07: corrupted CRC32, corrupted SHA-256, corrupted journal, extra unlisted entry, and forward-compat PROJECT_TOO_NEW", async t => {
  const dir = makeTempDir(t, "adept-a07-corrupt-");
  const { archive } = await createSampleArchive(dir);
  const targetsDir = path.join(dir, "out");
  fs.mkdirSync(targetsDir, { recursive: true });

  // 1. Corrupt 1 byte inside payload (breaks CRC32)
  const badCrc = path.join(dir, "bad-crc.adept");
  const raw = Buffer.from(fs.readFileSync(archive));
  const idx = raw.indexOf(Buffer.from("adept.science.project"));
  // Flip a byte near the middle of the archive payload (not EOCD)
  const flipPos = idx > 0 ? idx : Math.floor(raw.length / 2);
  raw[flipPos] ^= 0xff;
  fs.writeFileSync(badCrc, raw);
  await assert.rejects(
    () => verifyArchive(badCrc),
    err => {
      const f = failureOf(err);
      assert.equal(f.code, "CORRUPT_STORE");
      return true;
    },
  );

  // 2. Tamper checksums.sha256 (valid ZIP/CRC, invalid SHA-256)
  const badSha = path.join(dir, "bad-sha.adept");
  await mutateArchiveEntries(archive, badSha, entries => {
    const cs = entries.find(e => e.name === "checksums.sha256")!;
    cs.data = Buffer.from(cs.data.toString("utf8").replace(/^[a-f0-9]{64}/m, "0".repeat(64)), "utf8");
  });
  await assert.rejects(
    () => restoreArchive(badSha, path.join(targetsDir, "sha")),
    err => {
      assert.equal(failureOf(err).code, "CORRUPT_STORE");
      return true;
    },
  );

  // 3. Extra unlisted entry in ZIP (valid ZIP, not listed in checksums.sha256 / inventory)
  const extraEntry = path.join(dir, "extra-entry.adept");
  await mutateArchiveEntries(archive, extraEntry, entries => {
    entries.push({ name: "workspace/unlisted-surprise.txt", data: Buffer.from("sneaky"), method: ZIP_METHOD_DEFLATE });
  });
  await assert.rejects(
    () => restoreArchive(extraEntry, path.join(targetsDir, "extra")),
    err => {
      assert.equal(failureOf(err).code, "CORRUPT_STORE");
      return true;
    },
  );

  // 4. Corrupted journal segment (valid ZIP, valid checksums, torn JSON line -> fails isolated staging replay!)
  const badJournal = path.join(dir, "bad-journal.adept");
  await mutateArchiveEntries(archive, badJournal, entries => {
    const seg = entries.find(e => e.name.startsWith("project/events/seg-"))!;
    seg.data = Buffer.from('{"corrupt-json": true\n', "utf8");
  });
  await assert.rejects(
    () => restoreArchive(badJournal, path.join(targetsDir, "journal")),
    err => {
      assert.equal(failureOf(err).code, "CORRUPT_STORE");
      return true;
    },
  );

  // 5. Unknown minReaderVersion & unknown requiredFeatures -> PROJECT_TOO_NEW fail-closed before any write
  assert.throws(
    () =>
      validateManifestCompatibility({
        format: PROJECT_ARCHIVE_FORMAT,
        version: 1,
        minReaderVersion: 99,
        requiredFeatures: ["zip64"],
      }),
    err => failureOf(err).code === "PROJECT_TOO_NEW",
  );
  assert.throws(
    () =>
      validateManifestCompatibility({
        format: PROJECT_ARCHIVE_FORMAT,
        version: 1,
        minReaderVersion: 1,
        requiredFeatures: ["zip64", "quantum-encryption-v9"],
      }),
    err => failureOf(err).code === "PROJECT_TOO_NEW",
  );
  assert.throws(
    () => validateManifestCompatibility("x".repeat(PROJECT_ARCHIVE_MAX_MANIFEST_BYTES + 1)),
    err => failureOf(err).code === "RESOURCE_LIMIT_EXCEEDED",
  );

  // Confirm ZERO files or staging dirs were left in targetsDir
  assert.deepEqual(fs.readdirSync(targetsDir), [], "Zero writes left in target parent after failed restores");
});

test("A07: zip-bomb and quota limits (maxEntries, maxPathDepth, maxTotalUncompressedBytes, ratio above threshold vs allowed repetitive table below threshold)", async t => {
  const dir = makeTempDir(t, "adept-a07-quotas-");

  // 1. Repetitive CSV table (~2 MiB uncompressed, high compression ratio) BELOW ratioThresholdBytes -> MUST succeed
  const tableZip = path.join(dir, "legit-table.zip");
  const writer1 = await Zip64Writer.create(tableZip);
  try {
    await writer1.addBuffer("mimetype", Buffer.from(PROJECT_ARCHIVE_MIMETYPE), { method: ZIP_METHOD_STORE });
    await writer1.addBuffer("workspace/table.csv", Buffer.from("0.000,1.000,0.001\n".repeat(120_000)), {
      method: ZIP_METHOD_DEFLATE,
    });
    await writer1.finalize();
  } catch (err) {
    await writer1.abort();
    throw err;
  }
  const r1 = await Zip64Reader.open(tableZip);
  try {
    const pre = await r1.preflight();
    assert.equal(pre.entryCount, 2n);
  } finally {
    await r1.close();
  }

  // 2. Zip bomb exceeding ratio + threshold (using lowered test threshold 1 MiB + maxRatio 50 so test runs in <100ms)
  const rBomb = await Zip64Reader.open(tableZip, {
    limits: {
      ratioThresholdBytes: 512n * 1024n,
      maxCompressionRatio: 20,
    },
  });
  try {
    await assert.rejects(
      () => rBomb.preflight(),
      err => failureOf(err).code === "RESOURCE_LIMIT_EXCEEDED",
    );
  } finally {
    await rBomb.close();
  }

  // 3. Exceeding maxTotalUncompressedBytes
  const rQuota = await Zip64Reader.open(tableZip, {
    limits: { maxTotalUncompressedBytes: 1024n * 1024n },
  });
  try {
    await assert.rejects(
      () => rQuota.preflight(),
      err => failureOf(err).code === "RESOURCE_LIMIT_EXCEEDED",
    );
  } finally {
    await rQuota.close();
  }

  // 4. Exceeding maxEntries (fail-closed already in Zip64Reader.open)
  await assert.rejects(
    () => Zip64Reader.open(tableZip, { limits: { maxEntries: 1 } }),
    err => failureOf(err).code === "RESOURCE_LIMIT_EXCEEDED",
  );

  // 5. Exceeding maxPathDepth
  const deepZip = path.join(dir, "deep.zip");
  const deepPath = "workspace/" + Array.from({ length: 40 }, (_, i) => `d${i}`).join("/") + "/f.txt";
  fs.writeFileSync(
    deepZip,
    buildRawZip([
      { name: "mimetype", data: Buffer.from(PROJECT_ARCHIVE_MIMETYPE) },
      { name: deepPath, data: Buffer.from("deep") },
    ]),
  );
  const rDeep = await Zip64Reader.open(deepZip);
  try {
    await assert.rejects(
      () => rDeep.preflight(),
      err => failureOf(err).code === "RESOURCE_LIMIT_EXCEEDED",
    );
  } finally {
    await rDeep.close();
  }
});
