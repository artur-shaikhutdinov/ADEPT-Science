import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { listOutboxEntries } from "../apps/web/src/store/outbox.ts";
import { createChat, sendDecision, setProjectTrust } from "../apps/web/src/store/projectCommands.ts";
import { resizeTerminal, sendToTerminal } from "../apps/web/src/store/projectQueries.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";
import { app, chat, data, fakeHost, openTwoProjects } from "./web-command-fixture.ts";

// Commands about one project (R4, #64), with a second one that the user goes to meanwhile.

beforeEach(openTwoProjects);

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
  assert.deepEqual([...sent], []);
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
          unknown: err => void news.push(["unknown", (err as Error).message]),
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

test("a withdrawal is sent as one, and a retry is the same request (#110)", async () => {
  const host = fakeHost();
  const withdrawal = { decision: "Withdrawn", reason: "why", withdrawnEventId: "event" };
  const { entry, news, send, saved } = decisionOf(host, withdrawal);
  const { projectId: _, createdAt: _at, decision: _d, ...fields } = entry;
  const first = send(false);
  const lost = await host.next("review.withdraw");
  assert.equal(await saved(), 1, "it is in the outbox before it is sent");
  assert.deepEqual([lost.params, lost.meta], [fields, { projectId: "A", requestId: entry.requestId }]);
  lost.fail(refusal("TRANSPORT_ERROR"));
  await first;
  assert.deepEqual([await saved(), news.splice(0)], [1, [["unknown", "TRANSPORT_ERROR!"]]]);

  const again = send(true);
  const second = await host.next("review.withdraw");
  assert.deepEqual([second.params, second.meta], [lost.params, lost.meta]);
  second.fail(refusal("REVIEW_CONFLICT", { review: "pending" }));
  await again;
  assert.equal(await saved(), 0);
  assert.deepEqual(news, [["refused", "REVIEW_CONFLICT", "REVIEW_CONFLICT!", "pending"]]);
  assert.deepEqual(data().of("A").reviewConflict, {
    candidate: "R2",
    attemptedDecision: "Withdrawn",
    winningReceipt: null,
    message: "REVIEW_CONFLICT!",
  });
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

test("setProjectTrust sends host.projects.trust.set to the originating project and refreshes project list & workspace", async () => {
  const host = fakeHost();
  let refreshedProjects = 0;
  const done = host.dispatch(command =>
    setProjectTrust(command, true, async () => {
      refreshedProjects++;
    }),
  );
  // Switch to B while the trust change for A is in flight.
  data().openProject("B");
  const trustReq = await host.next("host.projects.trust.set");
  assert.deepEqual([trustReq.params, trustReq.meta], [{ trusted: true }, { projectId: "A" }]);
  trustReq.ok({ projectId: "A", root: "/a", trusted: true });

  const filesReq = await host.next("workspace.files.list");
  const gitReq = await host.next("workspace.git.status");
  const diffReq = await host.next("workspace.diff.turn");
  assert.deepEqual(filesReq.meta, { projectId: "A" });
  assert.deepEqual(gitReq.meta, { projectId: "A" });
  assert.deepEqual(diffReq.meta, { projectId: "A" });
  filesReq.ok({ files: [] });
  gitReq.ok({ isGitRepo: true, branch: "main", entries: [], gitSandboxed: false });
  diffReq.ok({ isGitRepo: true, diff: "", untracked: [], gitSandboxed: false });

  const res = await done;
  assert.deepEqual(res, { projectId: "A", root: "/a", trusted: true });
  assert.equal(refreshedProjects, 1);
  assert.equal(data().of("A").gitStatus?.branch, "main");
  assert.equal(data().of("B").gitStatus, null);
});
