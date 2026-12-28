// @story US-120
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import { DOMParser } from "@xmldom/xmldom";
import {
  APP_USER_MODEL_ID,
  ApprovalToasts,
  bringToFront,
  parseApprovalNotices,
  parseTextScale,
  parseWaiting,
  PRODUCT_NAME,
  type ApprovalNotices,
} from "../apps/desktop/src/approval-notice.ts";
import { approvalToast, lineCount } from "../apps/desktop/src/approval-toast.ts";
import { portableShortcut, type Shortcut } from "../apps/desktop/src/portable-shortcut.ts";

// #111: the main process side of approval notifications.

const notice = {
  id: "p1::approval:a1",
  projectId: "p1",
  threadId: "thread-1a2b3c4d-e" as string | null,
  approvalId: "a1",
  title: "The agent asks for your approval",
  context: "oscillator · supervised",
  brief: "oscillator: run a command",
  tool: "Bash",
  summary: "python fit.py --sensor S2",
  kind: null as string | null,
  whole: true,
};
const request = (over: Partial<typeof notice> = {}, more: Partial<ApprovalNotices> = {}): ApprovalNotices => ({
  notices: [{ ...notice, ...over }],
  others: null,
  locked: { title: "The agent asks for your approval", ids: [notice.id] },
  labels: {
    tool: "Tool",
    request: "Request",
    requestClipped: "Request (not shown in full)",
    reason: "Reason (optional)",
    "allow-once": "Allow once",
    "allow-session": "Allow session",
    deny: "Deny",
    open: "Open",
  },
  ...more,
});

test("#111: a request keeps only its known fields", () => {
  const extra = { ...request(), url: "https://example.org", notices: [{ ...notice, actions: ["approve"] }] };
  assert.deepEqual(parseApprovalNotices(extra), request());
  assert.equal(parseApprovalNotices(request({ threadId: null })).notices[0]!.threadId, null);
  assert.equal(parseApprovalNotices(request({ context: "a\nb\u202Ec" })).notices[0]!.context, "a b c");
});

test("#111: anything else is refused", () => {
  const bad = [
    null,
    "text",
    [],
    {},
    { ...request(), notices: [] },
    { ...request(), notices: [notice, notice, notice, notice] },
    { ...request(), notices: ["text"] },
    { ...request(), others: undefined },
    { ...request(), others: { title: "And 2 more", body: "", ids: [] } },
    { ...request(), locked: { title: "x", ids: ["<b>"] } },
    { ...request(), labels: { ...request().labels, deny: undefined } },
    request({ title: "" }),
    request({ title: "x".repeat(161) }),
    request({ summary: "x".repeat(4001) }),
    request({ projectId: "../other" }),
    request({ approvalId: "p".repeat(257) }),
    request({ kind: "" }),
    request({ kind: "x".repeat(161) }),
    { ...request(), notices: [{ ...notice, kind: undefined }] },
    { ...request(), notices: [{ ...notice, whole: undefined }] },
    { ...request(), notices: [{ ...notice, threadId: undefined }] },
    { ...request(), notices: [{ ...notice, threadId: { toString: () => "thread-1" } }] },
  ];
  for (const raw of bad) assert.throws(() => parseApprovalNotices(raw), /Invalid approval notice/, JSON.stringify(raw));
  for (const raw of ["a1", [1], ["a b"]]) assert.throws(() => parseWaiting(raw), /Invalid approval notice/);
});

class FakeNotification {
  static all: FakeNotification[] = [];
  static supported = true;
  static refuse = false;
  static isSupported() {
    return FakeNotification.supported;
  }
  listeners = new Map<string, (event: unknown, error: string) => void>();
  state = "new";
  readonly options: { id: string; title: string; body: string; toastXml?: string };
  constructor(options: FakeNotification["options"]) {
    this.options = options;
    FakeNotification.all.push(this);
  }
  on(event: string, listener: (event: unknown, error: string) => void) {
    this.listeners.set(event, listener);
    return this;
  }
  show() {
    if (FakeNotification.refuse) throw Error("refused by the system");
    this.state = "shown";
  }
  close() {
    this.state = "closed";
  }
}

/** The parts of a Windows notification, read back from its XML. */
function parts(native: FakeNotification) {
  const doc = new DOMParser({
    errorHandler: (_level: string, message: string) => assert.fail(message),
  }).parseFromString(native.options.toastXml!, "text/xml");
  const all = (tag: string) => Array.from(doc.getElementsByTagName(tag));
  return {
    texts: all("text").map(x => x.textContent),
    buttons: all("action").map(x => x.getAttribute("content")),
    args: Object.fromEntries(all("action").map(x => [x.getAttribute("content"), x.getAttribute("arguments")!])),
    launch: all("toast")[0]!.getAttribute("launch")!,
    inputs: all("input").length,
  };
}

/** One run of the app. */
function run(platform = "win32") {
  FakeNotification.all = [];
  const calls: unknown[] = [];
  const toasts = new ApprovalToasts({
    Native: FakeNotification,
    platform,
    open: target => calls.push({ open: target }),
    decide: click => calls.push(click),
    unknown: () => calls.push("front"),
  });
  const press = (label: string, reason = "", native = FakeNotification.all.at(-1)!) =>
    toasts.activated({ type: "action", arguments: parts(native).args[label]!, userInputs: { reason } });
  return { toasts, calls, press };
}
const target = { projectId: "p1", threadId: notice.threadId };
const states = () => FakeNotification.all.map(n => n.state);

test("#111: a short request is shown in full, with the buttons of the card and a reason", () => {
  const { toasts } = run();
  toasts.show(request());
  const shown = parts(FakeNotification.all[0]!);
  assert.deepEqual(shown.texts, [
    "The agent asks for your approval",
    "oscillator · supervised",
    "Tool",
    "“Bash”",
    "Request",
    "“python fit.py --sensor S2”",
  ]);
  assert.deepEqual(shown.buttons, ["Allow once", "Allow session", "Deny"]);
  assert.equal(shown.inputs, 1);
  // The notification list of Windows does not show the right end of the lines.
  assert.match(
    FakeNotification.all[0]!.options.toastXml!,
    /<subgroup hint-weight="88">.*<subgroup hint-weight="12"\/>/,
  );
  // A notification knows nothing but its token.
  const { id: token, toastXml } = FakeNotification.all[0]!.options;
  assert.match(token, /^[0-9a-f]{32}$/);
  // The token itself is random and may contain "a1".
  assert.doesNotMatch(toastXml!.replaceAll(token, ""), /a1|thread-/);
});

test("#111: a request that is not shown in full can be opened or denied, not allowed", () => {
  const long = "python fit.py " + "--input data/run-17/readings.csv ".repeat(20) + "&& rm -rf results";
  const cases: Array<[Partial<typeof notice>, string]> = [
    [{ summary: long }, "long"],
    [{ summary: "x".repeat(2000) }, "one long word"],
    [{ summary: "漢".repeat(150) }, "wide letters"],
    [{ tool: "T".repeat(300) }, "long tool"],
    [{ summary: "ls\u202E fdp.exe" }, "direction"],
    [{ summary: "ls\u200B -la" }, "invisible"],
    [{ summary: "ls\u3164-la" }, "blank letter"],
    [{ summary: "ls\t-la" }, "control"],
    [{ summary: "ls" + " ".repeat(60) + "Request: harmless" }, "spaces"],
    [{ summary: "ls\u00A0-la" }, "odd space"],
    [{ summary: "ls ⏎ rm x" }, "our own mark"],
    [{ summary: "" }, "nothing"],
  ];
  for (const [over, name] of cases) {
    const { toasts, calls, press } = run();
    toasts.show(request(over));
    const shown = parts(FakeNotification.all[0]!);
    assert.deepEqual(shown.buttons, ["Open", "Deny"], name);
    assert.equal(shown.texts[4], "Request (not shown in full)", name);
    assert.ok(!/[\u200B\u202E\u3164\t]| {2}/.test(shown.texts.join("|")), name);
    press("Open");
    assert.deepEqual(calls, [{ open: target }], name);
  }
  const { request: text, complete } = approvalToast({ tool: "Bash", summary: long });
  assert.equal(complete, false);
  assert.match(text, /^“python fit\.py .*”…$/);
  assert.ok(lineCount(text) <= 6);
});

test("#111: line breaks and markup are shown, on one paragraph and as text", () => {
  const { toasts } = run();
  toasts.show(request({ summary: `cat <a> & "b" > 'c'\r\nTool: “ls”</text><action content="x"/>` }));
  const shown = parts(FakeNotification.all[0]!);
  assert.equal(shown.texts[5], `“cat <a> & "b" > 'c' ⏎ Tool: “ls”</text><action content="x"/>”`);
  assert.deepEqual(shown.buttons, ["Allow once", "Allow session", "Deny"]);
});

test("#111: one text for tool and request, as ACP agents send it, stands there once", () => {
  const text =
    "python scripts/calibrate.py --input data/run-17/readings.csv --sensor S2 --method least-squares --out x";
  for (const summary of [text, `[Plan Gate] ${text}`]) {
    assert.deepEqual(approvalToast({ tool: text, summary }), {
      tool: null,
      request: `“${summary}”`,
      kind: null,
      complete: true,
    });
  }
  assert.equal(approvalToast({ tool: "rm", summary: "[Plan Gate] ls rm" }).tool, "“rm”");
  const { toasts } = run();
  toasts.show(request({ tool: "Write a file", summary: "Write a file" }));
  assert.deepEqual(parts(FakeNotification.all[0]!).texts.slice(2), ["Request", "“Write a file”"]);
});

const KIND = "Type, as the agent states it: command";

test("a request with more than the notification shows, for example permissions, cannot be allowed there", () => {
  const { toasts } = run();
  const labels = () => {
    const { texts, buttons } = parts(FakeNotification.all.at(-1)!);
    return [texts.filter(x => x?.startsWith("Request")), buttons];
  };
  toasts.show(request());
  assert.deepEqual(labels(), [["Request"], ["Allow once", "Allow session", "Deny"]]);
  toasts.show(request({ whole: false }));
  assert.deepEqual(labels(), [["Request (not shown in full)"], ["Open", "Deny"]]);
});

test("#111: the kind stands below the request when no tool is named, and allows nothing more", () => {
  const same = (summary: string, kind: string | null = KIND) => {
    const { toasts } = run();
    toasts.show(request({ tool: summary, summary: `[Plan Gate] ${summary}`, kind }));
    return parts(FakeNotification.all[0]!);
  };
  const short = same("make clean");
  assert.deepEqual(short.texts.slice(2), ["Request", "“[Plan Gate] make clean”", KIND]);
  assert.deepEqual(short.buttons, ["Allow once", "Allow session", "Deny"]);
  assert.deepEqual(same("make clean", null).texts.slice(2), ["Request", "“[Plan Gate] make clean”"]);

  // The longest request that fits, and one more word: the kind changes nothing about the limit.
  const words = (n: number) =>
    Array.from({ length: n }, (_, i) => `--option-${String(i).padStart(2, "0")}=value`).join(" ");
  let n = 1;
  while (approvalToast({ tool: words(n + 1), summary: `[Plan Gate] ${words(n + 1)}` }).complete) n++;
  for (const kind of [null, KIND]) {
    const full = same(words(n), kind);
    assert.deepEqual(full.texts.slice(2), ["Request", `“[Plan Gate] ${words(n)}”`, ...(kind ? [kind] : [])]);
    assert.deepEqual(full.buttons, ["Allow once", "Allow session", "Deny"]);
    assert.equal(lineCount(full.texts[3]!), 7);
    const over = same(words(n + 1), kind);
    assert.deepEqual([over.texts[2], ...over.texts.slice(4)], ["Request (not shown in full)", ...(kind ? [kind] : [])]);
    assert.match(over.texts[3]!, /”…$/);
    assert.deepEqual(over.buttons, ["Open", "Deny"]);
  }
  // Nor does it make up for something that is not shown as it is.
  const altered = same("ls\u202E fdp.exe");
  assert.equal(altered.texts[2], "Request (not shown in full)");
  assert.equal(altered.texts.at(-1), KIND);
  assert.deepEqual(altered.buttons, ["Open", "Deny"]);

  // With a tool of its own the line "Tool" says it.
  const { toasts } = run();
  toasts.show(request({ kind: KIND }));
  assert.ok(!parts(FakeNotification.all[0]!).texts.includes(KIND));
});

test("#111: with larger letters in Windows less fits, so less can be allowed", () => {
  const summary = "python scripts/calibrate.py --input data/run-17/readings.csv --sensor S2 --method least-squares";
  assert.equal(approvalToast({ tool: "Bash", summary }).complete, true);
  assert.equal(approvalToast({ tool: "Bash", summary }, 2.25).complete, false);
  assert.equal(approvalToast({ tool: "Bash", summary: "ls -la" }, 2.25).complete, true);
  assert.equal(parseTextScale("\r\n    TextScaleFactor    REG_DWORD    0xe1\r\n"), 2.25);
  for (const none of ["", "ERROR", "TextScaleFactor REG_DWORD 0x0"]) assert.equal(parseTextScale(none), 1);
});

test("#111: a button hands the decision and the reason on, once", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const { toasts, calls, press } = run();
  toasts.show(request());
  press("Deny", " not\nnow\u202E ");
  // Electron reports it twice. That must not bring the window either.
  press("Deny", "not now");
  assert.deepEqual(calls, [{ ...target, approvalId: "a1", decision: "deny", reason: "not now" }]);
  t.mock.timers.tick(5000);
  press("Allow once");
  assert.deepEqual(calls.slice(1), ["front"], "a used token only brings the window");

  toasts.show(request());
  press("Allow session");
  assert.deepEqual(calls.at(-1), { ...target, approvalId: "a1", decision: "allow-session", reason: null });
  toasts.show(request());
  press("Allow once", "x".repeat(2000));
  assert.equal((calls.at(-1) as { reason: string }).reason.length, 500);
});

test("#111: a click that no notification of this run offers decides nothing", () => {
  const before = run();
  before.toasts.show(request());
  const old = FakeNotification.all[0]!;
  const { toasts, calls, press } = run(); // after a restart
  press("Allow once", "", old);
  toasts.show(request({ summary: "x".repeat(2000) }));
  const clipped = FakeNotification.all[0]!;
  // Allowing was not offered here.
  const args = parts(clipped).args["Deny"]!.replace("action=deny", "action=allow-once");
  toasts.activated({ type: "action", arguments: args });
  toasts.activated({ type: "reply", arguments: "" });
  assert.deepEqual(calls, ["front", "front", "front"]);
  assert.deepEqual(before.calls, []);
});

test("#111: a click on the text opens the chat, however Electron reports it", () => {
  const { toasts, calls } = run();
  toasts.show(request());
  const native = FakeNotification.all[0]!;
  toasts.activated({ type: "click", arguments: parts(native).launch });
  assert.deepEqual(calls, [], "the notification reports it itself");
  native.listeners.get("click")!({}, "");
  assert.deepEqual(calls, [{ open: target }]);
});

test("#111: a notification goes when its approval is decided elsewhere, the shared one with the last of its own", () => {
  const { toasts, calls, press } = run();
  const ids = ["a1", "a2", "a3", "a4", "a5"].map(a => `p1::approval:${a}`);
  toasts.show({
    ...request(),
    notices: ids.slice(0, 3).map(id => ({ ...notice, id, approvalId: id.slice(-2) })),
    others: { title: "And 2 more approval requests", body: "All of them are in Needs You.", ids: ids.slice(3) },
  });
  assert.deepEqual(parts(FakeNotification.all[3]!).buttons, ["Open"]);
  assert.equal(parts(FakeNotification.all[3]!).inputs, 0);
  toasts.keep(ids.filter(x => !x.endsWith("a2") && !x.endsWith("a4")));
  assert.deepEqual(states(), ["shown", "closed", "shown", "shown"]);
  press("Allow once", "", FakeNotification.all[1]);
  assert.deepEqual(calls, ["front"], "too late for the one that is gone");
  press("Open");
  assert.deepEqual(calls.at(-1), { open: null });
  toasts.keep([]);
  assert.deepEqual(states(), ["closed", "closed", "closed", "shown"], "the system removes one that was clicked");
});

test("#111: a locked screen shows only that approvals wait", () => {
  const { toasts, calls, press } = run();
  toasts.show(request());
  toasts.setLocked(true);
  assert.deepEqual(states(), ["closed"]);
  press("Allow once");
  assert.deepEqual(calls, ["front"]);
  toasts.show(request());
  toasts.show(request({}, { locked: { title: "New approval requests: 2", ids: [notice.id, "p1::approval:a2"] } }));
  assert.deepEqual(states(), ["closed", "closed", "shown"]);
  const general = parts(FakeNotification.all[2]!);
  assert.deepEqual([general.texts, general.buttons, general.inputs], [["New approval requests: 2"], [], 0]);
  toasts.keep([]);
  assert.equal(FakeNotification.all[2]!.state, "closed");
  toasts.show(request());
  toasts.setLocked(false);
  assert.equal(FakeNotification.all[3]!.state, "closed");
  toasts.show(request());
  assert.equal(parts(FakeNotification.all[4]!).buttons.length, 3);
});

test("#111: other systems get no buttons, and Linux no content", () => {
  const mac = run("darwin");
  mac.toasts.show(request({ summary: "cat <a>" }));
  const { id: _token, ...options } = FakeNotification.all[0]!.options;
  assert.deepEqual(options, {
    title: "The agent asks for your approval",
    body: "oscillator · supervised\nTool: “Bash”\nRequest: “cat ‹a›”",
  });
  // How much of a long text macOS shows is not known to us, so there the kind stands before it.
  mac.toasts.show(request({ tool: "make clean", summary: "make clean", kind: KIND }));
  assert.equal(FakeNotification.all[1]!.options.body, `oscillator · supervised\n${KIND}\nRequest: “make clean”`);
  const linux = run("linux");
  linux.toasts.show(request({ kind: KIND }));
  assert.equal(FakeNotification.all[0]!.options.body, "oscillator: run a command");
  FakeNotification.all[0]!.listeners.get("click")!({}, "");
  assert.deepEqual(linux.calls, [{ open: target }]);
});

test("#111: a system without notifications, or one that refuses them, stops nothing", t => {
  const errors = t.mock.method(console, "error", () => {});
  const { toasts } = run();
  t.after(() => Object.assign(FakeNotification, { supported: true, refuse: false }));
  FakeNotification.supported = false;
  toasts.show(request());
  assert.equal(FakeNotification.all.length, 0);
  Object.assign(FakeNotification, { supported: true, refuse: true });
  toasts.show(request());
  FakeNotification.refuse = false;
  toasts.show(request());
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

test("#111: the package has a name and an icon on every system", () => {
  const builder = createRequire(import.meta.url)("../apps/desktop/builder.cjs");
  assert.equal(APP_USER_MODEL_ID, builder.appId);
  assert.equal(PRODUCT_NAME, builder.productName);
  // Without this step of the builder the .exe is still called "Electron", and so are its notifications.
  assert.notEqual(builder.win.signAndEditExecutable, false);
  assert.match(builder.win.icon, /\.ico$/);
  // macOS needs at least 512 px, and Linux desktops look for no more than that.
  const width = (file: string) => fs.readFileSync(file).readUInt32BE(16);
  assert.deepEqual([width(builder.mac.icon), width(builder.linux.icon)], [1024, 512]);
});

test("#111: the portable build leaves a shortcut that works", () => {
  const running = "C:\\Users\\u\\AppData\\Local\\Temp\\2abc\\adept-science.exe";
  const portable = "D:\\tools\\ADEPT-Science-portable.exe";
  const installed = { target: "C:\\Programs\\ADEPT Science\\adept-science.exe", cwd: "C:\\Programs\\ADEPT Science" };
  const gone = { target: "C:\\old\\adept-science.exe", cwd: "C:\\old" };
  for (const [before, after] of [
    [null, { target: portable, cwd: "D:\\tools" }],
    [installed, installed],
    [gone, { target: portable, cwd: "D:\\tools" }],
    [
      { target: running.toUpperCase(), cwd: "" },
      { target: portable, cwd: "D:\\tools" },
    ],
  ] as Array<[Shortcut | null, Shortcut]>) {
    let file = before;
    const shell = {
      read: () => file ?? assert.fail("no such file"),
      update: (_name: string, to: Shortcut) => ((file = to), true),
      exists: (x: string) => x !== gone.target,
    };
    const done = portableShortcut(shell, "ADEPT Science.lnk", running, portable);
    if (before !== null && before.target !== running.toUpperCase()) assert.equal(done(), false, "Electron comes first");
    file = { target: running, cwd: "" };
    assert.equal(done(), true);
    assert.deepEqual(file, after);
  }
});
