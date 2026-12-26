import { test } from "node:test";
import assert from "node:assert/strict";
import { AnswerOrder, HostStateOrder } from "../apps/web/src/lib/hostState.ts";

// Which state of the host the window shows when an older one comes later (follow-up of #134 and #138). The window applies
// the first answers of its subscriptions only when slower requests have ended too.

const config = (revision: number) => ({ meta: { revision } });

const inbox = (revision: number) => ({ revision });

test("inbox: an older revision never replaces a newer one, whichever way it came", () => {
  const order = new HostStateOrder();
  const { connection } = order;
  // The subscription was answered with revision 4, but is applied last.
  assert.equal(order.takesInbox(inbox(5)), true, "a live event");
  assert.equal(order.takesInbox(inbox(7), connection), true, "the answer of host.inbox.list");
  assert.equal(order.takesInbox(inbox(6)), false, "an event that was sent before that answer");
  assert.equal(order.takesInbox(inbox(7)), true, "the event of the same change");
  assert.equal(order.takesInbox(inbox(4), connection), false, "the first answer");
});

test("inbox: after a reconnect the new answer counts, and an answer of the old connection does not", () => {
  const order = new HostStateOrder();
  const old = order.connection;
  assert.equal(order.takesInbox(inbox(9)), true);
  order.connectionLost();
  assert.equal(order.takesInbox(inbox(10), old), false, "of the old connection, applied late");
  assert.equal(order.takesInbox(inbox(1), order.connection), true, "of a host that started again");
});

test("inbox: the lists of an older host without a revision are taken as they come", () => {
  const order = new HostStateOrder();
  const old = {} as { revision: number };
  for (const n of [1, 2]) assert.equal(order.takesInbox(old), true, `list ${n}`);
});

test("the inbox and the settings are counted apart", () => {
  const order = new HostStateOrder();
  assert.equal(order.takesInbox(inbox(9)), true);
  assert.equal(order.takesConfig(config(1)), true);
  assert.equal(order.takesInbox(inbox(8)), false);
  assert.equal(order.takesConfig(config(0)), false);
});

test("settings: an older revision never replaces a newer one, whichever way it came", () => {
  const order = new HostStateOrder();
  const { connection } = order;
  // The subscription was answered with revision 4, but is applied last. Meanwhile another window saved 5, this one 6.
  assert.equal(order.takesConfig(config(5)), true, "a live event");
  assert.equal(order.takesConfig(config(6)), true, "the answer to a change of this window");
  assert.equal(order.takesConfig(config(6)), true, "the event of the same change");
  assert.equal(order.takesConfig(config(4), connection), false, "the first answer");
  assert.equal(order.takesConfig(config(5)), false, "a refused state changes nothing");
  assert.equal(order.takesConfig(config(7)), true);
});

test("settings: without anything newer the first answer is taken", () => {
  const order = new HostStateOrder();
  assert.equal(order.takesConfig(config(0), order.connection), true);
});

test("settings: a host that starts again may have a lower revision", () => {
  const order = new HostStateOrder();
  const old = order.connection;
  assert.equal(order.takesConfig(config(9)), true);
  order.connectionLost();
  // Of the old host, so it must not become the measure for the new one.
  assert.equal(order.takesConfig(config(9), old), false);
  assert.equal(order.takesConfig(config(1)), true, "a live event of the new host");
  assert.equal(order.takesConfig(config(0), order.connection), false, "its first answer, applied late");
  assert.equal(order.takesConfig(config(2)), true);
});

test("without a revision: an answer never replaces one that was asked for later", () => {
  const order = new AnswerOrder();
  const [first, second] = [order.ask(), order.ask()];
  assert.equal(order.takes("agents", second), true);
  assert.equal(order.takes("agents", first), false, "it came later, but was asked for earlier");
  assert.equal(order.takes("projects", first), true, "each state is counted apart");
  assert.equal(order.takes("projects", second), true, "in the order of the requests both are shown");
});

test("without a revision: an answer never replaces a change that came after it was asked for", () => {
  const order = new AnswerOrder();
  const before = order.ask();
  order.changed("keychain");
  assert.equal(order.takes("keychain", before), false);
  assert.equal(order.takes("keychain", order.ask()), true, "the next answer knows the change");
});

test("a list: newer entries stay as they are shown, the others come from the answer", () => {
  const order = new AnswerOrder();
  const merge = (asked: number, shown: Record<string, string | null>, answer: Record<string, string | null>) =>
    Object.fromEntries(order.merge("diagnostic", asked, Object.entries(shown), Object.entries(answer)));
  const asked = order.ask();
  for (const id of ["checked", "failed", "added", "gone", "added-and-gone"]) order.changed(`diagnostic/${id}`);
  // Of another list, so it does not count.
  order.changed("thread/same");
  const shown = { checked: "new", failed: null, added: "new", same: "old", removed: "old" };
  const answer = { checked: "old", failed: "old", gone: "old", "added-and-gone": "old", same: "new", other: "new" };
  const merged = { added: "new", checked: "new", failed: null, same: "new", other: "new" };
  assert.deepEqual(merge(asked, shown, answer), merged);
  // React may run the same update twice.
  assert.deepEqual(merge(asked, shown, answer), merged);
  assert.deepEqual(merge(order.ask(), shown, answer), answer, "a later answer knows all of it");
  assert.deepEqual(merge(asked, answer, shown), answer, "and the first one changes nothing any more");
});
