import assert from "node:assert/strict";
import { createDispatcher } from "../apps/web/src/lib/dispatcher.ts";
import { ThreadSessionRegistry, type ActiveTurnRecord } from "../apps/web/src/lib/sessionRegistry.ts";
import { createChats } from "../apps/web/src/store/chats.ts";
import { openProjectId, useProjectData } from "../apps/web/src/store/projectData.ts";
import { useAppStore } from "../apps/web/src/store/useAppStore.ts";

// The window without React, with a fake host that answers when the test says so (R4, #64).

type Sent = {
  method: string;
  params: Record<string, any>;
  meta: { projectId: string; requestId?: string };
  ok: (result: unknown) => void;
  fail: (err: Error) => void;
};

export const data = () => useProjectData.getState();
export const app = () => useAppStore.getState();
export const settled = () => new Promise(resolve => setImmediate(resolve));

export function fakeHost() {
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
    t: text,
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

/** The chats of the window. A text is its key and its values, so the tests do not depend on the language. */
export const text = (key: string, vars?: object) => (vars ? `${key} ${JSON.stringify(vars)}` : key);
export function chatsOf({ dispatch }: Pick<ReturnType<typeof fakeHost>, "dispatch">) {
  const registry = new ThreadSessionRegistry();
  const agentName = (profileId: string) => `Agent ${profileId}`;
  /** The running turns, each time that the window was told to show them. */
  const shown: string[][] = [];
  const showTurns = () => void shown.push(Object.values(registry.snapshotActiveTurns()).map(turn => turn.turnId));
  const chats = createChats({ dispatch, t: text, registry, agentName, showTurns });
  return { registry, chats, shown, showTurns };
}
export const runningTurn = (projectId: string, threadId: string, more: Partial<ActiveTurnRecord> = {}) => ({
  projectId,
  threadId,
  cardId: "turn-t",
  sessionId: "s",
  startedAt: 1,
  profileId: "codex",
  turnId: "t",
  live: { textStart: 0, text: "" },
  awaited: true,
  ...more,
});
export const itemsOf = (projectId: string, threadId: string) =>
  app()
    .getSlice(projectId)
    .threads.find(th => th.threadId === threadId)?.items;

export const chat = (threadId: string, items: object[] = []) =>
  ({ threadId, title: threadId, triage: "active", items }) as never;

/** Two projects with two chats each. A is open. */
export function openTwoProjects() {
  useProjectData.setState(useProjectData.getInitialState(), true);
  useAppStore.setState({ byProject: {} });
  for (const projectId of ["B", "A"]) {
    data().openProject(projectId);
    app().setProjectThreads(projectId, [chat(`chat of ${projectId}`), chat("other")], `chat of ${projectId}`);
  }
}
