import { test } from "node:test";
import assert from "node:assert/strict";
import { HostStateOrder } from "../apps/web/src/lib/hostState.ts";

// Which state of the host the window shows when an older one comes later (follow-up of #134). The window applies the
// first answers of its subscriptions only when slower requests have ended too.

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
