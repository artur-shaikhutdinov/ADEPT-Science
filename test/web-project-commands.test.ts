import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { createDispatcher } from "../apps/web/src/lib/dispatcher.ts";
import { createChat } from "../apps/web/src/store/projectCommands.ts";
import { openProjectId, useProjectData } from "../apps/web/src/store/projectData.ts";
import { resizeTerminal, sendToTerminal } from "../apps/web/src/store/projectQueries.ts";
import { useAppStore } from "../apps/web/src/store/useAppStore.ts";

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
