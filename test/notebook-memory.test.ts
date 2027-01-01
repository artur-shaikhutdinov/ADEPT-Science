import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { digest, inspectNotebook } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import {
  startBatch,
  waitForBatch,
  notebookRun,
  notebookRuns,
  stopKernel,
  kernelSession,
  captureRun,
  environments,
} from "../apps/server/src/kernel.ts";
import { upload, save, read } from "../apps/server/src/notebooks.ts";
import { proposeNotebook } from "../apps/server/src/notebook-result.ts";
for (const engine of ["python", "r", "julia"] as const) {
  const host = process.env[engine === "python" ? "ADEPT_TEST_IPYKERNEL" : "ADEPT_TEST_NATIVE_KERNELS"];
  test(
    engine + " keeps executed A(4) when only B is run after editing A(9), then resets for a clean run",
    { skip: !host, timeout: 360000 },
    async t => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-memory-"));
      const p = new Project(root);
      t.after(async () => {
        await stopKernel(p, performance.now() + 10000);
        p.close();
        fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
      });
      const profile = (await environments(host!)).find(i => i.engine === engine);
      assert.ok(profile?.state === "installed");
      const notebookId = randomUUID();
      function revision(k: number, previous: string | null) {
        const cells = [
          "k=" + k,
          "k+10",
          ...(engine === "python"
            ? [
                "import ipywidgets as w\nslider=w.IntSlider(value=4,min=1,max=10)\nvalues=[]\nslider.observe(lambda change:values.append(change['new']),names='value')",
                "values",
              ]
            : []),
        ].map((source, i) => ({
          id: "cell" + i,
          cell_type: "code",
          source,
          execution_count: i === 1 ? 12 : null,
          metadata: {},
          outputs: i === 1 ? [{ output_type: "stream", name: "stdout", text: "unknown previous result" }] : [],
        }));
        const bytes = Buffer.from(
          JSON.stringify({
            cells,
            metadata: {
              kernelspec: {
                name: engine === "python" ? "python3" : engine === "r" ? "ir" : "julia-1.13",
                language: engine,
                display_name: engine,
              },
            },
            nbformat: 4,
            nbformat_minor: 5,
          }),
        );
        const id = randomUUID();
        upload(p, id, 0, bytes.toString("base64"));
        const version = save(p, id, randomUUID(), {
          name: "model.ipynb",
          notebookId,
          size: bytes.length,
          digest: digest(bytes),
          previous,
        }).eventId;
        const imported = inspectNotebook(Buffer.from(read(p, version, 0), "base64"));
        assert.equal(imported.cells[1].provenance, "unknown");
        assert.deepEqual(Buffer.from(imported.exportOriginal()), bytes);
        assert.deepEqual(notebookRuns(p, version), []);
        return version;
      }
      const env = { engine, profileDigest: profile.profileDigest };
      const unavailable = await environments(path.join(root, "empty"));
      assert.equal(unavailable.find(x => x.engine === engine)?.state, "missing");
      const first = revision(4, null);
      const missingInput = startBatch(p, host!, randomUUID(), { ...env, versionId: first, positions: [1] });
      await waitForBatch(p, missingInput.runId);
      const failed = notebookRun(p, first, missingInput.runId);
      assert.equal(failed.outcome, "failed");
      assert.match(failed.output!, /\[2\] error/);
      assert.doesNotMatch(failed.output!, /unknown previous result/);
      const a = startBatch(p, host!, randomUUID(), { ...env, versionId: first, positions: [0], live: { after: null } });
      await waitForBatch(p, a.runId);
      assert.equal(notebookRun(p, first, a.runId).outcome, "completed");
      const next = revision(9, first);
      const input = { ...env, versionId: next, positions: [1], live: { after: a.runId } };
      const b = startBatch(p, host!, randomUUID(), input);
      await waitForBatch(p, b.runId);
      const result = notebookRun(p, next, b.runId);
      assert.equal(result.outcome, "completed");
      assert.match(result.output!, /14/);
      assert.deepEqual(result.staleInputs, [0]);
      const trace = JSON.parse(p.bytes(result.reportDigest!).toString()).trace[0];
      assert.equal(trace.kernelInstanceId, a.runId);
      assert.equal(trace.cell, "cell1");
      assert.equal(trace.revision, digest("k+10"));
      assert.equal(result.profileDigest, profile.profileDigest);
      const executed = notebookRun(p, first, a.runId);
      assert.equal(JSON.parse(p.bytes(executed.reportDigest!).toString()).trace[0].revision, digest("k=4"));
      assert.deepEqual(trace.predecessors, [a.runId + "/0"]);
      assert.throws(() => startBatch(p, host!, randomUUID(), input), /session changed/);
      assert.throws(() => captureRun(p, next, b.runId, randomUUID()), /recorded outputs/);
      assert.throws(() => proposeNotebook(p, next, b.runId, randomUUID()), /pinned/);
      if (engine === "python") {
        const widgets = startBatch(p, host!, randomUUID(), {
          ...env,
          versionId: next,
          positions: [2],
          live: { after: b.runId },
        });
        await waitForBatch(p, widgets.runId);
        const widget = notebookRun(p, next, widgets.runId).controls![0].widget;
        assert.ok(widget.kind === "IntSlider");
        const update = {
          ...env,
          versionId: next,
          positions: [2],
          live: { after: widgets.runId, control: { ...widget, value: 9 } },
        };
        assert.throws(
          () =>
            startBatch(p, host!, randomUUID(), {
              ...update,
              live: { ...update.live, control: { ...update.live.control, variable: "other" } },
            }),
          /Unknown widget/,
        );
        const changed = startBatch(p, host!, randomUUID(), update);
        await waitForBatch(p, changed.runId);
        assert.equal(notebookRun(p, next, changed.runId).controls![0].widget.value, 9);
        const callback = startBatch(p, host!, randomUUID(), {
          ...env,
          versionId: next,
          positions: [3],
          live: { after: changed.runId },
        });
        await waitForBatch(p, callback.runId);
        assert.match(notebookRun(p, next, callback.runId).output!, /\[9\]/);
      }
      await stopKernel(p, performance.now() + 10000);
      assert.equal(kernelSession(p), null);
      assert.throws(() => startBatch(p, host!, randomUUID(), input), /session changed/);
      const clean = startBatch(p, host!, randomUUID(), { ...env, versionId: next, positions: [0, 1] });
      await waitForBatch(p, clean.runId);
      const replay = notebookRun(p, next, clean.runId);
      assert.match(replay.output!, /19/);
      const cleanTrace = JSON.parse(p.bytes(replay.reportDigest!).toString()).trace;
      assert.equal(cleanTrace[0].revision, digest("k=9"));
      assert.equal(cleanTrace[1].kernelInstanceId, clean.runId);
      assert.deepEqual(cleanTrace[1].predecessors, [clean.runId + "/0"]);
      assert.equal(p.verify().ok, true);
    },
  );
}
