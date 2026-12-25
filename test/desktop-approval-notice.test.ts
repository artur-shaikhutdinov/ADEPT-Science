import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  APP_USER_MODEL_ID,
  approvalNotifier,
  bringToFront,
  parseApprovalNotice,
} from "../apps/desktop/src/approval-notice.ts";

// #111: the main process side of approval notifications.

const raw = {
  title: "The agent asks for your approval",
  body: "oscillator: run a command",
  projectId: "2b6d2a52-0f43-4a1c-9d8b-0c1f1f6f8a11",
  threadId: "thread-1a2b3c4d-e",
};
const target = { projectId: raw.projectId, threadId: raw.threadId };

test("#111: a request keeps only its known fields, as plain text", () => {
  assert.deepEqual(parseApprovalNotice({ ...raw, actions: ["approve"], url: "https://example.org" }), {
    title: raw.title,
    body: raw.body,
    target,
  });
  assert.equal(parseApprovalNotice({ ...raw, threadId: null }).target.threadId, null);
  const odd = parseApprovalNotice({ ...raw, title: "a\u0007b\nc", body: '<a href="x">R&D</a>\n\u202Eexe' });
  assert.equal(odd.title, "a b\nc");
  assert.equal(odd.body, '‹a href="x"›R&D‹/a›\n exe');
});

test("#111: anything else is refused", () => {
  for (const bad of [
    null,
    "text",
    {},
    { ...raw, title: "" },
    { ...raw, title: "x".repeat(121) },
    { ...raw, body: 5 },
    { ...raw, body: "x".repeat(1001) },
    { ...raw, projectId: undefined },
    { ...raw, projectId: "../other" },
    { ...raw, projectId: "p".repeat(129) },
    { ...raw, threadId: undefined },
    { ...raw, threadId: "<b>" },
    { ...raw, threadId: { toString: () => "thread-1" } },
  ]) {
    assert.throws(() => parseApprovalNotice(bad), /Invalid approval notice/, JSON.stringify(bad));
  }
});

type Listener = (event: unknown, error: string) => void;
class FakeNotification {
  static all: FakeNotification[] = [];
  static supported = true;
  static refuse = false;
  static isSupported() {
    return FakeNotification.supported;
  }
  listeners = new Map<string, Listener>();
  shown = 0;
  readonly options: object;
  constructor(options: object) {
    this.options = options;
    FakeNotification.all.push(this);
  }
  on(event: string, listener: Listener) {
    this.listeners.set(event, listener);
    return this;
  }
  show() {
    if (FakeNotification.refuse) throw Error("refused by the system");
    this.shown++;
  }
}

test("#111: a notification has only text, and a click hands back the IDs", () => {
  FakeNotification.all = [];
  const opened: unknown[] = [];
  const show = approvalNotifier(FakeNotification, x => opened.push(x));
  show(parseApprovalNotice(raw));
  const [native] = FakeNotification.all;
  assert.deepEqual(native.options, { title: raw.title, body: raw.body });
  assert.equal(native.shown, 1);
  assert.deepEqual(opened, []);
  native.listeners.get("click")!({}, "");
  assert.deepEqual(opened, [target]);
});

test("#111: a system without notifications, or one that refuses them, stops nothing", t => {
  const errors = t.mock.method(console, "error", () => {});
  FakeNotification.all = [];
  const show = approvalNotifier(FakeNotification, () => assert.fail("nothing was clicked"));
  t.after(() => Object.assign(FakeNotification, { supported: true, refuse: false }));
  FakeNotification.supported = false;
  show(parseApprovalNotice(raw));
  assert.equal(FakeNotification.all.length, 0);
  Object.assign(FakeNotification, { supported: true, refuse: true });
  show(parseApprovalNotice(raw));
  FakeNotification.refuse = false;
  show(parseApprovalNotice(raw));
  FakeNotification.all.at(-1)!.listeners.get("failed")!({}, "turned off");
  assert.equal(errors.mock.callCount(), 2);
});

test("#111: a click restores a minimized window before it takes the focus", () => {
  for (const minimized of [true, false]) {
    const calls: string[] = [];
    bringToFront({
      isMinimized: () => minimized,
      restore: () => calls.push("restore"),
      show: () => calls.push("show"),
      focus: () => calls.push("focus"),
    });
    assert.deepEqual(calls, minimized ? ["restore", "show", "focus"] : ["show", "focus"]);
  }
});

test("#111: Windows gets the same app ID as the installed shortcut", () => {
  const builder = createRequire(import.meta.url)("../apps/desktop/builder.cjs");
  assert.equal(APP_USER_MODEL_ID, builder.appId);
});
