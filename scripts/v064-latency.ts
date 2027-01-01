// Measure a fresh kernel and repeat the identical cell in the same session.
// This is kernel end-to-end time, including sandbox preparation and persistence.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { digest } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { upload, save } from "../apps/server/src/notebooks.ts";
import { environments, startBatch, waitForBatch, notebookRun, stopKernel } from "../apps/server/src/kernel.ts";

const host = process.env.ADEPT_TEST_NATIVE_KERNELS;
assert.ok(host, "Set ADEPT_TEST_NATIVE_KERNELS to a dedicated test host");
const engine = process.argv[2];
assert.ok(engine === "python" || engine === "r" || engine === "julia");
const profile = (await environments(host)).find(p => p.engine === engine);
assert.ok(profile?.state === "installed");
const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-latency-"));
const p = new Project(root);
try {
  const bytes = Buffer.from(
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {
        kernelspec: {
          language: engine,
          display_name: engine,
          name: engine === "python" ? "python3" : engine === "r" ? "ir" : "julia-1.13",
        },
      },
      cells: [{ id: "result", cell_type: "code", execution_count: null, metadata: {}, outputs: [], source: "6*7" }],
    }),
  );
  const id = randomUUID();
  upload(p, id, 0, bytes.toString("base64"));
  const versionId = save(p, id, randomUUID(), {
    name: "timing.ipynb",
    notebookId: randomUUID(),
    previous: null,
    size: bytes.length,
    digest: digest(bytes),
  }).eventId;
  let after: string | null = null;
  const times: number[] = [];
  for (let i = 0; i <= 30; i++) {
    const start = performance.now();
    const { runId }: { runId: string } = startBatch(p, host, randomUUID(), {
      engine,
      profileDigest: profile.profileDigest,
      versionId,
      positions: [0],
      live: { after },
    });
    await waitForBatch(p, runId);
    const run = notebookRun(p, versionId, runId);
    assert.equal(run.outcome, "completed");
    assert.match(run.output!, /\b42\b/);
    times.push(performance.now() - start);
    after = runId;
  }
  const warm = times.slice(1).sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      engine,
      platform: process.platform,
      arch: process.arch,
      profileDigest: profile.profileDigest,
      coldMs: times[0],
      warmP95Ms: warm[Math.ceil(0.95 * warm.length) - 1],
      warmMs: times.slice(1),
    }),
  );
} finally {
  await stopKernel(p, performance.now() + 10000);
  p.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
