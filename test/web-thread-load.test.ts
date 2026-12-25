import { test } from "node:test";
import assert from "node:assert/strict";
import { useAppStore } from "../apps/web/src/store/useAppStore.ts";
import type { ResearchThread } from "../packages/contracts/src/index.ts";

// The chats of a project that change while the window loads them (follow-up of #138). The answer of `thread.list` is
// shown only when the slower answers of the load have come too.

const store = useAppStore.getState();
const slice = (projectId: string) => useAppStore.getState().getSlice(projectId);
const thread = (threadId: string, more: Partial<ResearchThread> = {}): ResearchThread => ({
  threadId,
  projectId: "p",
  title: threadId,
  triage: "active",
  items: [],
  createdAt: "2026-12-26T00:00:00.000Z",
  updatedAt: "2026-12-26T00:00:00.000Z",
  archivedAt: null,
  ...more,
});
const item = (id: string) => ({ id, kind: "user" as const, title: id, body: "" });
const ids = (projectId: string) => slice(projectId).threads.map(th => th.threadId);
/** What the window does with the answer to a change of one chat. */
const replace = (projectId: string, updated: ResearchThread) =>
  store.setProjectThreads(
    projectId,
    slice(projectId).threads.map(th => (th.threadId === updated.threadId ? updated : th)),
  );
const without = (projectId: string, threadId: string) =>
  slice(projectId).threads.filter(th => th.threadId !== threadId);

test("a chat that is created while its project loads stays, and stays the active one", () => {
  const asked = store.askThreads();
  const answer = [thread("a"), thread("b")];
  store.setProjectThreads("created", [thread("new")], "new");
  store.updateThreadItemsById("created", "new", () => [item("prompt")]);
  const shown = store.setLoadedThreads("created", asked, answer);
  assert.deepEqual(ids("created"), ["new", "a", "b"]);
  assert.equal(shown, slice("created").threads);
  assert.equal(slice("created").activeThreadId, "new");
  assert.deepEqual(shown[0].items, [item("prompt")]);
});

test("a chat that is pinned, archived or restored, or gets items while its project loads again", () => {
  const before = ["pinned", "archived", "restored", "written", "same"].map(id => thread(id));
  store.setProjectThreads("again", before);
  const asked = store.askThreads();
  replace("again", thread("pinned", { triage: "pinned" }));
  store.setProjectThreads("again", without("again", "archived"));
  store.setProjectThreads("again", without("again", "restored"));
  store.setProjectThreads("again", [thread("restored", { title: "back" }), ...slice("again").threads], "restored");
  store.updateThreadItemsById("again", "written", prev => [...prev, item("delta")]);
  // Another window renamed it: nothing changed here, so the answer counts.
  const answer = before.map(th => (th.threadId === "same" ? thread("same", { title: "renamed" }) : th));
  store.setLoadedThreads("again", asked, answer);
  assert.deepEqual(
    slice("again").threads.map(th => [th.threadId, th.title, th.triage, th.items.length]),
    [
      ["pinned", "pinned", "pinned", 0],
      ["restored", "back", "active", 0],
      ["written", "written", "active", 1],
      ["same", "renamed", "active", 0],
    ],
  );
  assert.equal(slice("again").activeThreadId, "restored");
});

test("a chat that is created and archived while its project loads does not come back", () => {
  const asked = store.askThreads();
  store.setProjectThreads("both", [thread("short")], "short");
  store.setProjectThreads("both", []);
  store.setLoadedThreads("both", asked, [thread("short"), thread("a")]);
  assert.deepEqual(ids("both"), ["a"]);
});

test("the next load shows what the host says, also of chats that had changed before", () => {
  store.setProjectThreads("next", [thread("mine"), thread("kept")]);
  store.updateThreadItemsById("next", "kept", () => [item("old")]);
  // Another window archived "mine".
  store.setLoadedThreads("next", store.askThreads(), [thread("kept", { items: [item("new")] })]);
  assert.deepEqual(
    slice("next").threads.map(th => [th.threadId, th.items[0].id]),
    [["kept", "new"]],
  );
  assert.equal(slice("next").activeThreadId, "kept");
});

test("the answer of one load does not count as a change for the next one", () => {
  const [first, second] = [store.askThreads(), store.askThreads()];
  store.setLoadedThreads("twice", first, [thread("a", { title: "old" }), thread("archived")]);
  store.setLoadedThreads("twice", second, [thread("a", { title: "new" })]);
  assert.deepEqual(
    slice("twice").threads.map(th => th.title),
    ["new"],
  );
});

test("a change in one project does not count for another one with the same chat ID", () => {
  const asked = store.askThreads();
  store.setProjectThreads("one", [thread("same", { title: "changed" })]);
  store.setLoadedThreads("two", asked, [thread("same")]);
  assert.equal(slice("two").threads[0].title, "same");
});
