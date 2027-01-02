// @story US-086
import { moveSnapshot } from "../apps/server/src/data.ts";
import { randomBytes } from "node:crypto";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import { gallery } from "../apps/server/src/gallery.ts";
import { setHostKey } from "../apps/server/src/dataLinks.ts";
import { checkProof } from "../apps/server/src/lean.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import { proposeNotebook, verifyNotebook } from "../apps/server/src/notebook-result.ts";
import { checkedRows } from "../packages/execution/src/python-cells.ts";
import {
  packageInventory,
  nativeVersions,
  nativeDiff,
  nativeProfile,
  restoreNative,
} from "../packages/execution/src/native-cells.ts";
import { kernelFolder } from "../packages/execution/src/kernel-install.ts";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { inspectNotebook, insertParameter, digest, provenance } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { upload, save } from "../apps/server/src/notebooks.ts";
import {
  environments,
  compareCapture,
  captureRun,
  startBatch,
  notebookRun,
  cancelKernel,
  kernelBusy,
} from "../apps/server/src/kernel.ts";

test("environment inventory distinguishes missing installations from damaged profiles without leaking paths", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept profiles "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profiles = await environments(root);
  assert.deepEqual(
    profiles.map(p => p.state),
    ["missing", "missing", "missing", "missing"],
  );
  for (const p of profiles)
    fs.mkdirSync(
      p.engine === "python"
        ? kernelFolder(root)
        : path.join(root, "toolchains", p.engine === "lean4" ? "lean-" + p.version : p.engine + "-kernel"),
      {
        recursive: true,
      },
    );
  const invalid = await environments(root);
  assert.deepEqual(
    invalid.map(p => p.state),
    ["invalid", "invalid", "invalid", "invalid"],
  );
  assert.ok(!JSON.stringify(invalid).includes(path.basename(root)));
});
test(
  "fresh isolated Python batches bind streams and errors to notebook revisions",
  { skip: !process.env.ADEPT_TEST_IPYKERNEL },
  async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT ядро "));
    const prefix = process.env.ADEPT_TEST_LEAN_PREFIX;
    const executableSha256 = process.env.ADEPT_TEST_LEAN_DIGEST;
    const hostKey = randomBytes(32);
    if (prefix && executableSha256) await gallery(path.join(dir, "project"), new ScienceWorkerClient());
    const project = new Project(path.join(dir, "project"));
    setHostKey(project, hostKey);
    t.after(() => {
      project.close();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const cells = [
      "import ipywidgets as widgets\nslider=widgets.IntSlider(value=6,min=1,max=9)\nvalues=[6]\nslider.observe(lambda ch:values.append(ch['new']),names='value')\na=6\nfrom IPython.display import display\nh=display('before',display_id=True)",
      "import plotly.graph_objects as go\nfig=go.Figure(go.Scatter(x=[1,2],y=[3,4],mode='lines'))\ndisplay({'application/vnd.plotly.v1+json':fig.to_plotly_json()},raw=True)\nh.update('after')\nprint(a)",
      "values[-1]*7+a-a",
      "1/0",
      "import time;time.sleep(45)",
    ].map((source, i) => ({
      cell_type: "code",
      id: "a" + i,
      metadata: {},
      source,
      execution_count: null,
      outputs: [],
    }));
    const bytes = Buffer.from(
      JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: { kernelspec: { argv: ["false"] } }, cells }),
    );
    upload(project, "u", 0, bytes.toString("base64"));
    const { eventId: versionId } = save(project, "u", "s", {
      notebookId: randomUUID(),
      name: "run.ipynb",
      size: bytes.length,
      digest: digest(bytes),
      previous: null,
    });
    const batch: { versionId: string; positions: number[]; profileDigest?: string } = {
      versionId,
      positions: [0, 1, 2],
    };
    assert.throws(() => startBatch(project, dir, "missing", batch), /ipykernel/);
    const installed = process.env.ADEPT_TEST_IPYKERNEL!;
    const phases = new Set<string>();
    const wait = async (runId: string) => {
      while (kernelBusy(project)) {
        const progress = notebookRun(project, versionId, runId).progress;
        if (progress) phases.add(progress.phase);
        if (progress?.phase === "staging") assert.ok(progress.files > 0);
        await new Promise(r => setTimeout(r, 50));
      }
      return notebookRun(project, versionId, runId);
    };
    const env = (await environments(installed)).find(p => p.engine === "python");
    assert.ok(env?.state === "installed");
    assert.ok(env.packages.some(name => name.startsWith("ipykernel-")));
    assert.throws(
      () => startBatch(project, installed, "bad-pin", { ...batch, profileDigest: "0".repeat(64) }),
      /profile changed/,
    );
    batch.profileDigest = env.profileDigest;
    const first = startBatch(project, installed, "one", batch);
    assert.equal(startBatch(project, installed, "one", batch).runId, first.runId);
    assert.throws(() => startBatch(project, installed, "two", batch), /active/);
    const done = await wait(first.runId);
    assert.ok(phases.has("staging"));
    assert.ok(phases.has("executing"));
    assert.equal(done.progress, undefined);
    assert.equal(done.outcome, "completed");
    assert.match(done.output!, /6\s+\[3\] ok\s+42/);
    assert.equal(done.controls?.[0].widget.variable, "slider");
    const original = done.controls![0].widget;
    assert.ok(original.kind === "IntSlider");
    const parameter = { position: 0, widget: { ...original, value: 9 } };
    const fork = captureRun(project, versionId, first.runId, "fork", "Nine", parameter);
    assert.deepEqual(captureRun(project, versionId, first.runId, "fork", "Nine", parameter), fork);
    assert.throws(
      () =>
        captureRun(project, versionId, first.runId, "fork", "Nine", {
          ...parameter,
          widget: { ...original, value: 4 },
        }),
      /Different notebook/,
    );
    assert.throws(
      () => captureRun(project, versionId, first.runId, "wrong", "Nine", { ...parameter, position: 1 }),
      /Expected a named/,
    );
    assert.throws(
      () => startBatch(project, installed, "changed-profile", { versionId: fork.eventId, positions: [0] }),
      /original Python profile/,
    );
    assert.equal(fork.parameterOrigin?.runId, first.runId);
    assert.equal(inspectNotebook(project.bytes(fork.digest)).cells[1].source, "slider.value = 9");
    assert.deepEqual(project.bytes(digest(bytes)), bytes);
    const portable = Buffer.from(JSON.stringify({ ...JSON.parse(bytes.toString()), cells: cells.slice(0, 3) }));
    const snap = insertParameter(portable, 0, { ...original, value: 9 }, "new-parameter");
    upload(project, "snap", 0, Buffer.from(snap).toString("base64"));
    const v = save(project, "snap", "snapshot-version", {
      notebookId: randomUUID(),
      name: "snapshot.ipynb",
      previous: null,
      size: snap.length,
      digest: digest(Buffer.from(snap)),
    });
    const replay = startBatch(project, installed, "snapshot-replay", { versionId: v.eventId, positions: [0, 1, 2, 3] });
    while (kernelBusy(project)) await new Promise(r => setTimeout(r, 50));
    assert.match(notebookRun(project, v.eventId, replay.runId).output!, /\[4\] ok\s+63/);
    const copy = captureRun(project, v.eventId, replay.runId, "named", "Slider 9");
    assert.equal(copy.name, "Slider 9.ipynb");
    assert.throws(() => captureRun(project, v.eventId, replay.runId, "named", "Other"), /Different notebook/);
    const all = { profileDigest: env.profileDigest, versionId: copy.eventId, positions: [0, 1, 2, 3] };
    const rerun = startBatch(project, installed, "reproduce", all);
    while (kernelBusy(project)) await new Promise(r => setTimeout(r, 50));
    const checked = notebookRun(project, copy.eventId, rerun.runId);
    assert.equal(checked.snapshotCheck, "sameOutputs");
    assert.throws(() => proposeNotebook(project, v.eventId, replay.runId, "bad-result"), /pinned/);
    const proposed = proposeNotebook(project, copy.eventId, rerun.runId, "result");
    assert.deepEqual(proposeNotebook(project, copy.eventId, rerun.runId, "result"), proposed);
    assert.equal(project.results.get(proposed.attemptId)?.execution?.engineId, "adept.notebook");
    assert.ok(project.verify().ok);
    const verified = await verifyNotebook(project, installed, proposed.attemptId, "verify-result");
    assert.equal(verified.passed, true);
    assert.deepEqual(await verifyNotebook(project, installed, proposed.attemptId, "verify-result"), verified);
    const { bindingId, attemptId } = proposed;
    assert.equal(project.bindings.get(bindingId)?.accepted, null);
    project.commit({
      type: "Accepted",
      requestId: "review-notebook",
      data: {
        attempt: attemptId,
        bindingId,
        expectedAccepted: null,
        expectedTarget: project.bindings.get(bindingId)!.target,
      },
    });
    const doc = { manuscriptId: "notebook-paper" };
    paperRpc(
      project,
      "manuscript.document.create",
      { ...doc, document: { title: "Experiment", text: "Reproduced outputs " }, expectedRevision: 0 },
      "new-paper",
    );
    const { revision, baseDigest } = paperRpc(project, "manuscript.document.get", doc);
    paperRpc(
      project,
      "manuscript.bind",
      {
        ...doc,
        expectedRevision: revision,
        baseDigest,
        binding: { key: "experiment", attemptId, artifactId: "outputs" },
      },
      "bind-replay",
    );
    if (prefix && executableSha256) {
      const proof = project.results.get("LEAN1")!.artifacts[0];
      if (proof.kind !== "proof") assert.fail();
      const target = { attemptId: "LEAN1", artifactId: proof.artifactId, sourceDigest: proof.sourceDigest };
      const checked = await checkProof(project, dir, randomUUID(), target, { prefix, executableSha256 });
      assert.equal(checked.status, "verified");
      project.commit({
        type: "Accepted",
        requestId: randomUUID(),
        data: {
          attempt: target.attemptId,
          bindingId: "gallery.lean1",
          expectedAccepted: null,
          expectedTarget: project.bindings.get("gallery.lean1")!.target,
        },
      });
      const current = paperRpc(project, "manuscript.document.get", doc);
      paperRpc(
        project,
        "manuscript.bind",
        {
          ...doc,
          expectedRevision: current.revision,
          baseDigest: current.baseDigest,
          binding: { key: "identity", attemptId: target.attemptId, artifactId: target.artifactId },
        },
        randomUUID(),
      );
    }
    const paper = paperRpc(project, "manuscript.document.get", doc);
    assert.equal(paper.allowed, true);
    assert.match(JSON.stringify(paper), new RegExp(attemptId));
    const exported = path.join(dir, "exported");
    const restored = path.join(dir, "restored");
    await moveSnapshot(project.dir, exported, project);
    await moveSnapshot(exported, restored);
    const reopened = new Project(restored);
    try {
      if (prefix && executableSha256) {
        setHostKey(reopened, randomBytes(32));
        const foreign = paperRpc(reopened, "manuscript.document.get", doc);
        assert.equal(foreign.allowed, false);
        assert.equal(foreign.bindings[1].status, "unverified_proof");
      }
      setHostKey(reopened, hostKey);
      if (prefix && executableSha256) {
        // Receipts bind to the original project directory even on the same host.
        assert.equal(paperRpc(reopened, "manuscript.document.get", doc).allowed, false);
        const proof = reopened.results.get("LEAN1")!.artifacts[0];
        if (proof.kind !== "proof") assert.fail();
        const target = { attemptId: "LEAN1", artifactId: proof.artifactId, sourceDigest: proof.sourceDigest };
        assert.equal(
          (await checkProof(reopened, dir, randomUUID(), target, { prefix, executableSha256 })).status,
          "verified",
        );
      }
      assert.ok(reopened.verify().ok);
      assert.equal(reopened.bindings.get(bindingId)?.accepted, attemptId);
      assert.deepEqual(paperRpc(reopened, "manuscript.document.get", doc), paper);
      const verifiedAgain = await verifyNotebook(reopened, installed, attemptId, "verify-restored");
      assert.ok(verifiedAgain.passed);
      const next = insertParameter(portable, 0, { ...original, value: 4 }, "parameter-four");
      upload(reopened, "four", 0, Buffer.from(next).toString("base64"));
      const changed = save(reopened, "four", "four-version", {
        notebookId: randomUUID(),
        name: "four.ipynb",
        previous: null,
        size: next.length,
        digest: digest(Buffer.from(next)),
      });
      const execute = async (versionId: string, request: string) => {
        const job = startBatch(reopened, installed, request, { ...all, versionId });
        while (kernelBusy(reopened)) await new Promise(r => setTimeout(r, 50));
        return notebookRun(reopened, versionId, job.runId);
      };
      const four = await execute(changed.eventId, "four");
      assert.match(four.output!, /\[4\] ok\s+28/);
      const second = captureRun(reopened, changed.eventId, four.runId, "capture-four", "Slider 4");
      const check = await execute(second.eventId, "check-four");
      assert.equal(check.snapshotCheck, "sameOutputs");
      const readPaper = () => paperRpc(reopened, "manuscript.document.get", doc);
      assert.deepEqual(readPaper(), paper);
      const replacement = proposeNotebook(reopened, second.eventId, check.runId, "replace", attemptId);
      assert.equal(replacement.bindingId, bindingId);
      assert.equal(readPaper().allowed, false);
      assert.throws(() => proposeNotebook(reopened, second.eventId, check.runId, "replace"), /Conflicting/);
      reopened.commit({
        type: "Accepted",
        requestId: "accept-four",
        data: {
          bindingId,
          attempt: replacement.attemptId,
          expectedTarget: reopened.bindings.get(bindingId)!.target,
          expectedAccepted: reopened.bindings.get(bindingId)!.accepted,
        },
      });
      assert.deepEqual(proposeNotebook(reopened, second.eventId, check.runId, "replace", attemptId), replacement);
      const update = (method: "manuscript.proposeUpdate" | "manuscript.applyChangeSet") => {
        const { revision, baseDigest } = readPaper();
        paperRpc(reopened, method, { ...doc, expectedRevision: revision, baseDigest, keys: ["experiment"] }, method);
      };
      assert.equal(readPaper().revision, paper.revision);
      assert.equal(readPaper().rendered, paper.rendered);
      update("manuscript.proposeUpdate");
      assert.equal(readPaper().revision, paper.revision + 1);
      assert.equal(readPaper().bindings[0].attemptId, attemptId);
      assert.equal(readPaper().proposals[0].attemptId, replacement.attemptId);
      assert.equal(readPaper().rendered, paper.rendered);
      update("manuscript.applyChangeSet");
      assert.equal(readPaper().revision, paper.revision + 2);
      assert.equal(readPaper().bindings[0].attemptId, replacement.attemptId);
      assert.equal(readPaper().allowed, true);
      if (prefix && executableSha256) assert.deepEqual(readPaper().bindings[1], paper.bindings[1]);
      assert.ok(reopened.verify().ok);
    } finally {
      reopened.close();
    }
    const runData = JSON.parse(project.bytes(checked.reportDigest!).toString());
    const copiedCells = inspectNotebook(project.bytes(copy.digest)).cells;
    assert.equal(
      compareCapture(project, replay.runId, copiedCells, { ...all, positions: [0] }, runData).snapshotCheck,
      "incomplete",
    );
    assert.equal(
      compareCapture(project, replay.runId, copiedCells, all, { ...runData, environmentDigest: "different" })
        .snapshotCheck,
      "differentEnvironment",
    );
    runData.rows[3].outputs = [];
    assert.deepEqual(checked.snapshotDifferences, []);
    runData.rows[0].controls = [{ value: 42 }];
    const changed = compareCapture(project, replay.runId, copiedCells, all, runData);
    assert.equal(changed.snapshotCheck, "changedOutputs");
    assert.deepEqual(
      changed.snapshotDifferences?.map(({ position, field }) => [position, field]),
      [
        [0, "controls"],
        [3, "outputs"],
      ],
    );
    assert.equal(changed.snapshotDifferences?.[1].after, digest("[]"));
    const saved = captureRun(project, versionId, first.runId, "snapshot");
    assert.deepEqual(captureRun(project, versionId, first.runId, "snapshot"), saved);
    assert.throws(() => captureRun(project, randomUUID(), first.runId, "snapshot"), /revision/);
    assert.notEqual(saved.digest, digest(bytes));
    const output = JSON.parse(project.bytes(saved.digest).toString());
    assert.deepEqual(inspectNotebook(project.bytes(saved.digest)).cells[1].plots[0].plot.series[0].y, [3, 4]);
    assert.deepEqual(
      output.cells.map((c: { execution_count: number | null }) => c.execution_count),
      [1, 2, 3, null, null],
    );
    assert.equal(output.cells[0].outputs[0].data["text/plain"], "'after'");
    assert.equal(output.cells[2].outputs[0].data["text/plain"], "42");
    assert.equal(output.metadata.adept_run.reportDigest, done.reportDigest);
    assert.deepEqual(project.bytes(digest(bytes)), bytes);
    const report = JSON.parse(project.bytes(done.reportDigest!).toString());
    const revisions = new Map<string, string>(
      report.trace.map((s: { cell: string; revision: string }) => [s.cell, s.revision]),
    );
    revisions.set("a0", digest("edited"));
    const deps = provenance(report.trace, report.trace[2].executionId, revisions);
    assert.equal(deps.status, "conservative");
    assert.deepEqual(
      deps.predecessors?.map(step => step.cell),
      ["a1"],
    );
    assert.deepEqual(
      deps.outdated?.map(step => step.cell),
      ["a0"],
    );
    const other = startBatch(project, installed, "fresh", { versionId, positions: [2] });
    const fresh = await wait(other.runId);
    assert.equal(fresh.outcome, "failed");
    assert.match(fresh.output!, /NameError/);
    assert.throws(() => captureRun(project, versionId, fresh.runId, "snapshot"), /Different notebook/);
    const failure = captureRun(project, versionId, fresh.runId, "failure");
    assert.equal(JSON.parse(project.bytes(failure.digest).toString()).cells[2].outputs[0].ename, "NameError");
    const slow = startBatch(project, installed, "slow", { versionId, positions: [4] });
    assert.equal(cancelKernel(project, first.runId), false);
    assert.equal(cancelKernel(project, slow.runId), true);
    assert.equal((await wait(slow.runId)).outcome, "cancelled");
    assert.ok(project.verify().ok);
  },
);

for (const engine of ["r", "julia"] as const)
  test(
    engine + " runs ordered cells in isolation and stops at a failed cell",
    { skip: !process.env.ADEPT_TEST_NATIVE_KERNELS, timeout: 360000 },
    async t => {
      const host = process.env.ADEPT_TEST_NATIVE_KERNELS!;
      const profile = (await environments(host)).find(p => p.engine === engine);
      assert.ok(profile?.state === "installed");
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT ядро "));
      const project = new Project(path.join(dir, "project"));
      t.after(() => {
        project.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
      });
      const cells = [
        engine === "r" ? 'a <- 21; cat("ready")' : 'a = 21; println("ready")',
        "2*a",
        engine === "r" ? 'stop("halt")' : 'error("halt")',
        "12345",
      ].map((source, i) => ({
        cell_type: "code",
        id: "c" + i,
        metadata: {},
        source,
        execution_count: null,
        outputs: [],
      }));
      const bytes = Buffer.from(JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: {}, cells }));
      upload(project, "u", 0, bytes.toString("base64"));
      const { eventId: versionId } = save(project, "u", "s", {
        notebookId: randomUUID(),
        name: "native.ipynb",
        size: bytes.length,
        digest: digest(bytes),
        previous: null,
      });
      const batch = { engine, positions: [0, 1, 2, 3], versionId, profileDigest: profile.profileDigest };
      const run = startBatch(project, host, "run", batch);
      while (kernelBusy(project)) await new Promise(r => setTimeout(r, 100));
      const done = notebookRun(project, versionId, run.runId);
      assert.equal(done.outcome, "failed");
      assert.ok(done.reportDigest);
      assert.match(done.output!, /ready[\s\S]*42[\s\S]*halt/);
      assert.doesNotMatch(done.output!, /12345/);
      const report = JSON.parse(project.bytes(done.reportDigest).toString());
      assert.equal(report.rows.length, 3);
      assert.equal(
        report.sandbox,
        process.platform === "win32" ? "win-job-appcontainer" : process.platform === "linux" ? "bwrap" : "seatbelt",
      );
      assert.equal(report.engine, engine);
    },
  );

test("a corrupt native profile cannot replace another active revision or redirect a running job", async t => {
  const host = fs.mkdtempSync(path.join(os.tmpdir(), "kernel-versions-"));
  t.after(() => fs.rmSync(host, { recursive: true, force: true }));
  const root = path.join(host, "toolchains", "julia-kernel");
  const a = randomUUID(),
    b = randomUUID();
  for (const id of [a, b]) {
    const dir = path.join(root, "versions", id);
    await fs.promises.mkdir(path.join(dir, "files", "bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "files", "bin", process.platform === "win32" ? "julia.exe" : "julia"), id);
    fs.writeFileSync(
      path.join(dir, "profile.json"),
      JSON.stringify({ version: "test", environmentDigest: digest(id), executableDigest: digest(id) }),
    );
  }
  assert.equal((await environments(host)).find(p => p.engine === "julia")?.state, "missing");
  assert.ok((await nativeVersions(host, "julia")).every(v => !v.active));
  const pointer = path.join(root, "active");
  fs.writeFileSync(pointer, a);
  const pinned = await nativeProfile(host, "julia");
  fs.writeFileSync(pointer, b);
  assert.notEqual((await nativeProfile(host, "julia")).source, pinned.source);
  assert.equal((await nativeVersions(host, "julia")).find(v => v.active)?.id, b);
  await assert.rejects(restoreNative(host, "julia", "../escape"));
  await fs.promises.mkdir(path.join(pinned.source, "project"));
  fs.writeFileSync(path.join(pinned.source, "project", "Manifest.toml"), "");
  await assert.rejects(restoreNative(host, "julia", a), /Environment changed/);
  await assert.rejects(nativeDiff(host, "julia", a), /Environment changed/);
  fs.writeFileSync(path.join(root, "versions", a, "profile.json"), "broken");
  const profiles = await nativeVersions(host, "julia");
  assert.equal(profiles.find(p => p.id === a)?.state, "invalid");
  assert.equal(profiles.find(p => p.active)?.id, b);
  assert.equal(fs.readFileSync(pointer, "utf8"), b);
});

test("kernel failures take precedence over output and malformed replies do not leak into the journal", () => {
  const result = { timedOut: false, outputLimitExceeded: false, exitCode: 0 };
  for (const [change, code] of [
    [{ timedOut: true }, "kernelTimeout"],
    [{ outputLimitExceeded: true }, "kernelLimit"],
    [{ exitCode: 1 }, "kernelExit"],
    [{}, "kernelReply"],
  ] as const)
    assert.throws(() => checkedRows({ ...result, ...change }, "bad response", ["x"]), { code });
  const row = { message: "same", status: "ok", outputs: [] };
  assert.throws(() => checkedRows(result, JSON.stringify([row, row]), ["x", "y"]), { code: "kernelReply" });
});

test("native package inventory exposes only names and versions", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-meta-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const library = path.join(dir, "lib/R/library/IRkernel");
  fs.mkdirSync(library, { recursive: true });
  fs.writeFileSync(path.join(library, "DESCRIPTION"), "Package: IRkernel\r\nVersion: 1.3.2\r\nAuthor: private");
  fs.mkdirSync(path.join(dir, "project"));
  fs.writeFileSync(
    path.join(dir, "project", "Manifest.toml"),
    '[[deps.IJulia]]\npath = "/private"\nversion = "1.34.5"\n[[deps.Example]]\nversion = "/private"',
  );
  assert.deepEqual(await packageInventory(dir, "r"), ["IRkernel 1.3.2"]);
  assert.deepEqual(await packageInventory(dir, "julia"), ["Example", "IJulia 1.34.5"]);
});
