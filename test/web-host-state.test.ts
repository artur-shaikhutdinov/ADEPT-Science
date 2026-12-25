import { test } from "node:test";
import assert from "node:assert/strict";
import { HostStateOrder } from "../apps/web/src/lib/hostState.ts";

// Which state of the host the window shows when an older one comes later (follow-up of #134). The window applies the
// first answers of its subscriptions only when slower requests have ended too.

const config = (revision: number) => ({ meta: { revision } });

test("inbox: the first answer is taken only if no newer list came on its connection", () => {
  const order = new HostStateOrder();
  const { connection } = order;
  assert.equal(order.takesFirstInbox(connection), true, "nothing came meanwhile");
  order.inboxCame();
  assert.equal(order.takesFirstInbox(connection), false, "a live event came before the answer was applied");
});

test("inbox: after a reconnect the new answer counts, and an answer of the old connection does not", () => {
  const order = new HostStateOrder();
  const old = order.connection;
  order.inboxCame();
  order.connectionLost();
  assert.equal(order.takesFirstInbox(old), false, "the old subscription, applied late");
  assert.equal(order.takesFirstInbox(order.connection), true, "the events of the old connection are no longer newer");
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
