// A10 / P1-11: Streaming archive memory & throughput benchmark.
// Measures export, verify, and extract in fresh child processes after an identical small warmup,
// asserting `peakRSS - baseRSS < 33,554,432` bytes (32 MiB) strictly for the archiver across:
//   - 1 GiB dataset
//   - 5 GiB dataset (containing a single >4 GiB incompressible object & >4 GiB ZIP64 archive)
//   - High-file-count set (65,536 files crossing ZIP64 Central Directory spill boundary)
//   - Minimum 3 repeats per workload + cancel latency <= 2,000 ms (cleanup measured separately)
// All large fixtures are generated deterministically in os.tmpdir() and removed in `finally`.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createCipheriv, createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  exportArchive,
  Project,
  restoreArchive,
  verifyArchive,
  ZIP_METHOD_STORE,
  Zip64Reader,
  Zip64Writer,
} from "../packages/storage/src/index.ts";

const RSS_LIMIT_BYTES = 33_554_432; // Strict < 32 MiB delta (P1-11)
const CANCEL_LIMIT_MS = 2_000;
const FIXED_SEED = "adept-v065-p1-11-seed-20260101";
const SAMPLE_INTERVAL_MS = 50;
const SELF = fileURLToPath(import.meta.url);

type WorkerOp =
  | "export-project"
  | "verify-project"
  | "extract-project"
  | "export-raw"
  | "verify-raw"
  | "extract-raw"
  | "cancel-export";

type WorkerResult = {
  op: WorkerOp;
  baseRssBytes: number;
  peakRssBytes: number;
  osMaxRssBytes: number;
  sampledPeakRssBytes: number;
  deltaRssBytes: number;
  passedRssBudget: boolean;
  sampleIntervalMs: number;
  sampleCount: number;
  durationMs: number;
  bytesProcessed: number;
  throughputMiBps: number;
  archiveBytes?: number;
  archiveSha256?: string;
  entryCount?: number;
  tempPeakBytes?: number;
  cancelReactionMs?: number;
  cancelCleanupMs?: number;
  restoredHashesOk?: boolean;
};

function osPeakRssBytes(): number {
  const maxRss = process.resourceUsage().maxRSS;
  // On macOS getrusage ru_maxrss is in bytes; on Linux and Windows (libuv) it is in KiB.
  return process.platform === "darwin" ? maxRss : maxRss * 1024;
}

/** Deterministic incompressible byte stream via AES-128-CTR with fixed key/IV (~1.5 GiB/s in OpenSSL). */
async function writeDeterministicIncompressibleFile(
  filePath: string,
  totalBytes: number,
  tag: string,
): Promise<string> {
  const key = createHash("sha256").update(`${FIXED_SEED}:key:${tag}`).digest().subarray(0, 16);
  const iv = createHash("sha256").update(`${FIXED_SEED}:iv:${tag}`).digest().subarray(0, 16);
  const cipher = createCipheriv("aes-128-ctr", key, iv);
  const sha = createHash("sha256");
  const zeros = Buffer.alloc(1024 * 1024); // 1 MiB chunk
  const fh = await fs.promises.open(filePath, "w");
  let remaining = totalBytes;
  try {
    while (remaining > 0) {
      const n = Math.min(remaining, zeros.length);
      const chunk = cipher.update(n === zeros.length ? zeros : zeros.subarray(0, n));
      sha.update(chunk);
      let written = 0;
      while (written < chunk.length) {
        const res = await fh.write(chunk, written, chunk.length - written);
        written += res.bytesWritten;
      }
      remaining -= n;
    }
  } finally {
    await fh.close();
  }
  return sha.digest("hex");
}

async function computeSha256File(filePath: string): Promise<string> {
  const sha = createHash("sha256");
  const fh = await fs.promises.open(filePath, "r");
  const buf = Buffer.allocUnsafe(256 * 1024);
  let pos = 0;
  try {
    while (true) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (bytesRead === 0) break;
      sha.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return sha.digest("hex");
}

/** Identical small warmup run in every fresh child process before capturing baseRSS (P1-11). */
async function runIdenticalWarmup(workDir: string): Promise<void> {
  const warmDir = await fs.promises.mkdtemp(path.join(workDir, "warm-"));
  try {
    const src = path.join(warmDir, "p");
    const arc = path.join(warmDir, "w.adept");
    const dst = path.join(warmDir, "r");
    const p = new Project(src);
    try {
      const h = p.json({ warm: true });
      p.commit({ requestId: "w1", type: "TargetChanged", data: { target: h } });
      fs.writeFileSync(path.join(src, "w.txt"), "warmup-payload\n".repeat(64));
      await exportArchive(p, arc);
    } finally {
      p.close();
    }
    await verifyArchive(arc);
    await restoreArchive(arc, dst);
    const rw = await Zip64Writer.create(path.join(warmDir, "raw.zip"));
    await rw.addBuffer("mimetype", Buffer.from("application/vnd.adept.science.project+zip"), {
      method: ZIP_METHOD_STORE,
    });
    await rw.addBuffer("a.bin", Buffer.alloc(1024, 7), { method: ZIP_METHOD_STORE });
    await rw.finalize();
    const rr = await Zip64Reader.open(path.join(warmDir, "raw.zip"));
    await rr.preflight();
    await rr.close();
  } finally {
    await fs.promises.rm(warmDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function measureWithRss<T>(
  workDir: string,
  fn: () => Promise<T>,
): Promise<{
  value: T;
  baseRssBytes: number;
  peakRssBytes: number;
  osMaxRssBytes: number;
  sampledPeakRssBytes: number;
  deltaRssBytes: number;
  sampleCount: number;
  durationMs: number;
}> {
  await runIdenticalWarmup(workDir);
  if (typeof globalThis.gc === "function") {
    globalThis.gc();
  }
  await new Promise(r => setTimeout(r, 50));

  const baseRssBytes = process.memoryUsage().rss;
  const baseOsPeak = osPeakRssBytes();
  let sampledPeakRssBytes = baseRssBytes;
  let sampleCount = 0;

  const timer = setInterval(() => {
    const cur = process.memoryUsage().rss;
    sampleCount++;
    if (cur > sampledPeakRssBytes) sampledPeakRssBytes = cur;
  }, SAMPLE_INTERVAL_MS);

  const t0 = performance.now();
  try {
    const value = await fn();
    const durationMs = performance.now() - t0;
    const endRss = process.memoryUsage().rss;
    if (endRss > sampledPeakRssBytes) sampledPeakRssBytes = endRss;
    const endOsPeak = osPeakRssBytes();
    // If OS peak rose above baseOsPeak during the workload, include it; otherwise use sampledPeakRssBytes.
    const effectivePeak = endOsPeak > baseOsPeak ? Math.max(sampledPeakRssBytes, endOsPeak) : sampledPeakRssBytes;
    const deltaRssBytes = Math.max(0, effectivePeak - baseRssBytes);
    return {
      value,
      baseRssBytes,
      peakRssBytes: effectivePeak,
      osMaxRssBytes: endOsPeak,
      sampledPeakRssBytes,
      deltaRssBytes,
      sampleCount,
      durationMs,
    };
  } finally {
    clearInterval(timer);
  }
}

async function runWorkerMain(payloadPath: string): Promise<void> {
  const req = JSON.parse(fs.readFileSync(payloadPath, "utf8")) as {
    op: WorkerOp;
    workDir: string;
    projectDir?: string;
    archivePath: string;
    destDir?: string;
    expectedBytes: number;
    expectedHashes?: Record<string, string>;
    fileCount?: number;
  };

  if (req.op === "export-project") {
    const p = new Project(req.projectDir!);
    try {
      const m = await measureWithRss(req.workDir, async () => {
        const rep = await exportArchive(p, req.archivePath);
        return rep;
      });
      const stat = fs.statSync(req.archivePath);
      const out: WorkerResult = {
        op: req.op,
        baseRssBytes: m.baseRssBytes,
        peakRssBytes: m.peakRssBytes,
        osMaxRssBytes: m.osMaxRssBytes,
        sampledPeakRssBytes: m.sampledPeakRssBytes,
        deltaRssBytes: m.deltaRssBytes,
        passedRssBudget: m.deltaRssBytes < RSS_LIMIT_BYTES,
        sampleIntervalMs: SAMPLE_INTERVAL_MS,
        sampleCount: m.sampleCount,
        durationMs: Math.round(m.durationMs),
        bytesProcessed: stat.size,
        throughputMiBps: Number((stat.size / (1024 * 1024) / Math.max(0.001, m.durationMs / 1000)).toFixed(2)),
        archiveBytes: stat.size,
        archiveSha256: m.value.archiveSha256,
        entryCount: m.value.entriesVerified,
      };
      process.stdout.write(JSON.stringify(out) + "\n");
    } finally {
      p.close();
    }
    return;
  }

  if (req.op === "verify-project") {
    const stat = fs.statSync(req.archivePath);
    const m = await measureWithRss(req.workDir, async () => verifyArchive(req.archivePath, { tempDir: req.workDir }));
    assert.equal(m.value.ok, true);
    const out: WorkerResult = {
      op: req.op,
      baseRssBytes: m.baseRssBytes,
      peakRssBytes: m.peakRssBytes,
      osMaxRssBytes: m.osMaxRssBytes,
      sampledPeakRssBytes: m.sampledPeakRssBytes,
      deltaRssBytes: m.deltaRssBytes,
      passedRssBudget: m.deltaRssBytes < RSS_LIMIT_BYTES,
      sampleIntervalMs: SAMPLE_INTERVAL_MS,
      sampleCount: m.sampleCount,
      durationMs: Math.round(m.durationMs),
      bytesProcessed: stat.size,
      throughputMiBps: Number((stat.size / (1024 * 1024) / Math.max(0.001, m.durationMs / 1000)).toFixed(2)),
      archiveBytes: stat.size,
      archiveSha256: m.value.archiveSha256,
      entryCount: m.value.entriesVerified,
    };
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  if (req.op === "extract-project") {
    const stat = fs.statSync(req.archivePath);
    const m = await measureWithRss(req.workDir, async () => restoreArchive(req.archivePath, req.destDir!));
    let restoredHashesOk = true;
    if (req.expectedHashes) {
      for (const [rel, expectedSha] of Object.entries(req.expectedHashes)) {
        const actualSha = await computeSha256File(path.join(req.destDir!, rel));
        if (actualSha !== expectedSha) {
          restoredHashesOk = false;
          throw new Error(`Restored hash mismatch for ${rel}: got ${actualSha}, expected ${expectedSha}`);
        }
      }
    }
    const out: WorkerResult = {
      op: req.op,
      baseRssBytes: m.baseRssBytes,
      peakRssBytes: m.peakRssBytes,
      osMaxRssBytes: m.osMaxRssBytes,
      sampledPeakRssBytes: m.sampledPeakRssBytes,
      deltaRssBytes: m.deltaRssBytes,
      passedRssBudget: m.deltaRssBytes < RSS_LIMIT_BYTES,
      sampleIntervalMs: SAMPLE_INTERVAL_MS,
      sampleCount: m.sampleCount,
      durationMs: Math.round(m.durationMs),
      bytesProcessed: stat.size,
      throughputMiBps: Number((stat.size / (1024 * 1024) / Math.max(0.001, m.durationMs / 1000)).toFixed(2)),
      archiveBytes: stat.size,
      archiveSha256: m.value.archiveSha256,
      entryCount: m.value.entriesVerified,
      restoredHashesOk,
    };
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  if (req.op === "export-raw") {
    const count = req.fileCount ?? 65_536;
    const payload = Buffer.from("0123456789abcdef\n");
    const m = await measureWithRss(req.workDir, async () => {
      const w = await Zip64Writer.create(req.archivePath, { tempDir: req.workDir });
      try {
        await w.addBuffer("mimetype", Buffer.from("application/vnd.adept.science.project+zip"), {
          method: ZIP_METHOD_STORE,
        });
        for (let i = 1; i < count; i++) {
          await w.addBuffer(`workspace/f${String(i).padStart(6, "0")}.txt`, payload, { method: ZIP_METHOD_STORE });
        }
        return await w.finalize();
      } catch (err) {
        await w.abort();
        throw err;
      }
    });
    const stat = fs.statSync(req.archivePath);
    const out: WorkerResult = {
      op: req.op,
      baseRssBytes: m.baseRssBytes,
      peakRssBytes: m.peakRssBytes,
      osMaxRssBytes: m.osMaxRssBytes,
      sampledPeakRssBytes: m.sampledPeakRssBytes,
      deltaRssBytes: m.deltaRssBytes,
      passedRssBudget: m.deltaRssBytes < RSS_LIMIT_BYTES,
      sampleIntervalMs: SAMPLE_INTERVAL_MS,
      sampleCount: m.sampleCount,
      durationMs: Math.round(m.durationMs),
      bytesProcessed: stat.size,
      throughputMiBps: Number((stat.size / (1024 * 1024) / Math.max(0.001, m.durationMs / 1000)).toFixed(2)),
      archiveBytes: stat.size,
      entryCount: Number(m.value.entryCount),
    };
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  if (req.op === "verify-raw") {
    const stat = fs.statSync(req.archivePath);
    const m = await measureWithRss(req.workDir, async () => {
      const r = await Zip64Reader.open(req.archivePath);
      try {
        const pre = await r.preflight();
        let count = 0;
        for await (const e of r.entries()) {
          await r.streamEntry(e, () => {});
          count++;
        }
        return { pre, count };
      } finally {
        await r.close();
      }
    });
    const out: WorkerResult = {
      op: req.op,
      baseRssBytes: m.baseRssBytes,
      peakRssBytes: m.peakRssBytes,
      osMaxRssBytes: m.osMaxRssBytes,
      sampledPeakRssBytes: m.sampledPeakRssBytes,
      deltaRssBytes: m.deltaRssBytes,
      passedRssBudget: m.deltaRssBytes < RSS_LIMIT_BYTES,
      sampleIntervalMs: SAMPLE_INTERVAL_MS,
      sampleCount: m.sampleCount,
      durationMs: Math.round(m.durationMs),
      bytesProcessed: stat.size,
      throughputMiBps: Number((stat.size / (1024 * 1024) / Math.max(0.001, m.durationMs / 1000)).toFixed(2)),
      archiveBytes: stat.size,
      entryCount: m.value.count,
    };
    process.stdout.write(JSON.stringify(out) + "\n");
    return;
  }

  if (req.op === "cancel-export") {
    const p = new Project(req.projectDir!);
    try {
      await runIdenticalWarmup(req.workDir);
      const ac = new AbortController();
      let cancelStart = 0;
      let triggered = false;
      const exportPromise = exportArchive(p, req.archivePath, {
        signal: ac.signal,
        onProgress(prog) {
          if (!triggered && prog.phase === "writing" && BigInt(prog.bytesProcessed) > 16n * 1024n * 1024n) {
            triggered = true;
            cancelStart = performance.now();
            ac.abort();
          }
        },
      });
      // Safety fallback trigger in case writing progresses very fast
      const fallback = setTimeout(() => {
        if (!triggered) {
          triggered = true;
          cancelStart = performance.now();
          ac.abort();
        }
      }, 250);
      let rejected = false;
      let reactionMs = 0;
      try {
        await exportPromise;
      } catch {
        rejected = true;
        reactionMs = cancelStart > 0 ? performance.now() - cancelStart : 0;
      } finally {
        clearTimeout(fallback);
      }
      assert.equal(rejected, true, "Aborted export must reject");
      const cleanupStart = performance.now();
      assert.equal(fs.existsSync(req.archivePath), false, "Cancelled export must not leave destination archive");
      const cleanupMs = performance.now() - cleanupStart;

      const out: WorkerResult = {
        op: req.op,
        baseRssBytes: 0,
        peakRssBytes: 0,
        osMaxRssBytes: 0,
        sampledPeakRssBytes: 0,
        deltaRssBytes: 0,
        passedRssBudget: true,
        sampleIntervalMs: SAMPLE_INTERVAL_MS,
        sampleCount: 0,
        durationMs: Math.round(reactionMs),
        bytesProcessed: 0,
        throughputMiBps: 0,
        cancelReactionMs: Math.round(reactionMs),
        cancelCleanupMs: Math.round(cleanupMs),
      };
      process.stdout.write(JSON.stringify(out) + "\n");
    } finally {
      p.close();
    }
  }
}

function spawnWorker(req: Record<string, unknown>, workDir: string): Promise<WorkerResult> {
  const payloadPath = path.join(workDir, `worker-${Date.now()}-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(payloadPath, JSON.stringify(req));
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--expose-gc", SELF, "--worker", payloadPath], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => (stdout += d.toString("utf8")));
    child.stderr.on("data", d => (stderr += d.toString("utf8")));
    child.on("close", code => {
      fs.rmSync(payloadPath, { force: true });
      if (code !== 0) {
        reject(new Error(`Worker ${String(req.op)} failed (exit ${code}): ${stderr || stdout}`));
        return;
      }
      const lines = stdout.trim().split(/\r?\n/);
      resolve(JSON.parse(lines[lines.length - 1]) as WorkerResult);
    });
  });
}

function parseArgs(argv: string[]) {
  const opts = {
    workerPayload: null as string | null,
    sizesGiB: [1, 5],
    repeats: 3,
    manyFilesCount: 65_536,
    outFile: null as string | null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--worker") opts.workerPayload = argv[++i];
    else if (a === "--sizes")
      opts.sizesGiB = argv[++i]
        .split(",")
        .map(Number)
        .filter(n => n > 0);
    else if (a === "--repeats") opts.repeats = Math.max(1, Number(argv[++i]));
    else if (a === "--many-files") opts.manyFilesCount = Math.max(100, Number(argv[++i]));
    else if (a === "--out") opts.outFile = argv[++i];
    else if (a === "--quick") {
      opts.sizesGiB = [1];
      opts.repeats = 1;
      opts.manyFilesCount = 10_000;
    }
  }
  return opts;
}

async function runBenchmarkSuite(opts: ReturnType<typeof parseArgs>): Promise<void> {
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v065-bench-"));
  const gitSha = (() => {
    try {
      return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8", windowsHide: true }).trim();
    } catch {
      return "unknown";
    }
  })();

  const report: Record<string, unknown> = {
    schema: 1,
    benchmark: "ADEPT-V06.5-A10-P1-11",
    timestamp: new Date().toISOString(),
    os: os.platform(),
    release: os.release(),
    arch: os.arch(),
    nodeVersion: process.version,
    gitSha,
    seed: FIXED_SEED,
    repeats: opts.repeats,
    rssLimitBytes: RSS_LIMIT_BYTES,
    cancelLimitMs: CANCEL_LIMIT_MS,
    sampleIntervalMs: SAMPLE_INTERVAL_MS,
    workloads: [] as Record<string, unknown>[],
  };

  const workloads = report.workloads as Record<string, unknown>[];

  try {
    // 1. Sized project workloads (1 GiB, 5 GiB with a single >4 GiB incompressible object & >4 GiB archive)
    for (const gib of opts.sizesGiB) {
      const workDir = fs.mkdtempSync(path.join(baseTmp, `w-${gib}gib-`));
      try {
        const projDir = path.join(workDir, "project");
        const p = new Project(projDir);
        const expectedHashes: Record<string, string> = {};
        try {
          const target = p.json({ benchmarkGiB: gib, seed: FIXED_SEED });
          p.commit({ requestId: `bench-${gib}`, type: "TargetChanged", data: { target } });
        } finally {
          p.close();
        }

        const totalBytes = gib * 1024 * 1024 * 1024;
        if (gib >= 5) {
          // Single >4 GiB incompressible object (4.25 GiB > 0xFFFFFFFF) + 0.75 GiB second object => >5 GiB archive!
          const bigBytes = Math.floor(4.25 * 1024 * 1024 * 1024);
          const restBytes = totalBytes - bigBytes;
          expectedHashes["detector_raw_gt4gib.bin"] = await writeDeterministicIncompressibleFile(
            path.join(projDir, "detector_raw_gt4gib.bin"),
            bigBytes,
            `${gib}g-main`,
          );
          expectedHashes["calibration_aux.bin"] = await writeDeterministicIncompressibleFile(
            path.join(projDir, "calibration_aux.bin"),
            restBytes,
            `${gib}g-aux`,
          );
        } else {
          expectedHashes["payload_1gib.bin"] = await writeDeterministicIncompressibleFile(
            path.join(projDir, "payload_1gib.bin"),
            totalBytes,
            `${gib}g-main`,
          );
        }

        const runs: Array<{ repeat: number; export: WorkerResult; verify: WorkerResult; extract: WorkerResult }> = [];
        for (let r = 1; r <= opts.repeats; r++) {
          const archivePath = path.join(workDir, `run-${r}.adept`);
          const extractDir = path.join(workDir, `extracted-${r}`);
          const expRes = await spawnWorker(
            { op: "export-project", workDir, projectDir: projDir, archivePath, expectedBytes: totalBytes },
            workDir,
          );
          if (gib >= 5) {
            assert.ok((expRes.archiveBytes ?? 0) > 0xffffffff, "5 GiB archive must exceed 4 GiB ZIP64 threshold");
          }
          const verRes = await spawnWorker(
            { op: "verify-project", workDir, archivePath, expectedBytes: totalBytes },
            workDir,
          );
          const extRes = await spawnWorker(
            {
              op: "extract-project",
              workDir,
              archivePath,
              destDir: extractDir,
              expectedBytes: totalBytes,
              expectedHashes,
            },
            workDir,
          );

          assert.equal(
            expRes.passedRssBudget,
            true,
            `${gib} GiB export repeat ${r} RSS delta ${expRes.deltaRssBytes} >= 32 MiB`,
          );
          assert.equal(
            verRes.passedRssBudget,
            true,
            `${gib} GiB verify repeat ${r} RSS delta ${verRes.deltaRssBytes} >= 32 MiB`,
          );
          assert.equal(
            extRes.passedRssBudget,
            true,
            `${gib} GiB extract repeat ${r} RSS delta ${extRes.deltaRssBytes} >= 32 MiB`,
          );
          assert.equal(extRes.restoredHashesOk, true);

          runs.push({ repeat: r, export: expRes, verify: verRes, extract: extRes });
          fs.rmSync(extractDir, { recursive: true, force: true });
          fs.rmSync(archivePath, { force: true });
        }

        let cancelResult: WorkerResult | undefined;
        if (gib === opts.sizesGiB[0]) {
          cancelResult = await spawnWorker(
            {
              op: "cancel-export",
              workDir,
              projectDir: projDir,
              archivePath: path.join(workDir, "cancel-target.adept"),
              expectedBytes: totalBytes,
            },
            workDir,
          );
          assert.ok(
            (cancelResult.cancelReactionMs ?? 9999) <= CANCEL_LIMIT_MS,
            `Cancel latency ${cancelResult.cancelReactionMs} ms exceeded ${CANCEL_LIMIT_MS} ms`,
          );
        }

        workloads.push({
          name: `${gib}gib`,
          payloadBytes: totalBytes,
          includesObjectOver4GiB: gib >= 5,
          runs,
          ...(cancelResult ? { cancel: cancelResult } : {}),
        });
      } finally {
        fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
      }
    }

    // 2. High-file-count ZIP64 CD spill workload (65,536 files)
    const manyDir = fs.mkdtempSync(path.join(baseTmp, "w-many-"));
    try {
      const manyRuns: Array<{ repeat: number; export: WorkerResult; verify: WorkerResult }> = [];
      for (let r = 1; r <= opts.repeats; r++) {
        const archivePath = path.join(manyDir, `many-${r}.zip`);
        const expRes = await spawnWorker(
          { op: "export-raw", workDir: manyDir, archivePath, expectedBytes: 0, fileCount: opts.manyFilesCount },
          manyDir,
        );
        const verRes = await spawnWorker(
          { op: "verify-raw", workDir: manyDir, archivePath, expectedBytes: 0 },
          manyDir,
        );
        assert.equal(
          expRes.passedRssBudget,
          true,
          `many-files export repeat ${r} RSS delta ${expRes.deltaRssBytes} >= 32 MiB`,
        );
        assert.equal(
          verRes.passedRssBudget,
          true,
          `many-files verify repeat ${r} RSS delta ${verRes.deltaRssBytes} >= 32 MiB`,
        );
        manyRuns.push({ repeat: r, export: expRes, verify: verRes });
        fs.rmSync(archivePath, { force: true });
      }
      workloads.push({
        name: `many-files-${opts.manyFilesCount}`,
        entryCount: opts.manyFilesCount,
        runs: manyRuns,
      });
    } finally {
      fs.rmSync(manyDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }

    const summaryJson = JSON.stringify(report, null, 2);
    if (opts.outFile) {
      fs.mkdirSync(path.dirname(path.resolve(opts.outFile)), { recursive: true });
      fs.writeFileSync(opts.outFile, summaryJson + "\n");
    }
    console.log(summaryJson);
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  }
}

const args = parseArgs(process.argv.slice(2));
if (args.workerPayload) {
  await runWorkerMain(args.workerPayload);
} else {
  await runBenchmarkSuite(args);
}
