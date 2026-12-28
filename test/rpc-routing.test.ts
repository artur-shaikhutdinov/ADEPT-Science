// Every method of the host still reaches its handler (R3, #63). `host.ts` is split into `handlers/` by command family: a
// method that is lost on the way, or that another family takes, answers differently here. No project is open, so a
// method answers before it does any work. The answers do not depend on this computer: nothing here asks Zotero or another
// program, the network, the OS keychain or the user's profile.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { Zotero } from "../apps/server/src/zotero.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";

const list = (names: string) => names.trim().split(/\s+/);

/** Methods that look for their project first, over WebSocket and over IPC. */
const NEEDS_PROJECT = list(`
  host.projects.close host.projects.trust.set
  harness.approval.list harness.approval.decide harness.plan.list harness.plan.approve harness.plan.reject
  harness.plan.revise harness.session.start harness.session.list harness.session.close harness.turn.send
  harness.turn.queue harness.turn.steer harness.turn.unqueue harness.turn.interrupt harness.turn.cancel harness.lease.acquire harness.lease.release
  harness.events.subscribe harness.wire.read harness.wire.subscribe harness.live.probe
  review.submit review.withdraw review.record review.packet.preview review.dispatch review.objection.decide
  exec.run.start exec.run.status exec.run.logs exec.run.cancel exec.sandbox.probe
  project.inspect project.demo project.evidence project.rerunVerify
  graph.evidence.get graph.artifact.get graph.snapshot graph.query graph.node.get graph.lineage.get graph.compare
  graph.artifact.lineage graph.artifacts.list graph.artifact.describe graph.impact graph.compare.v2 graph.branch.create
  graph.deadEnd.record graph.epistemic.list graph.epistemic.get graph.epistemic.history graph.epistemic.record
  workspace.files.list workspace.files.read workspace.git.status workspace.diff.turn
  terminal.open terminal.list terminal.input terminal.resize terminal.close terminal.subscribe
  jobs.load jobs.status jobs.lines jobs.cancel
  stream.read stream.subscribe
  journal.subscribe journal.receipt journal.verify
  thread.list thread.history thread.create thread.update thread.archive thread.restore
  science.oscillator.editStiffness science.oscillator.run science.verify.record science.calibration.run
  comparison.cancel comparison.page comparison.release comparison.snapshot.list
  comparison.snapshot.sources comparison.snapshot.get comparison.snapshot.verify comparison.prepare comparison.resolve
  comparison.snapshot.create
  tex.compile tex.cancel
  library.attachment.list library.attachment.materials library.attachment.open library.attachment.verify library.search
  dataset.get dataset.history dataset.list dataset.verify dataset.import.begin dataset.import.append
  dataset.import.preview dataset.import.commit dataset.import.cancel
  table.describe table.query table.statistics
  plot.nearest plot.query
  data.operation.get data.operation.cancel
  calibration.preview
  citation.confirmReading citation.create citation.exportBibTeX citation.get citation.history citation.import.apply
  citation.import.preview citation.list citation.update citation.verify
  publication.get publication.list
  manuscript.document.list manuscript.document.get manuscript.document.create manuscript.document.update
  manuscript.document.archive manuscript.document.restore manuscript.document.duplicate
  manuscript.revision.list manuscript.revision.get manuscript.revision.diff manuscript.revision.save
  manuscript.revision.restore manuscript.draft.get manuscript.draft.save manuscript.draft.discard
  manuscript.binding.list manuscript.binding.remove manuscript.validate manuscript.impact manuscript.rebind
  manuscript.applyChangeSet manuscript.citation.refresh manuscript.classify manuscript.export.source
  manuscript.list manuscript.get manuscript.history manuscript.bind manuscript.proposeUpdate manuscript.acceptUpdate
  manuscript.keepPrevious manuscript.markHistorical manuscript.export.preview
`);

/** Methods that refuse a WebSocket client before they look for the project. */
const LOCAL_ONLY = list(`
  project.export project.exportDirectory
  dataset.relink data.export comparison.export
  zotero.search zotero.collections zotero.changes zotero.material.list zotero.pdf.import zotero.pdf.list
  zotero.sync.preview zotero.sync.apply zotero.sync.cancel zotero.sync.receipt
  library.attachment.import manuscript.export
`);

/** The other methods: params, and the outcome over WebSocket and over IPC. `host.shutdown` is not here: it stops the host. */
const OTHERS: [method: string, params: object, ws: string, ipc?: string][] = [
  ["host.projects.list", {}, "ok"],
  ["host.projects.open", {}, "INVALID_REQUEST"],
  ["host.ping", {}, "ok"],
  ["host.info", {}, "ok"],
  ["host.config.get", {}, "ok"],
  ["host.config.update", {}, "ok"],
  ["host.config.migrateLocalStorage", {}, "ok"],
  ["host.config.subscribe", {}, "ok"],
  ["host.config.unsubscribe", {}, "ok"],
  ["host.inbox.list", {}, "ok"],
  ["host.inbox.subscribe", {}, "ok"],
  ["host.sample.open", { kind: "none" }, "INVALID_REQUEST"],
  ["keychain.status", {}, "ok"],
  ["keychain.setLocal", {}, "UNAUTHORIZED", "INVALID_REQUEST"],
  ["keychain.deleteLocal", {}, "UNAUTHORIZED", "INVALID_REQUEST"],
  ["project.notebook", {}, "ok"],
  ["project.importDirectory", {}, "UNAUTHORIZED", "INVALID_REQUEST"],
  ["journal.unsubscribe", {}, "ok"],
  ["stream.unsubscribe", {}, "ok"],
  ["terminal.unsubscribe", {}, "ok"],
  ["harness.events.unsubscribe", {}, "ok"],
  ["harness.wire.unsubscribe", {}, "ok"],
  ["harness.catalog.list", {}, "ok"],
  ["harness.profile.register", {}, "INVALID_REQUEST"],
  ["harness.profile.remove", { profileId: "none" }, "ok"],
  ["harness.profile.probe", { profileId: "none" }, "HARNESS_UNAVAILABLE"],
  ["harness.diagnostics.list", {}, "ok"],
  ["harness.conformance.run", { profileId: "none" }, "HARNESS_UNAVAILABLE"],
  ["harness.models.resetHealth", {}, "INVALID_REQUEST"],
  ["harness.models.list", {}, "ok"],
  ["plot.convertAxes", {}, "INVALID_REQUEST"],
  ["tex.status", {}, "ok"],
];

/** Methods that only ask the science worker, their params, and what they call. The test answers instead of Python. */
const SCIENCE = [
  ["science.env", {}, "environment"],
  ["science.cas.verify", { lhs: "x", rhs: "x" }, "verifyIdentityCas"],
  ["science.units.check", {}, "checkUnits"],
  [
    "science.metrology.propagate",
    { formula: "R", inputs: [{ name: "R", value: 1, uncertainty: 1 }] },
    "propagateUncertainty",
  ],
  ["science.metrology.fit", { x: [1], y: [1] }, "calibrationFit"],
  ["science.metrology.auditUnits", { source: "" }, "auditUnits"],
] as const;

/** Methods that only ask Zotero or its web service, their params, and what they call. The test answers instead. */
const ZOTERO = [
  ["zotero.status", {}, "status"],
  ["zotero.connect", { key: "k".repeat(16) }, "connect"],
] as const;

test("every method reaches its handler, and an unknown one is refused", async t => {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-routing-"));
  // No PATH and an empty home: harness.diagnostics.list finds no CLI and no account.
  const server = new HostServer(hostDir, { env: {}, homeDir: hostDir }, { keychain: new InMemoryKeychainBackend() });
  await server.listen();
  const { client: ws } = await HostClient.connect({ hostDir, transport: "ws" });
  const { client: ipc } = await HostClient.connect({ hostDir, transport: "ipc" });
  t.after(async () => {
    ws.close();
    ipc.close();
    await server.close();
    fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const failure = (client: HostClient, method: string, params: object) =>
    client.requestByName<unknown>(method, { projectId: "closed", ...params }).then(
      () => null,
      (err: ServiceError) => err.failure,
    );
  const code = async (client: HostClient, method: string, params = {}) =>
    (await failure(client, method, params))?.code ?? "ok";

  for (const method of NEEDS_PROJECT) {
    assert.equal(await code(ws, method), "PROJECT_NOT_OPEN", `${method} over WebSocket`);
    assert.equal(await code(ipc, method), "PROJECT_NOT_OPEN", `${method} over IPC`);
  }
  for (const method of LOCAL_ONLY) {
    assert.equal(await code(ws, method), "UNAUTHORIZED", `${method} over WebSocket`);
    assert.equal(await code(ipc, method), "PROJECT_NOT_OPEN", `${method} over IPC`);
  }
  // tex.status compiles a document if `pnpm build` was given a TeX kit; its manifest is not there for this test.
  t.mock.method(fsp, "readFile", () => Promise.reject(new Error("No TeX kit")));
  for (const [method, params, overWs, overIpc = overWs] of OTHERS) {
    assert.equal(await code(ws, method, params), overWs, `${method} over WebSocket`);
    assert.equal(await code(ipc, method, params), overIpc, `${method} over IPC`);
  }
  for (const [method, params, call] of SCIENCE) {
    t.mock.method(ScienceWorkerClient.prototype, call, () => Promise.resolve({ called: call }));
    assert.deepEqual(await ws.requestByName<unknown>(method, params), { called: call }, method);
  }
  for (const [method, params, call] of ZOTERO) {
    t.mock.method(Zotero.prototype, call, () => Promise.resolve({ called: call }));
    assert.equal(await code(ws, method), "UNAUTHORIZED", `${method} over WebSocket`);
    assert.deepEqual(await ipc.requestByName<unknown>(method, params), { called: call }, method);
  }
  for (const method of [
    "terminal.nope",
    "exec.nope",
    "dataset.nope",
    "comparison.nope",
    "library.nope",
    "library.attachment.nope",
    "manuscript.nope",
    "publication.nope",
    "graph.epistemic.nope",
    "tex.nope",
    "zotero.nope",
    "zotero.",
    "constructor",
    "__proto__",
    "toString",
    "",
  ]) {
    const refused = await failure(ipc, method, {});
    assert.equal(refused?.code, "INVALID_REQUEST", method);
    assert.equal(refused?.message, `Unsupported host method: ${method}`);
  }
});

test("host.ping and host.info say which host answers, to every client", async t => {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-routing-"));
  const options = { keychain: new InMemoryKeychainBackend(), daemonEntry: path.join(hostDir, "daemon.mjs") };
  const server = new HostServer(hostDir, { env: {}, homeDir: hostDir }, options);
  const { ipcEndpoint, wsUrl, httpUrl } = await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(hostDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const { hostId } = server;
  const { pid } = process;
  const { daemonEntry } = options;
  for (const transport of ["ipc", "ws"] as const) {
    const { client } = await HostClient.connect({ hostDir, transport });
    t.after(() => client.close());
    const { rss, ...ping } = await client.request("host.ping", {});
    assert.ok(rss > 0);
    assert.deepEqual(ping, { pid, hostId });
    const about = { hostId, pid, hostDir, ipcEndpoint, wsUrl, httpUrl, daemonEntry, projects: [], inboxCount: 0 };
    assert.deepEqual(await client.request("host.info", {}), about);
  }
});
