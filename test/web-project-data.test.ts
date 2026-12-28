import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createEventRouter } from "../apps/web/src/lib/eventRouter.ts";
import { unwrittenChunks } from "../apps/web/src/lib/terminalText.ts";
import { ScientificSelectionManager } from "../apps/web/src/lib/scientificSelection.ts";
import { ThreadSessionRegistry } from "../apps/web/src/lib/sessionRegistry.ts";
import { clearOutboxEntry, listOutboxEntries, saveOutboxEntry } from "../apps/web/src/store/outbox.ts";
import { openData, ownResults, shownResults, useProjectData } from "../apps/web/src/store/projectData.ts";
import {
  chooseCompared,
  closeTerminal,
  decideObjection,
  followTerminal,
  openPacket,
  openTerminal,
  readApprovals,
  readComparison,
  readEvidence,
  readFile,
  readResults,
  readWorkspace,
  reconcileOutbox,
  terminalTakesInput,
} from "../apps/web/src/store/projectQueries.ts";
import { useAppStore } from "../apps/web/src/store/useAppStore.ts";
import { ClientRpcError, type WsTransportClient } from "../apps/web/src/transport/client.ts";

// What the window has of a project, by project (R4, #64). The host is a fake that answers when the test says so.

type Client = Pick<WsTransportClient, "request">;
type Sent = {
  method: string;
  params: Record<string, unknown>;
  projectId?: string;
  ok: (result: unknown) => void;
  fail: (err: Error) => void;
};

const data = () => useProjectData.getState();
const app = () => useAppStore.getState();
const open = () => openData(data());
const results = () => shownResults(data());
const settled = () => new Promise(resolve => setImmediate(resolve));

function fakeHost() {
  const sent: Sent[] = [];
  const request = (method: string, params: Record<string, unknown> = {}, meta?: { projectId?: string }) => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    sent.push({ method, params, projectId: meta?.projectId, ok: resolve, fail: reject });
    return promise;
  };
  const take = (method: string, projectId: string) => {
    const at = sent.findIndex(r => r.method === method && r.projectId === projectId);
    assert.ok(at >= 0, `${method} was not sent for ${projectId}`);
    return sent.splice(at, 1)[0];
  };
  /** Answers the first request for this method that has no answer yet. */
  const answer = async (method: string, projectId: string, result: unknown) => {
    take(method, projectId).ok(result);
    await settled();
  };
  return { client: { request } as unknown as Client, sent, take, answer };
}

/** Project `id` with an attempt `R2`, as every project here has one. */
const summary = (id: string, sequence = 1) => ({
  projectId: id,
  sequence,
  attempts: [{ id: "R2", primaryValue: id === "A" ? 2.09 : 3.14 }],
});
const graph = (id: string) => ({
  projectId: id,
  nodes: [{ id: `attempt:R2`, kind: "attempt", data: { of: id } }],
  edges: [],
});
const file = (id: string, path = "R2.csv") => ({ path, content: `of ${id}` });
const text = (projectId: string, terminalId: string, seq: number, words: string) => ({
  terminalId,
  projectId,
  stream: "stdout" as const,
  data: words,
  seq,
  ptyGeneration: 1,
});

beforeEach(() => {
  useProjectData.setState(useProjectData.getInitialState(), true);
  useAppStore.setState({ byProject: {} });
});

/** Everything of the open project that the screen shows. */
const screen = () => JSON.stringify([results(), open()]);

/** Opens a terminal in the open project, with its shell already running. */
async function withTerminal(host: ReturnType<typeof fakeHost>, projectId: string, terminalId: string) {
  const opening = openTerminal(host.client, projectId);
  await host.answer("terminal.open", projectId, { terminalId, ptyGeneration: 1 });
  await host.answer("terminal.subscribe", projectId, { streamId: `stream ${terminalId}`, buffer: "", seq: 0 });
  await opening;
}

test("B1: with an attempt R2 in two projects, no late answer or event of one shows in the other", async () => {
  const host = fakeHost();
  const { client } = host;
  const registry = new ThreadSessionRegistry();
  const selection = new ScientificSelectionManager();
  const route = createEventRouter({
    activeProject: () => data().activeProjectId,
    projectOfStream: app().projectOfStream,
    registry,
    inbox: () => {},
    settings: () => {},
    projectChanged: (projectId, sequence) => {
      data().change(projectId, { sequence });
      void readResults(client, projectId, async () => {});
    },
    approvalsChanged: () => {},
    savedChat: () => new Promise(() => {}),
    settleTurns: () => {},
    chatsSaving: () => {},
    showText: () => {},
    showTurns: () => {},
    queue: data().showQueue,
    wire: data().addWireRecord,
    terminal: data().addTerminalText,
  });
  const send = (topic: string, payload: unknown, streamId = "journal") =>
    route({ kind: "evt", streamId, topic, payload });
  const openProject = (projectId: string) => {
    const before = data().activeProjectId;
    if (before) app().setProjectStreamIds(before, []);
    selection.invalidateProject(projectId);
    data().openProject(projectId);
    app().setProjectStreamIds(projectId, [`agent ${projectId}`]);
  };

  // Everything of A is asked for, and nothing is answered yet.
  openProject("A");
  await withTerminal(host, "A", "terminal A");
  send("journal.event", { type: "ReviewCommitted", projectId: "A", seq: 5 });
  void readWorkspace(client, "A");
  void readFile(client, "A", "R2.csv");
  void openTerminal(client, "A");
  const evidence = selection.beginRequest("A", "R2");

  openProject("B");
  await withTerminal(host, "B", "terminal B");
  const [loading, workspace, reading] = [
    readResults(client, "B", async () => {}),
    readWorkspace(client, "B"),
    readFile(client, "B", "R2.csv"),
  ];
  await host.answer("project.inspect", "B", summary("B"));
  await host.answer("graph.snapshot", "B", graph("B"));
  await host.answer("workspace.files.list", "B", { files: [file("B")] });
  await host.answer("workspace.git.status", "B", { branch: "of B" });
  await host.answer("workspace.diff.turn", "B", { diff: "of B" });
  await host.answer("workspace.files.read", "B", file("B"));
  await Promise.all([loading, workspace, reading]);
  data().addTerminalText(text("B", "terminal B", 1, "B>"));
  data().change("B", { outbox: [], reviewConflict: null });
  const shown = screen();
  assert.equal(results().summary?.attempts[0].primaryValue, 3.14);
  assert.equal(open().sequence, 1);

  // Now all that is late.
  await host.answer("project.inspect", "A", summary("A", 5));
  await host.answer("graph.snapshot", "A", graph("A"));
  await host.answer("workspace.files.list", "A", { files: [file("A")] });
  await host.answer("workspace.git.status", "A", { branch: "of A" });
  await host.answer("workspace.diff.turn", "A", { diff: "of A" });
  await host.answer("workspace.files.read", "A", file("A"));
  await host.answer("terminal.unsubscribe", "A", {});
  await host.answer("terminal.open", "A", { terminalId: "late terminal", ptyGeneration: 1 });
  data().change("A", { outbox: [{ candidate: "R2" } as never], reviewConflict: { candidate: "R2" } as never });
  send("terminal.data", text("A", "terminal A", 1, "A>"));
  send("terminal.data", text("A", "late terminal", 1, "A>"));
  send("harness.wire", { seq: 1, sessionId: "s", packet: "of A" }, "agent A");
  send(
    "harness.event",
    { type: "turn.started", sessionId: "s", turnId: "t", threadId: "chat", startedAt: 1 },
    "agent A",
  );
  send("journal.event", { type: "ReviewCommitted", projectId: "A", seq: 6 });
  assert.equal(screen(), shown);
  assert.equal(selection.isCurrentRequest(evidence, "A", "R2"), false);
  assert.deepEqual(registry.snapshotActiveTurns(), {}, "a turn of A is not taken for one of B");
  assert.deepEqual(host.sent, [], "and nothing more is asked for A");

  // What came late is there when A is open again, as far as it is kept.
  openProject("A");
  assert.deepEqual(open().selectedFile, file("A"));
  assert.equal(open().sequence, 5);
});

test("the events of an agent go to the project of their stream", () => {
  data().openProject("A");
  app().setProjectStreamIds("A", ["one", "two"]);
  assert.equal(app().projectOfStream("two"), "A");
  assert.equal(app().projectOfStream("three"), undefined);
  for (let seq = 1; seq <= 160; seq++) data().addWireRecord("A", { seq } as never);
  assert.deepEqual([open().wire.length, open().wire[0].seq, open().wire.at(-1)?.seq], [151, 10, 160]);
});

test("after a switch the earlier results stay until the first answer, and are never those that came late", async () => {
  data().openProject("A");
  data().change("A", { summary: summary("A") as never, graph: graph("A") as never, syncedAt: "then" });
  data().openProject("B");
  assert.equal(results().summary?.projectId, "A");
  data().change("A", { summary: summary("A", 9) as never });
  assert.equal(results().summary?.sequence, 1);
  data().change("B", { summary: summary("B") as never });
  assert.equal(results().summary?.projectId, "B");
  assert.deepEqual([results().graph, results().syncedAt], [graph("A"), "then"], "each until its own answer");
  // Opened again, for example after a lost connection: the same.
  data().openProject("B");
  assert.equal(results().summary?.projectId, "B");
  data().leaveProject();
  assert.deepEqual(results(), { summary: null, graph: null, syncedAt: "then" });
});

test("nothing on the screen may go into a command until both the summary and the graph are of the open project", () => {
  const own = () => ownResults(data());
  assert.equal(own(), null);
  data().openProject("A");
  assert.equal(own(), "A", "there is nothing of another project");
  data().change("A", { summary: summary("A") as never, graph: graph("A") as never });
  assert.equal(own(), "A");
  data().openProject("A");
  assert.equal(own(), "A", "after a lost connection the results on the screen are still its own");
  data().openProject("B");
  assert.equal(own(), null);
  data().change("B", { summary: summary("B") as never });
  assert.equal(own(), null, "the objections are in the graph");
  data().openProject("B");
  assert.equal(own(), null, "opened again, and the graph is still that of A");
  data().change("B", { summary: summary("B") as never, graph: graph("B") as never });
  assert.equal(own(), "B");
  data().openProject("A");
  data().change("A", { graph: graph("A") as never });
  assert.equal(own(), null);
  data().leaveProject();
  assert.equal(own(), null);
});

/** Opens a project with the results R1 and R2, which can be compared. */
async function withResults(host: ReturnType<typeof fakeHost>, projectId: string, ids = ["R1", "R2"]) {
  const reading = readResults(host.client, projectId, async () => {});
  const attempts = ids.map(id => ({
    id,
    execution: "Complete",
    primaryValue: 1,
    checks: [{ name: "cas", passed: true }],
  }));
  await host.answer("project.inspect", projectId, { ...summary(projectId), attempts });
  await host.answer("graph.snapshot", projectId, graph(projectId));
  await reading;
}
const evidenceOf = (id: string, attemptId = "R2") => ({ of: id, manifest: { attempt: { attemptId }, artifacts: [] } });
/** Answers the three requests for a comparison. */
async function answerComparison(host: ReturnType<typeof fakeHost>, projectId: string, name = projectId) {
  await host.answer("graph.compare", projectId, { of: name });
  await host.answer("graph.evidence.get", projectId, evidenceOf(name));
  await host.answer("graph.evidence.get", projectId, evidenceOf(name));
}
const noPlot = () => Promise.reject(new Error("no plot"));
const comparison = () => (open().compared.comparison as unknown as { of: string } | null)?.of;

test("a command about a result of the project before is not sent", async () => {
  const { client, sent } = fakeHost();
  const selection = new ScientificSelectionManager();
  data().openProject("A");
  data().change("A", { summary: summary("A") as never, graph: graph("A") as never });
  data().openProject("B");
  assert.equal(results().summary?.projectId, "A", "the results of A are still shown");
  const decision = { reviewId: "r", objectionId: "o", status: "waived", reason: "why" } as const;
  assert.equal(chooseCompared({ leftId: "R1", rightId: "R2" }), false);
  const refused = [
    decideObjection(client, "A", decision),
    readEvidence(client, selection, "A", "R2"),
    openPacket(client, "A", "R2", "b"),
    readComparison(client, "B", noPlot),
  ];
  await settled();
  assert.deepEqual([...sent], []);
  assert.deepEqual(await Promise.all(refused), [false, false, undefined, undefined]);
  assert.deepEqual([open().compared.leftId, open().packet, data().of("A").packet], ["", null, null]);

  void decideObjection(client, "B", decision);
  assert.deepEqual(
    sent.map(r => [r.method, r.params, r.projectId]),
    [["review.objection.decide", decision, "B"]],
  );
});

test("the attempt, the comparison and the packet of one project are never shown in another", async () => {
  const host = fakeHost();
  const { client } = host;
  const selection = new ScientificSelectionManager();
  data().openProject("A");
  await withResults(host, "A");
  assert.deepEqual([open().compared.leftId, open().compared.rightId], ["R1", "R2"]);
  const shown = [readComparison(client, "A", noPlot), readEvidence(client, selection, "A", "R1")];
  await answerComparison(host, "A");
  await host.answer("graph.evidence.get", "A", evidenceOf("A", "R1"));
  assert.equal((await Promise.all(shown))[1], true);
  data().change("A", { selectedAttemptId: "R1" });
  assert.equal(comparison(), "A");
  const late = [
    readComparison(client, "A", noPlot),
    readEvidence(client, selection, "A", "R2"),
    openPacket(client, "A", "R2", "b"),
  ];

  selection.invalidateProject("B");
  data().openProject("B");
  const { selectedAttemptId, evidence, compared, packet } = open();
  assert.deepEqual([selectedAttemptId, evidence, compared.comparison, compared.left, packet], Array(5).fill(null));
  // B has one result, so nothing is compared.
  await withResults(host, "B", ["R2"]);
  await answerComparison(host, "A");
  await host.answer("graph.evidence.get", "A", evidenceOf("A"));
  await host.answer("review.packet.preview", "A", { digest: "of A" });
  assert.equal((await Promise.all(late))[1], false);
  assert.deepEqual([open().evidence, open().packet, open().compared], [null, null, compared]);

  // And A does not begin with the dialog or the attempt of the last time.
  selection.invalidateProject("A");
  data().openProject("A");
  assert.deepEqual([open().evidence, open().packet, comparison()], [null, null, undefined]);
});

test("the comparison is that of the pair that is chosen now, and the later one of two for the same pair", async () => {
  const host = fakeHost();
  const { client } = host;
  data().openProject("A");
  await withResults(host, "A", ["R1", "R2", "R3"]);
  void readComparison(client, "A", noPlot);
  assert.equal(chooseCompared({ rightId: "R3" }), true);
  assert.deepEqual([open().compared.leftId, open().compared.rightId], ["R1", "R3"]);
  await answerComparison(host, "A", "R1 and R2");
  assert.equal(comparison(), undefined);

  void readComparison(client, "A", noPlot);
  void readComparison(client, "A", noPlot);
  const first = [host.take("graph.compare", "A"), ...[1, 2].map(() => host.take("graph.evidence.get", "A"))];
  await answerComparison(host, "A", "second");
  assert.equal(comparison(), "second");
  first.forEach(r => r.ok(evidenceOf("first")));
  await settled();
  assert.equal(comparison(), "second");

  // The chosen pair stays when the results are read again, and goes when it cannot be compared any more.
  await withResults(host, "A", ["R1", "R2", "R3"]);
  assert.deepEqual([open().compared.rightId, comparison()], ["R3", "second"]);
  await withResults(host, "A", ["R1"]);
  assert.deepEqual([comparison(), open().compared.left, open().compared.right], [undefined, null, null]);

  // The same attempt twice is nothing to compare.
  chooseCompared({ leftId: "R1", rightId: "R1" });
  void readComparison(client, "A", noPlot);
  assert.deepEqual(host.sent, []);
});

test("an attempt that is chosen later is the one that is shown, and only its failure is told", async () => {
  const host = fakeHost();
  const selection = new ScientificSelectionManager();
  data().openProject("A");
  const [first, second] = ["R1", "R2"].map(id => readEvidence(host.client, selection, "A", id));
  const earlier = host.take("graph.evidence.get", "A");
  await host.answer("graph.evidence.get", "A", evidenceOf("A"));
  earlier.fail(new Error("late"));
  assert.deepEqual(await Promise.all([first, second]), [false, true]);
  assert.equal(open().evidence?.manifest.attempt.attemptId, "R2");
  const third = readEvidence(host.client, selection, "A", "R3");
  host.take("graph.evidence.get", "A").fail(new Error("corrupt"));
  await assert.rejects(third, /corrupt/);
});

test("the dialog for a review shows the packet that it was opened for last, until it is closed", async () => {
  const host = fakeHost();
  const { client } = host;
  const preview = () => (open().packet?.preview as { digest: string } | null | undefined)?.digest;
  data().openProject("A");
  void openPacket(client, "A", "R1", "b");
  const first = host.take("review.packet.preview", "A");
  assert.deepEqual(first.params, { attempt: "R1", bindingId: "b" });
  assert.equal(open().packet?.preview, null, "open, and still loading");
  const second = openPacket(client, "A", "R2", "b");
  first.ok({ digest: "R1" });
  await settled();
  assert.equal(open().packet?.preview, null);
  await host.answer("review.packet.preview", "A", { digest: "R2" });
  await second;
  assert.equal(preview(), "R2");
  data().openProject("A");
  assert.equal(preview(), "R2", "it stays after a lost connection");

  void openPacket(client, "A", "R1", "b");
  data().change("A", { packet: null });
  await host.answer("review.packet.preview", "A", { digest: "R1" });
  assert.equal(open().packet, null, "closed while it was loading");

  const refused = openPacket(client, "A", "R1", "b");
  const { fail } = host.take("review.packet.preview", "A");
  const last = openPacket(client, "A", "R2", "b");
  fail(new Error("refused"));
  await assert.rejects(refused, /refused/);
  assert.ok(open().packet, "the failure of an earlier one does not close it");
  host.take("review.packet.preview", "A").fail(new Error("refused"));
  await assert.rejects(last, /refused/);
  assert.equal(open().packet, null);
});

test("the approvals are those of the chat that is open, and stay for the project", async () => {
  const host = fakeHost();
  const { client } = host;
  const chat = (threadId: string) => app().setActiveThreadId("A", threadId);
  const shown = () => open().approvals && [open().approvals?.threadId, ...open().approvals!.items];
  data().openProject("A");
  await readApprovals(client, "A");
  assert.deepEqual(host.sent, [], "without a chat there is nothing to ask for");
  chat("one");
  void readApprovals(client, "A");
  chat("two");
  await host.answer("harness.approval.list", "A", { approvals: ["of one"] });
  assert.equal(shown(), null);
  void readApprovals(client, "A");
  void readApprovals(client, "A");
  const earlier = host.take("harness.approval.list", "A");
  await host.answer("harness.approval.list", "A", { approvals: ["asked", "decided"] });
  earlier.ok({ approvals: ["asked"] });
  await settled();
  assert.deepEqual(shown(), ["two", "asked", "decided"]);

  const failing = readApprovals(client, "A");
  host.take("harness.approval.list", "A").fail(new Error("no connection"));
  await failing;
  assert.deepEqual(shown(), ["two", "asked", "decided"]);
  void readApprovals(client, "A");
  data().openProject("B");
  await host.answer("harness.approval.list", "A", { approvals: ["late"] });
  assert.equal(shown(), null);
  data().openProject("A");
  assert.deepEqual(shown(), ["two", "late"]);
});

test("cards of a project without a chat are gone when it is opened again", () => {
  data().openProject("A");
  data().change("A", ({ unsavedCards }) => ({ unsavedCards: [...unsavedCards, { id: "units" } as never] }));
  assert.equal(open().unsavedCards.length, 1);
  data().openProject("B");
  assert.deepEqual(open().unsavedCards, []);
  data().openProject("A");
  assert.deepEqual(open().unsavedCards, []);
});

test("a project keeps its files and its place in the journal while another is open, but no terminal and no wire", () => {
  data().openProject("A");
  data().change("A", {
    files: [file("A") as never],
    sequence: 7,
    reviewConflict: { candidate: "R2" } as never,
    terminal: { ...open().terminal, terminalId: "t" },
  });
  data().addWireRecord("A", { seq: 1 } as never);
  const kept = () => {
    const { files, sequence, reviewConflict, wire, terminal } = open();
    return [files, sequence, reviewConflict, wire, terminal.terminalId];
  };
  const { A } = data().byProject;
  data().openProject("B");
  assert.deepEqual([open().files, open().sequence], [[], 0]);
  data().openProject("A");
  assert.deepEqual(kept(), [[file("A")], 7, null, [], null]);
  // After a lost connection the same project is opened again.
  data().change("A", A);
  assert.equal(open().terminal.terminalId, "t");
  data().openProject("A");
  assert.deepEqual(kept(), [[file("A")], 7, null, [], "t"]);

  // Closed by the host while it is on the screen, and while it is not.
  data().forgetProject("A");
  assert.deepEqual([open().files.length, open().sequence], [1, 0]);
  data().forgetProject("B");
  data().change("B", { sequence: 3 });
  assert.equal(data().of("B").sequence, 0, "a closed project takes nothing");
});

test("of two answers for the same list or file, the one that was asked for last counts", async () => {
  const { client, sent } = fakeHost();
  data().openProject("A");
  const first = readFile(client, "A", "R1.csv");
  const second = readFile(client, "A", "R2.csv");
  sent[1].ok(file("A", "R2.csv"));
  await second;
  sent[0].ok(file("A", "R1.csv"));
  await first;
  assert.equal(open().selectedFile?.path, "R2.csv");
});

test("terminal: text is shown once, and a new shell starts again from the first", async () => {
  const host = fakeHost();
  data().openProject("A");
  const opening = openTerminal(host.client, "A");
  await host.answer("terminal.open", "A", { terminalId: "t", ptyGeneration: 1 });
  await host.answer("terminal.subscribe", "A", { streamId: "s", buffer: "\x1b[1mPS\x1b[0m>", seq: 3 });
  await opening;
  const { terminal } = open();
  assert.deepEqual([terminal.output, terminal.streamId, terminal.chunks[0].isReplay], ["PS>", "s", true]);
  for (const seq of [3, 4, 4]) data().addTerminalText(text("A", "t", seq, `${seq}`));
  assert.equal(open().terminal.output, "PS>4", "what is in the first answer does not come twice");
  data().addTerminalText({ ...text("A", "t", 1, " again"), ptyGeneration: 2 });
  data().addTerminalText(text("A", "another", 9, "no"));
  assert.equal(open().terminal.output, "PS>4 again");
  assert.deepEqual(open().terminal.last, { generation: 2, seq: 1 });
});

test("terminal: nothing goes to one that is being closed, and its last text stays", async () => {
  const host = fakeHost();
  data().openProject("A");
  await withTerminal(host, "A", "t");
  assert.equal(terminalTakesInput("A", "t"), true);
  assert.equal(terminalTakesInput("A", null), false);
  assert.equal(terminalTakesInput("B", "t"), false);
  data().addTerminalText(text("A", "t", 1, "done"));
  const closing = closeTerminal(host.client, "A", "t");
  assert.equal(terminalTakesInput("A", "t"), false);
  assert.equal(open().terminal.terminalId, "t", "it is shown until the host has ended the shell");
  await closeTerminal(host.client, "A", "t");
  await host.answer("terminal.unsubscribe", "A", {});
  await host.answer("terminal.close", "A", { closed: true });
  await closing;
  assert.deepEqual(host.sent, [], "it is closed once");
  const { terminalId, chunks, output } = open().terminal;
  assert.deepEqual([terminalId, chunks, output], [null, [], "done"]);
});

test("terminal: the end of one does not take away another that was opened meanwhile", async () => {
  const host = fakeHost();
  data().openProject("A");
  await withTerminal(host, "A", "t");
  const closing = closeTerminal(host.client, "A", "t");
  await host.answer("terminal.unsubscribe", "A", {});
  data().openProject("B");
  data().openProject("A");
  await withTerminal(host, "A", "u");
  await host.answer("terminal.close", "A", { closed: true });
  await closing;
  assert.equal(terminalTakesInput("A", "u"), true);
});

test("terminal: one that gives no text or cannot be closed is an error, and can be closed again", async () => {
  const host = fakeHost();
  data().openProject("A");
  const opening = openTerminal(host.client, "A");
  await host.answer("terminal.open", "A", { terminalId: "t", ptyGeneration: 1 });
  host.take("terminal.subscribe", "A").fail(new Error("refused"));
  await assert.rejects(opening, /refused/);

  const closing = closeTerminal(host.client, "A", "t");
  assert.equal(terminalTakesInput("A", "t"), false);
  host.take("terminal.close", "A").fail(new Error("the project is busy"));
  await assert.rejects(closing, /busy/);
  assert.equal(terminalTakesInput("A", "t"), true);
  const again = closeTerminal(host.client, "A", "t");
  await host.answer("terminal.close", "A", { closed: true });
  await again;
  assert.equal(open().terminal.terminalId, null);

  const late = openTerminal(host.client, "A");
  await host.answer("terminal.open", "A", { terminalId: "u", ptyGeneration: 1 });
  data().openProject("B");
  host.take("terminal.subscribe", "A").fail(new Error("refused"));
  await late;
});

test("terminal: a stream that is answered after its terminal has gone is ended", async () => {
  const host = fakeHost();
  data().openProject("A");
  const opening = openTerminal(host.client, "A");
  await host.answer("terminal.open", "A", { terminalId: "t", ptyGeneration: 1 });
  data().openProject("B");
  await host.answer("terminal.subscribe", "A", { streamId: "s", buffer: "A>", seq: 1 });
  assert.deepEqual(
    host.sent.map(r => [r.method, r.params.streamId, r.projectId]),
    [["terminal.unsubscribe", "s", "A"]],
  );
  await host.answer("terminal.unsubscribe", "A", {});
  await opening;
  assert.deepEqual([open().terminal.output, data().of("A").terminal.output], ["", ""]);
});

test("terminal: after a lost connection it goes on, with all that the shell wrote meanwhile", async () => {
  const host = fakeHost();
  data().openProject("A");
  await withTerminal(host, "A", "t");
  data().addTerminalText(text("A", "t", 1, "one "));
  const [before] = open().terminal.chunks;
  data().openProject("A");
  assert.deepEqual([open().terminal.terminalId, open().terminal.streamId, open().terminal.output], ["t", null, "one "]);
  const twice = [followTerminal(host.client, "A"), followTerminal(host.client, "A")];
  await host.answer("terminal.subscribe", "A", { streamId: "new", buffer: "one two ", seq: 2, ptyGeneration: 1 });
  await host.answer("terminal.subscribe", "A", { streamId: "second", buffer: "one two ", seq: 2, ptyGeneration: 1 });
  assert.equal(host.take("terminal.unsubscribe", "A").params.streamId, "second", "one stream is enough");
  data().addTerminalText(text("A", "t", 2, "two "));
  data().addTerminalText(text("A", "t", 3, "three"));
  const { terminal } = open();
  assert.deepEqual([terminal.streamId, terminal.output], ["new", "one two three"]);
  const { anew, chunks } = unwrittenChunks(terminal.chunks, before);
  assert.deepEqual([anew, chunks.map(c => c.data).join("")], [true, "one two three"], "the pane shows nothing twice");
  void twice;
});

test("terminal: one that the host does not have any more goes, and its last text stays", async () => {
  const host = fakeHost();
  const failure = (code: "TRANSPORT_ERROR" | "INVALID_REQUEST") => new ClientRpcError({ code, message: code } as never);
  data().openProject("A");
  await followTerminal(host.client, "A");
  assert.deepEqual(host.sent, [], "there is none to follow");
  await withTerminal(host, "A", "t");
  data().addTerminalText(text("A", "t", 1, "done"));
  data().openProject("A");
  const lost = followTerminal(host.client, "A");
  host.take("terminal.subscribe", "A").fail(failure("TRANSPORT_ERROR"));
  await lost;
  assert.equal(open().terminal.terminalId, "t", "the next connection does it again");
  const unknown = followTerminal(host.client, "A");
  host.take("terminal.subscribe", "A").fail(failure("INVALID_REQUEST"));
  await assert.rejects(unknown, /INVALID_REQUEST/);
  assert.deepEqual([open().terminal.terminalId, open().terminal.output], [null, "done"]);
});

test("terminal: its pane gets each text once, also after more than the window keeps, and a new shell starts empty", () => {
  data().openProject("A");
  data().change("A", ({ terminal }) => ({
    terminal: { ...terminal, terminalId: "t", last: { generation: 1, seq: 0 } },
  }));
  type Chunks = ReturnType<typeof open>["terminal"]["chunks"];
  let written = "";
  let last: Chunks[number] | null = null;
  const show = () => {
    const { anew, chunks } = unwrittenChunks<Chunks[number]>(open().terminal.chunks, last);
    written = (anew ? "" : written) + chunks.map(c => c.data).join("");
    last = open().terminal.chunks.at(-1) ?? null;
  };
  let all = "";
  for (let seq = 1; seq <= 900; seq++) {
    data().addTerminalText(text("A", "t", seq, `${seq} `));
    all += `${seq} `;
    show();
    show();
  }
  assert.equal(written, all);
  data().addTerminalText({ ...text("A", "t", 1, "new shell"), ptyGeneration: 2 });
  show();
  assert.equal(written, "new shell");
});

test("outbox: a decision with a receipt is done, the others stay, each in its project", async () => {
  // Without IndexedDB the outbox is in memory here.
  const entry = (projectId: string, requestId: string) =>
    ({ projectId, requestId, savedAt: "2026-01-01T00:00:00Z" }) as unknown as Parameters<typeof saveOutboxEntry>[0];
  for (const [projectId, id] of [
    ["A", "done"],
    ["A", "unknown"],
    ["A", "failed"],
    ["B", "done"],
  ])
    await saveOutboxEntry(entry(projectId, id));
  const host = fakeHost();
  data().openProject("A");
  const receipts: unknown[] = [];
  const reading = reconcileOutbox(host.client, "A", receipt => receipts.push(receipt));
  await settled();
  data().openProject("B");
  await host.answer("journal.receipt", "A", { status: "accepted" });
  await host.answer("journal.receipt", "A", null);
  host.take("journal.receipt", "A").fail(new Error("offline"));
  await settled();
  assert.deepEqual(host.sent, [], "nothing is asked for the other project");
  await reading;
  assert.deepEqual(receipts, [{ status: "accepted" }]);
  const ids = (entries: { requestId: string }[]) => entries.map(e => e.requestId);
  assert.deepEqual(ids(data().of("A").outbox), ["unknown", "failed"]);
  assert.deepEqual(ids(open().outbox), [], "the project that is open now has its own");
  assert.deepEqual(ids(await listOutboxEntries()), ["unknown", "failed", "done"]);
  for (const e of await listOutboxEntries()) await clearOutboxEntry(e.projectId, e.requestId);
});
