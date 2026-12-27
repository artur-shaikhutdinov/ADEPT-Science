import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createEventRouter } from "../apps/web/src/lib/eventRouter.ts";
import { ScientificSelectionManager } from "../apps/web/src/lib/scientificSelection.ts";
import { ThreadSessionRegistry } from "../apps/web/src/lib/sessionRegistry.ts";
import { openData, ownResults, shownResults, useProjectData } from "../apps/web/src/store/projectData.ts";
import {
  closeTerminal,
  openTerminal,
  readFile,
  readResults,
  readWorkspace,
  terminalTakesInput,
} from "../apps/web/src/store/projectQueries.ts";
import { useAppStore } from "../apps/web/src/store/useAppStore.ts";
import type { WsTransportClient } from "../apps/web/src/transport/client.ts";

// What the window has of a project, by project (R4, #64). The host is a fake that answers when the test says so.

type Client = Pick<WsTransportClient, "request">;
type Sent = { method: string; params: Record<string, unknown>; projectId?: string; ok: (result: unknown) => void };

const data = () => useProjectData.getState();
const app = () => useAppStore.getState();
const open = () => openData(data());
const results = () => shownResults(data());
const settled = () => new Promise(resolve => setImmediate(resolve));

function fakeHost() {
  const sent: Sent[] = [];
  const request = (method: string, params: Record<string, unknown> = {}, meta?: { projectId?: string }) => {
    const { promise, resolve } = Promise.withResolvers<unknown>();
    sent.push({ method, params, projectId: meta?.projectId, ok: resolve });
    return promise;
  };
  /** Answers the first request for this method that has no answer yet. */
  const answer = async (method: string, projectId: string, result: unknown) => {
    const at = sent.findIndex(r => r.method === method && r.projectId === projectId);
    assert.ok(at >= 0, `${method} was not sent for ${projectId}`);
    sent.splice(at, 1)[0].ok(result);
    await settled();
  };
  return { client: { request } as unknown as Client, sent, answer };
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
    savedChat: () => new Promise(() => {}),
    settleTurns: () => {},
    showText: () => {},
    showTurns: () => {},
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
  assert.deepEqual(kept(), [[file("A")], 7, null, [], null]);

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
