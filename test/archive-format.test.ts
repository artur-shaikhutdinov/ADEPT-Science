// @story US-083
// A02: ZIP / ZIP64 container format, UTF-8/spaces/Cyrillic paths, Store/Deflate classification,
// 65,534 / 65,535 / 65,536 entry-count ZIP64 boundaries, 32-bit size & offset ZIP64 boundaries,
// and independent ZIP reader CRC32 + content verification.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import {
  PROJECT_ARCHIVE_FORMAT,
  PROJECT_ARCHIVE_MIMETYPE,
  PROJECT_ARCHIVE_VERSION,
} from "../packages/contracts/src/index.ts";
import {
  classifyCompressionMethod,
  exportArchive,
  inspectArchive,
  Project,
  restoreArchive,
  verifyArchive,
  ZIP_METHOD_DEFLATE,
  ZIP_METHOD_STORE,
  Zip64Reader,
  Zip64Writer,
} from "../packages/storage/src/index.ts";

function makeTempDir(t: test.TestContext, prefix = "adept-a02-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

/**
 * Independent ZIP reader check via Python's stdlib `zipfile` (supports ZIP64, CRC32, UTF-8, Store/Deflate)
 * plus a direct Node signature/EOCD sanity check so tests never rely solely on our own Zip64Reader.
 */
function verifyWithIndependentPythonZip(
  zipPath: string,
  expectedEntries?: Record<string, { method?: number; sha256?: string; size?: number }>,
  options: { skipFullTestZip?: boolean } = {},
): { count: number; names: string[]; firstMethod: number; firstContent: string | null } {
  const script = `
import hashlib, json, sys, zipfile
p = sys.argv[1]
expect = json.loads(sys.argv[2]) if len(sys.argv) > 2 else {}
skip_testzip = sys.argv[3] == "1" if len(sys.argv) > 3 else False
with zipfile.ZipFile(p, "r") as zf:
    if not skip_testzip:
        bad = zf.testzip()
        if bad is not None:
            raise SystemExit(f"CRC mismatch on entry: {bad}")
    infos = zf.infolist()
    names = [i.filename for i in infos]
    first_method = infos[0].compress_type if infos else -1
    first_content = zf.read(infos[0]).decode("utf-8", errors="replace") if infos and infos[0].file_size <= 256 else None
    for name, spec in expect.items():
        info = zf.getinfo(name)
        if "method" in spec and info.compress_type != spec["method"]:
            raise SystemExit(f"Method mismatch for {name}: got {info.compress_type}, want {spec['method']}")
        if "size" in spec and info.file_size != spec["size"]:
            raise SystemExit(f"Size mismatch for {name}: got {info.file_size}, want {spec['size']}")
        if "sha256" in spec:
            h = hashlib.sha256()
            with zf.open(info, "r") as f:
                while True:
                    chunk = f.read(1048576)
                    if not chunk:
                        break
                    h.update(chunk)
            if h.hexdigest() != spec["sha256"]:
                raise SystemExit(f"SHA256 mismatch for {name}: got {h.hexdigest()}, want {spec['sha256']}")
    print(json.dumps({"count": len(infos), "names": names[:25], "firstMethod": first_method, "firstContent": first_content}))
`;
  const args = ["-c", script, zipPath, JSON.stringify(expectedEntries ?? {}), options.skipFullTestZip ? "1" : "0"];
  const pythonBin = process.platform === "win32" ? "python" : "python3";
  const run = spawnSync(pythonBin, args, {
    encoding: "utf8",
    windowsHide: true,
    timeout: 180_000,
  });
  if (run.error && process.platform !== "win32") {
    const fallback = spawnSync("python", args, {
      encoding: "utf8",
      windowsHide: true,
      timeout: 180_000,
    });
    assert.equal(fallback.status, 0, `Python zipfile failed: ${fallback.stderr}`);
    return JSON.parse(fallback.stdout.trim());
  }
  assert.equal(run.status, 0, `Independent Python zipfile verification failed: ${run.stderr}`);
  return JSON.parse(run.stdout.trim());
}

/** Independent minimal pure-Node ZIP local header + CRC32 checker for standard entries. */
function verifyZipMagicAndFirstEntry(zipPath: string) {
  const fd = fs.openSync(zipPath, "r");
  try {
    const head = Buffer.alloc(128);
    const n = fs.readSync(fd, head, 0, head.length, 0);
    assert.ok(n >= 38, "ZIP shorter than local file header");
    assert.equal(head.readUInt32LE(0), 0x04034b50, "ZIP must start with PK\\x03\\x04 (no custom prefix)");
    const method = head.readUInt16LE(8);
    const nameLen = head.readUInt16LE(26);
    const extraLen = head.readUInt16LE(28);
    const name = head.subarray(30, 30 + nameLen).toString("utf8");
    assert.equal(name, "mimetype", "first entry must be mimetype");
    assert.equal(method, ZIP_METHOD_STORE, "mimetype must be stored uncompressed");
    const dataStart = 30 + nameLen + extraLen;
    const compSize = head.readUInt32LE(18);
    const payload = head.subarray(dataStart, dataStart + compSize);
    assert.equal(payload.toString("utf8"), PROJECT_ARCHIVE_MIMETYPE);
    assert.equal(zlib.crc32(payload) >>> 0, head.readUInt32LE(14), "mimetype CRC32 must match");
  } finally {
    fs.closeSync(fd);
  }
}

test("A02: empty project archive has standard ZIP layout, mimetype first Store, UTF-8/Cyrillic/spaces and Store/Deflate classification", async t => {
  const dir = makeTempDir(t, "adept-a02-empty-");
  const emptyRoot = path.join(dir, "empty-project");
  const archivePath = path.join(dir, "empty.adept");
  const restoredRoot = path.join(dir, "restored-empty");

  const emptyProject = new Project(emptyRoot);
  try {
    const report = await exportArchive(emptyProject, archivePath);
    assert.equal(report.projectId, emptyProject.projectId);
    assert.equal(report.sequence, 0);
    assert.ok(report.archiveSha256 && report.archiveSha256.length === 64);

    verifyZipMagicAndFirstEntry(archivePath);

    const inspected = await inspectArchive(archivePath);
    assert.equal(inspected.format, "adept-zip");
    assert.equal(inspected.verified, false);
    assert.equal(inspected.manifest?.format, PROJECT_ARCHIVE_FORMAT);
    assert.equal(inspected.manifest?.version, PROJECT_ARCHIVE_VERSION);
    assert.equal(inspected.manifest?.sequence, 0);
    assert.equal(inspected.hasReadme, true);

    const verified = await verifyArchive(archivePath);
    assert.equal(verified.ok, true);
    assert.equal(verified.sequence, 0);

    const py = verifyWithIndependentPythonZip(archivePath, {
      mimetype: { method: ZIP_METHOD_STORE },
      "README.md": { method: ZIP_METHOD_DEFLATE },
      "manifest.json": { method: ZIP_METHOD_DEFLATE },
    });
    assert.equal(py.firstMethod, ZIP_METHOD_STORE);
    assert.equal(py.firstContent, PROJECT_ARCHIVE_MIMETYPE);

    await restoreArchive(archivePath, restoredRoot);
    const reopened = new Project(restoredRoot);
    try {
      assert.equal(reopened.projectId, emptyProject.projectId);
      assert.equal(reopened.events.length, 0);
    } finally {
      reopened.close();
    }
  } finally {
    emptyProject.close();
  }

  // UTF-8, spaces, Cyrillic, and Store vs Deflate classification
  const utfRoot = path.join(dir, "проект данные 2026");
  const utfProject = new Project(utfRoot);
  const utfArchive = path.join(dir, "проект экспорт.adept");
  const utfRestored = path.join(dir, "проект восстановленный");
  try {
    const csvPath = path.join(utfRoot, "отчёт 2026", "данные с пробелами.csv");
    const pngPath = path.join(utfRoot, "графики", "спектр αβγ.png");
    const pdfPath = path.join(utfRoot, "статья (финал).pdf");
    const randomBinPath = path.join(utfRoot, "probe.unknownbin");
    const textUnknownPath = path.join(utfRoot, "notes.unknownext");

    fs.mkdirSync(path.dirname(csvPath), { recursive: true });
    fs.mkdirSync(path.dirname(pngPath), { recursive: true });

    const csvBuf = Buffer.from("t,x,комментарий\n" + "0.1,1.2345,тест\n".repeat(400), "utf8");
    const pngBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), randomBytes(2048)]);
    const pdfBuf = Buffer.concat([Buffer.from("%PDF-1.7\n"), randomBytes(2048)]);
    const randBuf = randomBytes(8192);
    const repBuf = Buffer.from("scientific measurement line 0123456789\n".repeat(300), "utf8");

    fs.writeFileSync(csvPath, csvBuf);
    fs.writeFileSync(pngPath, pngBuf);
    fs.writeFileSync(pdfPath, pdfBuf);
    fs.writeFileSync(randomBinPath, randBuf);
    fs.writeFileSync(textUnknownPath, repBuf);

    assert.equal(classifyCompressionMethod("workspace/a.csv", csvBuf), ZIP_METHOD_DEFLATE);
    assert.equal(classifyCompressionMethod("workspace/a.png", pngBuf), ZIP_METHOD_STORE);
    assert.equal(classifyCompressionMethod("workspace/a.pdf", pdfBuf), ZIP_METHOD_STORE);
    assert.equal(classifyCompressionMethod("workspace/probe.unknownbin", randBuf), ZIP_METHOD_STORE);
    assert.equal(classifyCompressionMethod("workspace/notes.unknownext", repBuf), ZIP_METHOD_DEFLATE);

    await exportArchive(utfProject, utfArchive);
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

    // Rename copy to .zip and verify with independent Python zipfile reader
    const zipCopy = path.join(dir, "copied-for-os-tool.zip");
    fs.copyFileSync(utfArchive, zipCopy);
    verifyWithIndependentPythonZip(zipCopy, {
      mimetype: { method: ZIP_METHOD_STORE },
      "workspace/отчёт 2026/данные с пробелами.csv": { method: ZIP_METHOD_DEFLATE, sha256: sha(csvBuf) },
      "workspace/графики/спектр αβγ.png": { method: ZIP_METHOD_STORE, sha256: sha(pngBuf) },
      "workspace/статья (финал).pdf": { method: ZIP_METHOD_STORE, sha256: sha(pdfBuf) },
      "workspace/probe.unknownbin": { method: ZIP_METHOD_STORE, sha256: sha(randBuf) },
      "workspace/notes.unknownext": { method: ZIP_METHOD_DEFLATE, sha256: sha(repBuf) },
    });

    await restoreArchive(utfArchive, utfRestored);
    assert.deepEqual(fs.readFileSync(path.join(utfRestored, "отчёт 2026", "данные с пробелами.csv")), csvBuf);
    assert.deepEqual(fs.readFileSync(path.join(utfRestored, "графики", "спектр αβγ.png")), pngBuf);
    assert.deepEqual(fs.readFileSync(path.join(utfRestored, "статья (финал).pdf")), pdfBuf);
  } finally {
    utfProject.close();
  }
});

test("A02: ZIP64 entry-count boundaries at 65,534, 65,535 (0xFFFF), and 65,536 entries verified independently", async t => {
  const dir = makeTempDir(t, "adept-a02-counts-");
  const sampleBuf = Buffer.from("x");
  const sampleSha = createHash("sha256").update(sampleBuf).digest("hex");

  for (const [count, expectZip64] of [
    [65_534, false],
    [65_535, true],
    [65_536, true],
  ] as const) {
    const out = path.join(dir, `entries-${count}.zip`);
    const writer = await Zip64Writer.create(out);
    try {
      await writer.addBuffer("mimetype", Buffer.from(PROJECT_ARCHIVE_MIMETYPE, "utf8"), { method: ZIP_METHOD_STORE });
      for (let i = 1; i < count; i++) {
        await writer.addBuffer(`f/${String(i).padStart(6, "0")}.txt`, sampleBuf, { method: ZIP_METHOD_STORE });
      }
      const fin = await writer.finalize();
      assert.equal(fin.entryCount, BigInt(count), `writer entryCount for ${count}`);
      assert.equal(fin.usesZip64, expectZip64, `writer usesZip64 for ${count}`);
    } catch (err) {
      await writer.abort();
      throw err;
    }

    const reader = await Zip64Reader.open(out);
    try {
      assert.equal(reader.entryCount, BigInt(count));
      assert.equal(reader.usesZip64, expectZip64);
      const pre = await reader.preflight();
      assert.equal(pre.entryCount, BigInt(count));
      assert.equal(pre.usesZip64, expectZip64);
      const lastName = `f/${String(count - 1).padStart(6, "0")}.txt`;
      const last = await reader.findEntry(lastName);
      assert.ok(last, `last entry ${lastName} found`);
      const content = await reader.readEntryBuffer(last);
      assert.equal(content.sha256, sampleSha);
    } finally {
      await reader.close();
    }

    // Independent Python zipfile reader verification
    const py = verifyWithIndependentPythonZip(out, {
      mimetype: { method: ZIP_METHOD_STORE },
      [`f/${String(count - 1).padStart(6, "0")}.txt`]: { method: ZIP_METHOD_STORE, sha256: sampleSha, size: 1 },
    });
    assert.equal(py.count, count, `Python zipfile entry count mismatch for ${count}`);
    fs.rmSync(out, { force: true });
  }
});

test("A02: 32-bit uncompressed size ZIP64 boundary (>= 0xFFFFFFFF bytes) streamed via Deflate and verified independently", async t => {
  const dir = makeTempDir(t, "adept-a02-size64-");
  const out = path.join(dir, "size-boundary-zip64.zip");
  // 0x100000000n (4 GiB = 4,294,967,296 bytes) of zero bytes compresses to ~4 MiB via Deflate in ~2-4 seconds
  // while crossing the exact 32-bit unsigned integer boundary (0xFFFFFFFFn) in LFH, DD, CDFH, and ZIP64 EOCD.
  const targetBytes = 0x100000000n;
  const zeroChunk = Buffer.alloc(1024 * 1024); // 1 MiB reusable zero buffer
  const expectedSha = (() => {
    const h = createHash("sha256");
    for (let i = 0; i < 4096; i++) h.update(zeroChunk);
    return h.digest("hex");
  })();

  const writer = await Zip64Writer.create(out);
  try {
    await writer.addBuffer("mimetype", Buffer.from(PROJECT_ARCHIVE_MIMETYPE, "utf8"), { method: ZIP_METHOD_STORE });
    async function* fourGiBStream(): AsyncGenerator<Uint8Array> {
      for (let i = 0; i < 4096; i++) {
        yield zeroChunk;
      }
    }
    const res = await writer.addStream("workspace/four-gib-zeros.bin", fourGiBStream(), {
      method: ZIP_METHOD_DEFLATE,
      knownSize: targetBytes,
    });
    assert.equal(res.uncompressedSize, targetBytes);
    assert.equal(res.sha256, expectedSha);
    // Add a trailing entry after the >4 GiB entry to verify Central Directory offsets & framing.
    await writer.addBuffer("workspace/after.txt", Buffer.from("after-4gib", "utf8"), { method: ZIP_METHOD_DEFLATE });
    const fin = await writer.finalize();
    assert.equal(fin.usesZip64, true, "ZIP64 must be active for 4 GiB uncompressed entry");
    assert.equal(fin.entryCount, 3n);
  } catch (err) {
    await writer.abort();
    throw err;
  }

  // Verify with Zip64Reader using elevated ratio/size limits (repetitive zero stream has ~1000x ratio)
  const reader = await Zip64Reader.open(out, {
    limits: {
      maxTotalUncompressedBytes: 8n * 1024n * 1024n * 1024n,
      maxCompressionRatio: 2000,
    },
  });
  try {
    assert.equal(reader.usesZip64, true);
    const pre = await reader.preflight();
    assert.equal(pre.usesZip64, true);
    const big = await reader.findEntry("workspace/four-gib-zeros.bin");
    assert.ok(big);
    assert.equal(big.uncompressedSize, targetBytes);

    let streamedBytes = 0n;
    const streamed = await reader.streamEntry(
      big,
      chunk => {
        streamedBytes += BigInt(chunk.byteLength);
      },
      { maxTotalRemaining: targetBytes },
    );
    assert.equal(streamedBytes, targetBytes);
    assert.equal(streamed.sha256, expectedSha);

    const trailing = await reader.findEntry("workspace/after.txt");
    assert.ok(trailing);
    const trailingData = await reader.readEntryBuffer(trailing);
    assert.equal(trailingData.data.toString("utf8"), "after-4gib");
  } finally {
    await reader.close();
  }

  // Independent Python zipfile reader checks 4 GiB ZIP64 uncompressed size, CRC32 & SHA-256 (single pass)
  const py = verifyWithIndependentPythonZip(
    out,
    {
      "workspace/four-gib-zeros.bin": {
        method: ZIP_METHOD_DEFLATE,
        size: Number(targetBytes),
        sha256: expectedSha,
      },
      "workspace/after.txt": { method: ZIP_METHOD_DEFLATE, size: 10 },
    },
    { skipFullTestZip: true },
  );
  assert.equal(py.count, 3);
});
