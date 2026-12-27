import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { showChat } from "../apps/web/src/store/chats.ts";
import {
  app,
  chat,
  chatsOf,
  data,
  fakeHost,
  itemsOf,
  openTwoProjects,
  runningTurn,
  settled,
  text,
} from "./web-command-fixture.ts";

// Changes of chats (R4, #64), while the user goes to another chat or project.

beforeEach(openTwoProjects);

const CHAT = "chat of A";
const card = (id: string, more: object = {}) => ({ id, kind: "assistant", title: id, body: "", ...more }) as never;
const ids = (projectId: string, threadId: string) => itemsOf(projectId, threadId)?.map(it => it.id);
const listed = (projectId: string) =>
  app()
    .getSlice(projectId)
    .threads.map(th => th.threadId);

test("a message goes to its chat and is saved there, whatever is open", async () => {
  const host = fakeHost();
  const { chats } = chatsOf(host);
  data().openProject("B");
  chats.changeItems("A", "other", prev => [...prev, card("new")]);
  assert.deepEqual([ids("A", "other"), ids("A", CHAT), ids("B", "other")], [["new"], [], []]);
  const { params, meta, fail } = await host.next("thread.update");
  assert.deepEqual(params, { threadId: "other", items: [card("new")], changed: ["new"] });
  assert.deepEqual(meta, { projectId: "A" });
  fail(new Error("full"));
  await settled();
  assert.deepEqual(host.errors, [[text("center.threadSaveFailed", { message: "full" }), "A"]]);
});

test("without a named chat a message goes to the active one, and without any chat it is only shown", () => {
  const host = fakeHost();
  const { chats } = chatsOf(host);
  app().setActiveThreadId("A", "other");
  chats.changeItems("A", null, prev => [...prev, card("a")]);
  assert.deepEqual(ids("A", "other"), ["a"]);
  assert.equal(host.sent.length, 1);
  app().setProjectThreads("A", []);
  chats.changeItems("A", null, prev => [...prev, card("b")]);
  chats.changeItems("A", null, prev => [...prev, card("c")]);
  assert.deepEqual(
    data()
      .of("A")
      .unsavedCards.map(it => it.id),
    ["b", "c"],
  );
  assert.equal(host.sent.length, 1);
});

test("an answer that is still being written is not saved", () => {
  const host = fakeHost();
  const { chats } = chatsOf(host);
  chats.changeItems("A", CHAT, () => [card("answer", { status: "streaming" })]);
  assert.deepEqual([ids("A", CHAT), host.sent], [["answer"], []]);
});

test("the card of a plan changes in its own chat, and nowhere if no chat has it", async () => {
  const host = fakeHost();
  const { chats } = chatsOf(host);
  const plan = { planId: "p", status: "pending" };
  app().setProjectThreads(
    "A",
    [chat(CHAT, [card("q", { plan: { planId: "q", status: "done" } }), card("plan", { plan })]), chat("other")],
    "other",
  );
  chats.changePlanCard("A", "p", (it, own) => ({ ...it, plan: { ...own, status: "rejected" } }));
  assert.deepEqual(
    itemsOf("A", CHAT)?.map(it => it.plan?.status),
    ["done", "rejected"],
  );
  assert.deepEqual((await host.next("thread.update")).params.changed, ["plan"]);
  chats.changePlanCard("B", "p", () => assert.fail("B has no such plan"));
  assert.deepEqual(host.sent, []);
});

test("a chat from the host has the card of its running turn, with the text so far and the name of the agent", () => {
  const { chats, registry } = chatsOf(fakeHost());
  registry.setActiveTurn(runningTurn("A", CHAT, { live: { textStart: 0, text: "so far" } }));
  const asked = card("user-t", { kind: "user", turnId: "t" });
  const [own, other] = chats.fromHost("A", [chat(CHAT, [asked]), chat("other", [asked])]);
  assert.deepEqual([own.items.length, own.items[1].title, own.items[1].body], [2, "Agent codex", "so far"]);
  assert.equal(other.items.length, 1);
  assert.equal(chats.fromHost("B", [chat(CHAT, [asked])])[0].items.length, 1);
});

test("the text of a turn shows in its chat and is not sent to the host", () => {
  const host = fakeHost();
  const { chats } = chatsOf(host);
  app().setProjectThreads("A", [chat(CHAT, [card("user-t", { kind: "user", turnId: "t" })])]);
  data().openProject("B");
  chats.showTurn(runningTurn("A", CHAT, { live: { textStart: 0, text: "word" } }));
  assert.deepEqual([itemsOf("A", CHAT)?.[1].body, host.sent], ["word", []]);
});

const asked = card("user-t", { kind: "user", turnId: "t" });
for (const [what, answer] of [
  ["has its answer", card("saved", { turnId: "t", body: "done", status: "done" })],
  ["has no answer", null],
] as const) {
  test(`a turn that this window does not wait for ends once the host says that it is over and ${what}`, async () => {
    const host = fakeHost();
    const { chats, registry, shown } = chatsOf(host);
    app().setProjectThreads("A", [chat(CHAT, [asked, card("turn-t", { turnId: "t", status: "streaming" })])]);
    registry.setActiveTurn(runningTurn("A", CHAT, { awaited: false, ended: true }));
    chats.settleTurns("A", [chat(CHAT, answer ? [asked, answer] : [asked])]);
    const last = itemsOf("A", CHAT)?.at(-1);
    if (answer) assert.deepEqual([last?.body, last?.status, host.sent], ["done", "done", []]);
    else {
      assert.deepEqual([last?.status, last?.errorMessage], ["error", "center.answerLost"]);
      assert.deepEqual((await host.next("thread.update")).params.changed, ["user-t", "turn-t"]);
    }
    assert.deepEqual([registry.getActiveTurn("A", CHAT), shown], [undefined, [[]]]);
  });
}

test("a turn that this window waits for goes on", () => {
  const { chats, registry, shown } = chatsOf(fakeHost());
  app().setProjectThreads("A", [chat(CHAT, [asked])]);
  registry.setActiveTurn(runningTurn("A", CHAT, { ended: true }));
  chats.settleTurns("A", [chat(CHAT, [asked])]);
  assert.deepEqual([itemsOf("A", CHAT)?.at(-1)?.status, shown], ["thinking", [["t"]]]);
});

test("a chat moves in the list of its project, and becomes the open one only if that is asked for", async () => {
  const host = fakeHost();
  const { chats } = chatsOf(host);
  const moved = (threadId: string) => ({ ...(chat(threadId) as object), triage: "pinned" });
  void host.dispatch(command => chats.move(command, "other", "pinned"));
  data().openProject("B");
  const first = await host.next("thread.update");
  assert.deepEqual([first.params, first.meta], [{ threadId: "other", triage: "pinned" }, { projectId: "A" }]);
  first.ok(moved("other"));
  await settled();
  assert.deepEqual(
    app()
      .getSlice("A")
      .threads.map(th => th.triage),
    ["active", "pinned"],
  );
  assert.equal(app().getSlice("A").activeThreadId, CHAT);
  void host.dispatch(command => chats.move(command, "other", "pinned", "other"), { project: "A" });
  (await host.next("thread.update")).ok(moved("other"));
  await settled();
  assert.equal(app().getSlice("A").activeThreadId, "other");
  assert.equal(app().getSlice("B").activeThreadId, "chat of B");
});

test("an archived chat can be brought back for a while, and its sessions are forgotten", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = fakeHost();
  const { chats, registry } = chatsOf(host);
  registry.setSession(`A::${CHAT}::codex`, "s");
  const undo = () => app().getSlice("A").undoArchived;
  const archive = async (threadId: string) => {
    const [own] = app()
      .getSlice("A")
      .threads.filter(th => th.threadId === threadId);
    const done = host.dispatch(command => chats.archive(command, own), { project: "A" });
    data().openProject("B");
    const { params, ok } = await host.next("thread.archive");
    assert.deepEqual(params, { threadId });
    ok({});
    await done;
  };
  await archive(CHAT);
  assert.deepEqual([listed("A"), listed("B")], [["other"], ["chat of B", "other"]]);
  assert.deepEqual(undo(), { threadId: CHAT, title: CHAT, prevTriage: "active" });
  assert.equal(registry.hasSessions("A", CHAT), false);
  t.mock.timers.tick(3000);
  data().change("A", { unsavedCards: [card("old")] });
  await archive("other");
  // The time begins again with the second one.
  t.mock.timers.tick(3000);
  assert.equal(undo()?.threadId, "other");
  assert.deepEqual(data().of("A").unsavedCards, []);
  t.mock.timers.tick(2000);
  assert.equal(undo(), null);
});

test("each project has its own time to bring an archived chat back", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = fakeHost();
  const { chats } = chatsOf(host);
  const undo = () => ["A", "B"].map(projectId => app().getSlice(projectId).undoArchived?.threadId ?? null);
  const archive = async (projectId: string) => {
    const done = host.dispatch(command => chats.archive(command, chat("other")), { project: projectId });
    (await host.next("thread.archive")).ok({});
    await done;
  };
  await archive("A");
  t.mock.timers.tick(3000);
  await archive("B");
  assert.deepEqual(undo(), ["other", "other"]);
  t.mock.timers.tick(2000);
  assert.deepEqual(undo(), [null, "other"]);
  t.mock.timers.tick(3000);
  assert.deepEqual(undo(), [null, null]);
});

test("a chat that is brought back is the first one, open, and has what its turn did meanwhile", async () => {
  const host = fakeHost();
  const { chats, registry } = chatsOf(host);
  app().setProjectThreads("A", [chat("other")]);
  app().setUndoArchived("A", { threadId: CHAT, title: CHAT, prevTriage: "pinned" });
  registry.setActiveTurn(runningTurn("A", CHAT, { awaited: false }));
  const done = chats.restore("A", app().getSlice("A").undoArchived!);
  data().openProject("B");
  const { params, meta, ok } = await host.next("thread.restore");
  assert.deepEqual([params, meta], [{ threadId: CHAT, triage: "pinned" }, { projectId: "A" }]);
  ok(chat(CHAT, [asked, card("saved", { turnId: "t", body: "done", status: "done" })]));
  await done;
  assert.deepEqual([listed("A"), app().getSlice("A").activeThreadId], [[CHAT, "other"], CHAT]);
  assert.equal(app().getSlice("A").undoArchived, null);
  assert.equal(itemsOf("A", CHAT)?.at(-1)?.body, "done");
  assert.equal(registry.getActiveTurn("A", CHAT), undefined);
});

test("only a chat that the project has can be shown", () => {
  assert.deepEqual([showChat("A", "other"), app().getSlice("A").activeThreadId], [true, "other"]);
  assert.deepEqual([showChat("A", "gone"), app().getSlice("A").activeThreadId], [false, "other"]);
});
