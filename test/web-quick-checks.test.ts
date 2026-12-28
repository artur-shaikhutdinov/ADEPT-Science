import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { runQuickChecks } from "../apps/web/src/lib/quickChecks.ts";
import { useBanners } from "../apps/web/src/store/banners.ts";
import { app, chatsOf, data, fakeHost, itemsOf, openTwoProjects, settled, text } from "./web-command-fixture.ts";

// The quick checks of the oscillator without React (R4, #64).

beforeEach(() => {
  openTwoProjects();
  app().setBusy(false);
  useBanners.setState(useBanners.getInitialState(), true);
});

test("the cards go to the chat of the click, in the project of the click", async () => {
  const host = fakeHost();
  const { chats } = chatsOf(host);
  const done = host.dispatch(command => runQuickChecks(command, chats, text));
  assert.equal(app().busy, true);
  const cas = await host.next("science.cas.verify");
  const units = await host.next("science.units.check");
  assert.deepEqual([cas.meta.projectId, units.meta.projectId], ["A", "A"]);
  data().openProject("B");
  app().setActiveThreadId("A", "other");
  cas.ok({ passed: true, criterion: "SymPy", period: 2.0943951 });
  units.ok({ passed: false, checks: [] });
  await done;
  const cards = itemsOf("A", "chat of A")!;
  assert.deepEqual(
    cards.map(c => [c.kind, c.passed]),
    [
      ["cas", true],
      ["units", false],
    ],
  );
  assert.deepEqual(cards[0].bodyParams, { criterion: "SymPy", period: "2.094395" });
  assert.deepEqual([itemsOf("A", "other"), itemsOf("B", "chat of B")], [[], []]);
  assert.equal(app().busy, false);
});

test("a check that fails leaves no card, and the window is free again", async () => {
  const host = fakeHost();
  const { chats } = chatsOf(host);
  const done = host.dispatch(command => runQuickChecks(command, chats, text));
  await settled();
  host.sent[1].fail(new Error("no worker"));
  await done;
  assert.deepEqual(host.errors, [["no worker", "A"]]);
  assert.deepEqual(itemsOf("A", "chat of A"), []);
  assert.equal(app().busy, false);
});
