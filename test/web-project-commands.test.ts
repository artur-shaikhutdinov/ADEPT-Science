import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createDispatcher } from "../apps/web/src/lib/dispatcher.ts";
import { listOutboxEntries } from "../apps/web/src/store/outbox.ts";
import { createChat, sendDecision } from "../apps/web/src/store/projectCommands.ts";
import { openProjectId, useProjectData } from "../apps/web/src/store/projectData.ts";
import { resizeTerminal, sendToTerminal } from "../apps/web/src/store/projectQueries.ts";
import { useAppStore } from "../apps/web/src/store/useAppStore.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";

// Commands about one project (R4, #64), with a second one that the user goes to meanwhile. The host is a fake that
// answers when the test says so.

type Sent = {
  method: string;
  params: Record<string, any>;
  meta: { projectId: string; requestId?: string };
  ok: (result: unknown) => void;
  fail: (err: Error) => void;
};

const data = () => useProjectData.getState();
const app = () => useAppStore.getState();
const settled = () => new Promise(resolve => setImmediate(resolve));

function fakeHost() {
  const sent: Sent[] = [];
  const errors: [string, string | undefined][] = [];
  const request = (method: string, params: Record<string, any>, meta: Sent["meta"]) => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    sent.push({ method, params, meta, ok: resolve, fail: reject });
    return promise;
  };
  const client = { request } as never;
  const { dispatch } = createDispatcher({
    client: () => client,
    openProject: openProjectId,
    showError: (text, projectId) => void errors.push([text, projectId]),
  });
  /** The next request, which has to be this one. */
  const next = async (method: string) => {
    await settled();
    const request = sent.shift();
    assert.equal(request?.method, method);
    return request!;
  };
  return { client, dispatch, sent, errors, next };
}

const chat = (threadId: string, items: object[] = []) =>
  ({ threadId, title: threadId, triage: "active", items }) as never;

beforeEach(() => {
  useProjectData.setState(useProjectData.getInitialState(), true);
  useAppStore.setState({ byProject: {} });
  for (const projectId of ["B", "A"]) {
    data().openProject(projectId);
    app().setProjectThreads(projectId, [chat(`chat of ${projectId}`), chat("other")], `chat of ${projectId}`);
  }
});

test("a new chat goes to the project where it was asked for", async () => {
  const { dispatch, next } = fakeHost();
  const done = dispatch(command => createChat(command, "New"));
  data().openProject("B");
  const { params, meta, ok } = await next("thread.create");
  assert.deepEqual([params, meta], [{ title: "New" }, { projectId: "A" }]);
  ok(chat("new"));
  assert.equal(await done, "new");
  const { threads, activeThreadId } = app().getSlice("A");
  assert.deepEqual([threads.map(th => th.threadId), activeThreadId], [["new", "chat of A", "other"], "new"]);
  assert.equal(app().getSlice("B").activeThreadId, "chat of B");
});

test("what is typed goes only to the terminal of the open project, and not while that one is closing", async () => {
  const { client, sent } = fakeHost();
  const terminal = data().of("A").terminal;
  data().change("A", { terminal: { ...terminal, terminalId: "a" } });
  for (const [projectId, terminalId] of [
    ["A", "b"],
    ["A", null],
    ["B", "a"],
  ] as const) {
    await sendToTerminal(client, projectId, terminalId, "x");
    await resizeTerminal(client, projectId, terminalId, { cols: 1, rows: 1 });
  }
  assert.deepEqual(sent, []);
  void sendToTerminal(client, "A", "a", "x");
  void resizeTerminal(client, "A", "a", { cols: 80, rows: 24 });
  assert.deepEqual(
    sent.map(r => [r.method, r.params, r.meta]),
    [
      ["terminal.input", { terminalId: "a", data: "x" }, { projectId: "A" }],
      ["terminal.resize", { terminalId: "a", cols: 80, rows: 24 }, { projectId: "A" }],
    ],
  );
  data().change("A", { terminal: { ...terminal, terminalId: "a", closing: true } });
  await sendToTerminal(client, "A", "a", "x");
  assert.equal(sent.length, 2);
});

const refusal = (code: string, details?: unknown) =>
  new ClientRpcError({ version: 1, code, message: `${code}!`, details } as never);

/** A decision about R2 of project A, while B is open. */
function decisionOf(host: ReturnType<typeof fakeHost>, more: object = {}) {
  data().openProject("B");
  const entry = {
    projectId: "A",
    bindingId: "b",
    candidate: "R2",
    decision: "Accepted",
    requestId: crypto.randomUUID(),
    expectedAccepted: null,
    expectedTarget: "t",
    createdAt: "then",
    ...more,
  } as const;
  const news: unknown[][] = [];
  const tell =
    (what: string) =>
    (...about: unknown[]): any =>
      void news.push([what, ...about]);
  const send = (isRetry: boolean, committed = tell("committed")) =>
    host.dispatch(
      command =>
        sendDecision(command, entry as never, isRetry, {
          committed,
          refused: tell("refused"),
          needsReason: tell("needsReason"),
          unknown: tell("unknown"),
        }),
      { project: "A" },
    );
  const saved = async () => (await listOutboxEntries("A")).filter(e => e.requestId === entry.requestId).length;
  return { entry, news, send, saved, shown: () => data().of("A").outbox.length };
}

test("a decision is in the outbox before it is sent, and until its receipt is here", async () => {
  const host = fakeHost();
  const { entry, news, send, saved, shown } = decisionOf(host);
  const done = send(false);
  assert.deepEqual(host.sent, [], "it is being saved");
  const { params, meta, ok } = await host.next("review.submit");
  assert.deepEqual([await saved(), shown()], [1, 1]);
  const { projectId, createdAt: _, ...fields } = entry;
  assert.deepEqual([params, meta], [fields, { projectId, requestId: entry.requestId }]);
  ok({ seq: 7 });
  await done;
  assert.deepEqual([await saved(), shown(), news], [0, 0, [["committed", { seq: 7 }]]]);
  assert.deepEqual(data().of("B").outbox, []);
});

test("without an answer a decision stays in the outbox, and a retry has the same request ID", async () => {
  const host = fakeHost();
  const { entry, news, send, saved } = decisionOf(host, { decision: "Rejected", reason: "why" });
  const first = send(false);
  (await host.next("review.submit")).fail(refusal("TRANSPORT_ERROR"));
  await first;
  assert.deepEqual([await saved(), news.splice(0)], [1, [["unknown", "TRANSPORT_ERROR!"]]]);
  const again = send(true);
  assert.equal(host.sent.length, 1, "it is saved already");
  const { params, meta, ok } = await host.next("review.submit");
  assert.deepEqual([params.requestId, meta.requestId, params.reason], [entry.requestId, entry.requestId, "why"]);
  ok({ seq: 7 });
  await again;
  assert.deepEqual([await saved(), news], [0, [["committed", { seq: 7 }]]]);
});

test("a decision that the host refuses for good leaves the outbox, and a conflict shows in its project", async () => {
  const host = fakeHost();
  const { news, send, saved } = decisionOf(host);
  const done = send(false);
  const review = { decision: "Rejected" };
  (await host.next("review.submit")).fail(refusal("REVIEW_CONFLICT", { review }));
  await done;
  assert.deepEqual([await saved(), news.splice(0)], [0, [["refused", "REVIEW_CONFLICT", "REVIEW_CONFLICT!", review]]]);
  assert.deepEqual(data().of("A").reviewConflict, {
    candidate: "R2",
    attemptedDecision: "Accepted",
    winningReceipt: review,
    message: "REVIEW_CONFLICT!",
  });
  assert.equal(data().of("B").reviewConflict, null);

  const other = send(false);
  (await host.next("review.submit")).fail(refusal("CANDIDATE_INELIGIBLE"));
  await other;
  assert.deepEqual([await saved(), news.length], [0, 1]);
});

test("for an old rejection without a reason the host is asked for its receipt", async () => {
  const host = fakeHost();
  const { entry, news, send, saved } = decisionOf(host, { decision: "Rejected" });
  for (const receipt of [{ seq: 3 }, null]) {
    const done = send(true);
    (await host.next("review.submit")).fail(refusal("INVALID_REQUEST"));
    const { params, meta, ok } = await host.next("journal.receipt");
    assert.deepEqual([params, meta], [{ requestId: entry.requestId }, { projectId: "A" }]);
    ok(receipt);
    await done;
  }
  assert.deepEqual([await saved(), news], [0, [["committed", { seq: 3 }], ["needsReason"]]]);
});

test("if the results cannot be read after a decision, that does not send it again", async () => {
  const host = fakeHost();
  const { news, send, saved } = decisionOf(host);
  const done = send(false, () => Promise.reject(refusal("TRANSPORT_ERROR")));
  (await host.next("review.submit")).ok({ seq: 7 });
  await done;
  assert.deepEqual([await saved(), news, host.sent], [0, [["unknown", "TRANSPORT_ERROR!"]], []]);
});
