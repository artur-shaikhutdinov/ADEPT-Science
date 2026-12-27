import assert from "node:assert/strict";
import { createDispatcher } from "../apps/web/src/lib/dispatcher.ts";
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
