import { test } from "node:test";
import assert from "node:assert/strict";
import { createDispatcher, quiet } from "../apps/web/src/lib/dispatcher.ts";
import { text } from "./web-command-fixture.ts";

// The commands of the window (R4, #64). The host is a fake that answers when the test says so.

const settled = () => new Promise(resolve => setImmediate(resolve));

function windowOf(projectId: string | null) {
  const sent: { method: string; params: unknown; meta: unknown; ok: (r: unknown) => void; fail: (e: Error) => void }[] =
    [];
  const errors: [string, string | undefined][] = [];
  const request = (method: string, params: unknown, meta: unknown) => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>();
    sent.push({ method, params, meta, ok: resolve, fail: reject });
    return promise;
  };
  const w = { open: projectId, client: { request } as never, sent, errors };
  const to = {
    client: () => w.client,
    openProject: () => w.open,
    t: text,
    showError: (message: string, project?: string) => void errors.push([message, project]),
  };
  return Object.assign(w, createDispatcher(to));
}

test("a command stays with the connection and the project where it began, and so do its errors", async () => {
  const w = windowOf("A");
  const done = w.dispatch(async ({ projectId, send }) => {
    await send("workspace.files.list");
    await send("thread.archive", { threadId: "chat" }, { requestId: "r" });
    return projectId;
  });
  w.open = "B";
  w.client = null as never;
  w.sent[0].ok({ files: [] });
  await settled();
  assert.deepEqual(
    w.sent.map(({ method, params, meta }) => [method, params, meta]),
    [
      ["workspace.files.list", {}, { projectId: "A" }],
      ["thread.archive", { threadId: "chat" }, { projectId: "A", requestId: "r" }],
    ],
  );
  w.sent[1].fail(new Error("refused"));
  assert.equal(await done, undefined);
  assert.deepEqual(w.errors, [["refused", "A"]]);
});

test("a command may name another project than the open one", async () => {
  const w = windowOf("B");
  const done = w.dispatch(({ projectId, send }) => send("journal.verify").then(() => projectId), { project: "A" });
  assert.deepEqual(w.sent[0].meta, { projectId: "A" });
  w.sent[0].ok({});
  assert.equal(await done, "A");
  assert.deepEqual(w.errors, []);
});

test("without a project or a connection a command does not begin", async () => {
  const w = windowOf(null);
  const work = () => assert.fail("it has begun");
  assert.equal(await w.dispatch(work), undefined);
  Object.assign(w, { open: "A", client: null });
  assert.equal(await w.dispatch(work), undefined);
  assert.equal(await w.dispatchHost(work), undefined);
  assert.deepEqual(w.errors, []);
});

test("a command says what it wants about an error, or nothing", async () => {
  const w = windowOf("A");
  const fails = () => Promise.reject(new Error("internal"));
  await w.dispatch(fails, quiet);
  await w.dispatch(fails, { project: "B", error: err => `Not saved: ${(err as Error).message}` });
  await w.dispatch(() => {
    throw new Error("at once");
  });
  assert.deepEqual(w.errors, [
    ["Not saved: internal", "B"],
    ["at once", "A"],
  ]);
});

test("a command for the host names no project, and its error shows in the one that is open", async () => {
  const w = windowOf("A");
  const done = w.dispatchHost(({ send }) => send("host.projects.open", { root: "C:/x" }));
  assert.deepEqual([w.sent[0].params, w.sent[0].meta], [{ root: "C:/x" }, undefined]);
  w.sent[0].fail(new Error("too new"));
  assert.equal(await done, undefined);
  assert.deepEqual(w.errors, [["too new", undefined]]);
});

test("the params and the result are those of the method map", () => {
  const w = windowOf("A");
  // Checked by the compiler only.
  const unused = () =>
    w.dispatch(async ({ send }) => {
      // @ts-expect-error a param is missing
      await send("thread.archive");
      // @ts-expect-error a param has the wrong type
      await send("terminal.input", { terminalId: 1, data: "x" });
      // @ts-expect-error there is no such param
      await send("harness.plan.reject", { planId: "p", plan: "p" });
      // @ts-expect-error there is no such method
      await send("thread.rename", {});
      // @ts-expect-error the command names the project
      await send("thread.archive", { threadId: "chat", projectId: "B" });
      const { terminalId } = await send("terminal.open", { cols: 1, rows: 1 });
      // @ts-expect-error the result is typed too
      const wrong: number = terminalId;
      return wrong;
    });
  assert.equal(typeof unused, "function");
});
