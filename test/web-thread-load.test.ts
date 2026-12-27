import { test } from "node:test";
import assert from "node:assert/strict";
import { wholeAnswer, withRunningItems } from "../apps/web/src/lib/runningTurn.ts";
import { chatOfPlan, useAppStore } from "../apps/web/src/store/useAppStore.ts";
import type { ProposedPlan, ResearchThread } from "../packages/contracts/src/index.ts";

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

test("a list that could not be loaded changes nothing, and is not the same as an empty one", () => {
  const known = [thread("a", { items: [item("first")] }), thread("b")];
  store.setProjectThreads("failed", known, "b");
  assert.equal(store.setLoadedThreads("failed", store.askThreads(), null), slice("failed").threads);
  assert.deepEqual(slice("failed").threads, known);
  assert.equal(slice("failed").activeThreadId, "b");
  assert.deepEqual(store.setLoadedThreads("never-loaded", store.askThreads(), null), []);

  assert.deepEqual(store.setLoadedThreads("failed", store.askThreads(), []), []);
  assert.deepEqual(ids("failed"), []);
  assert.equal(slice("failed").activeThreadId, null);
});

test("the active chat is still remembered for the next start after a list that could not be loaded", () => {
  const saved = new Map<string, string>();
  const localStorage = {
    getItem: (k: string) => saved.get(k) ?? null,
    setItem: (k: string, v: string) => saved.set(k, v),
  };
  Object.assign(globalThis, { window: { localStorage } });
  try {
    store.setActiveThreadId("remembered", "b");
    // The window starts again and knows no chats yet.
    useAppStore.setState({ byProject: {} });
    store.setLoadedThreads("remembered", store.askThreads(), null);
    store.setLoadedThreads("remembered", store.askThreads(), [thread("a"), thread("b")]);
    assert.equal(slice("remembered").activeThreadId, "b");
  } finally {
    Reflect.deleteProperty(globalThis, "window");
  }
});

test("a chat with a running turn keeps its messages when the project is loaded again", () => {
  store.setProjectThreads("turn", [thread("running", { items: [item("earlier")] }), thread("done")]);
  store.updateThreadItemsById("turn", "running", prev => [...prev, item("prompt"), item("answer so far")]);
  store.updateThreadItemsById("turn", "done", () => [item("old")]);
  // Asked for after the turn began. The host has the items as they were before it.
  const asked = store.askThreads();
  const answer = [
    thread("running", { items: [item("earlier")], title: "renamed", triage: "pinned" }),
    thread("done", { items: [item("new")] }),
    // A turn that this window does not show, for example after its chat was archived.
    thread("other", { items: [item("other")] }),
  ];
  store.setLoadedThreads(
    "turn",
    asked,
    withRunningItems(answer, slice("turn").threads, id => (id === "done" ? undefined : "t")),
  );
  assert.deepEqual(
    slice("turn").threads.map(th => [th.threadId, th.title, th.triage, ...th.items.map(it => it.id)]),
    [
      ["running", "renamed", "pinned", "earlier", "prompt", "answer so far"],
      ["done", "done", "active", "new"],
      ["other", "other", "active", "other"],
    ],
  );
});

test("without a running turn the items of the host count", () => {
  const answer = [thread("a", { items: [item("host")] })];
  assert.deepEqual(
    withRunningItems(answer, [thread("a", { items: [item("window")] })], () => undefined),
    answer,
  );
});

test("the saved answer has the text that came while another project was open", () => {
  assert.equal(wholeAnswer("one two ", "one two three"), "one two three", "the end is missing");
  assert.equal(wholeAnswer("one three", "one two three"), "one two three", "a part in between is missing");
  assert.equal(wholeAnswer("", "one"), "one", "nothing was seen");
  assert.equal(wholeAnswer("first model, second model", "second model"), "first model, second model");
  for (const none of [undefined, null, ""]) assert.equal(wholeAnswer("one", none), "one");
});

test("the chats of a project are known after the first answer, also if that is a failure", () => {
  assert.equal(slice("first").loaded, false);
  store.setProjectStreamIds("first", ["s"]);
  assert.equal(slice("first").loaded, false);
  assert.deepEqual(store.setLoadedThreads("first", store.askThreads(), null), []);
  assert.equal(slice("first").loaded, true);
  assert.deepEqual(slice("first").activeStreamIds, ["s"]);
  store.setLoadedThreads("other", store.askThreads(), [thread("a")]);
  assert.deepEqual([slice("other").loaded, slice("other").activeThreadId], [true, "a"]);
});

test("the card of a plan is found in its chat, also if another chat or project is open", () => {
  const card = (planId: string) => ({ ...item(planId), kind: "plan" as const, plan: { planId } as ProposedPlan });
  store.setProjectThreads(
    "plans",
    [thread("open", { items: [item("x")] }), thread("planned", { items: [item("y"), card("p1")] })],
    "open",
  );
  store.setProjectThreads("elsewhere", [thread("own", { items: [card("p2")] })], "own");
  assert.equal(chatOfPlan("plans", "p1")?.threadId, "planned");
  assert.equal(chatOfPlan("elsewhere", "p2")?.threadId, "own");
  assert.equal(chatOfPlan("plans", "p2"), undefined, "a plan of another project");
  assert.equal(chatOfPlan("unknown", "p1"), undefined);
});
