import { test } from "node:test";
import assert from "node:assert/strict";
import { sendDecision } from "../apps/web/src/store/projectCommands.ts";
import { fakeHost, openTwoProjects } from "./web-command-fixture.ts";

// In a file of its own, since the outbox opens its database once.

test("a decision that cannot be saved in the outbox is not sent", async () => {
  const transaction = () => {
    const tx: Record<string, any> = { error: new Error("disk full") };
    tx.objectStore = () => ({ put: () => setImmediate(() => tx.onabort()) });
    return tx;
  };
  const open = () => {
    const request: Record<string, any> = { result: { transaction } };
    setImmediate(() => request.onsuccess());
    return request;
  };
  Object.assign(globalThis, { indexedDB: { open } });
  openTwoProjects();
  const { dispatch, sent } = fakeHost();
  const news: string[] = [];
  const wrong = () => assert.fail("nothing was sent");
  const entry = { projectId: "A", requestId: "r", candidate: "R2", decision: "Accepted" } as never;
  await dispatch(command =>
    sendDecision(command, entry, false, {
      committed: wrong,
      refused: wrong,
      needsReason: wrong,
      unknown: err => void news.push((err as Error).message),
    }),
  );
  assert.deepEqual([sent, news], [[], ["disk full"]]);
});
