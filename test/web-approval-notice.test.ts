// @story US-120
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { InboxItem } from "../packages/contracts/src/browser.ts";
import { approvalKind, approvalNotices, ApprovalWatch, windowTitle } from "../apps/web/src/lib/approvalNotice.ts";
import { parseApprovalNotices } from "../apps/desktop/src/approval-notice.ts";
import type { Translate } from "../apps/web/src/i18n/index.ts";

// #111: which approvals are news for the user, and what an OS notification says about them.

const START = Date.parse("2026-12-25T10:00:00.000Z");
const later = (ms: number) => new Date(START + ms).toISOString();
const t = (locale: "en" | "ru"): Translate => {
  const texts = JSON.parse(fs.readFileSync(path.resolve(`apps/web/src/i18n/${locale}.json`), "utf8"));
  return (key, vars = {}) => texts[key].replace(/\{(\w+)\}/g, (_: string, name: string) => String(vars[name]));
};

const approval = (id: string, over: Partial<InboxItem> = {}, toolName = "commandExecution"): InboxItem => ({
  id: `p1::approval:${id}`,
  kind: "approval",
  projectId: "p1",
  projectRoot: "C:\\work\\oscillator",
  summary: `${toolName}: rm -rf /secret/path`,
  summaryParams: { tool: toolName, detail: "rm -rf /secret/path" },
  createdAt: later(1000),
  targetThreadId: "thread-1",
  payload: { approvalId: id, toolName, scopeSummary: "rm -rf /secret/path", threadId: "thread-1" },
  ...over,
});
const ids = (items: InboxItem[]) => items.map(i => i.payload.approvalId);
/** A window that has loaded its first list. */
function started(...waiting: InboxItem[]) {
  const watch = new ApprovalWatch();
  watch.receive(waiting, START);
  return watch;
}

test("#111: approvals of the first list are no news, a later one is, once", () => {
  const watch = new ApprovalWatch();
  assert.equal(watch.receive([approval("a1")], START), false);
  assert.deepEqual(watch.take(false), []);
  assert.equal(watch.receive([approval("a1"), approval("a2")], START + 1000), true);
  assert.deepEqual(ids(watch.take(false)), ["a2"]);
  // The same list again, and the same approval after it was missing from one list.
  assert.equal(watch.receive([approval("a1"), approval("a2")], START + 2000), false);
  watch.receive([], START + 3000);
  assert.equal(watch.receive([approval("a2")], START + 4000), false);
  assert.deepEqual(watch.take(false), []);
});

test("#111: only approvals count, not the other kinds of Needs You", () => {
  const watch = started();
  assert.equal(
    watch.receive([approval("r1", { kind: "review" }), approval("o1", { kind: "objection" })], START),
    false,
  );
  assert.deepEqual(watch.take(false), []);
});

test("#111: an approval decided before the notification is not shown", () => {
  const watch = started();
  assert.equal(watch.receive([approval("a1"), approval("a2")], START + 1000), true);
  // a1 was decided elsewhere, or answered by the host itself ("Allow for the session").
  assert.equal(watch.receive([approval("a2")], START + 1100), true);
  assert.deepEqual(ids(watch.take(false)), ["a2"]);
  watch.receive([approval("a2"), approval("a3")], START + 1200);
  assert.equal(watch.receive([], START + 1300), false);
  assert.deepEqual(watch.take(false), []);
});

test("#111: after a reconnect the waiting approvals are no news, also those that came meanwhile", () => {
  const watch = started(approval("a1"));
  watch.receive([approval("a1"), approval("a2")], START + 1000);
  watch.reset(); // before a2 was shown
  assert.deepEqual(watch.take(false), []);
  assert.equal(watch.receive([approval("a1"), approval("a2"), approval("a3")], START + 60_000), false);
  assert.deepEqual(watch.take(false), []);
  watch.receive([approval("a3"), approval("a4", { createdAt: later(61_000) })], START + 61_000);
  assert.deepEqual(ids(watch.take(false)), ["a4"]);
});

test("#111: a project opened later brings its old undecided approvals without a notification", () => {
  const watch = started();
  const old = approval("old", { createdAt: later(-60_000) });
  assert.equal(watch.receive([old], START + 500), false);
  assert.equal(watch.receive([old, approval("undated", { createdAt: undefined })], START + 600), true);
  assert.deepEqual(ids(watch.take(false)), ["undated"]);
});

test("#111: nothing is shown while the window has the focus, and nothing is made up for later", () => {
  const watch = started();
  watch.receive([approval("a1")], START + 1000);
  assert.deepEqual(watch.take(true), []);
  assert.deepEqual(watch.take(false), []);
  assert.equal(watch.receive([approval("a1")], START + 2000), false);
});

test("#111: after the unlocking, what the user was told about and still waits comes again", () => {
  const watch = started();
  const all = [approval("a1"), approval("a2"), approval("a3")];
  watch.receive(all.slice(0, 2), START + 1000);
  assert.deepEqual(ids(watch.take(false)), ["a1", "a2"]);
  watch.receive(all, START + 2000);
  watch.take(true); // a3 came while the user was looking
  assert.deepEqual(ids(watch.waitingTold()), ["a1", "a2"]);
  watch.receive(all.slice(1), START + 3000); // a1 is decided
  assert.equal(watch.tellAgain(), true);
  assert.deepEqual(ids(watch.take(false)), ["a2"]);
  // Nobody was told: nothing comes.
  watch.receive([approval("a3")], START + 4000);
  assert.equal(watch.tellAgain(), false);
});

test("#111: with the notifications turned off nothing is kept for later, also not for the unlocking", () => {
  const watch = started();
  const [a1, a2, a3, a4] = ["a1", "a2", "a3", "a4"].map(id => approval(id));
  watch.receive([a1!], START + 1000);
  assert.deepEqual(ids(watch.take(false)), ["a1"]);
  watch.receive([a1!, a2!], START + 2000);
  watch.forget(); // turned off, with a2 not told yet
  assert.equal(watch.tellAgain(), false);
  watch.receive([a1!, a2!, a3!], START + 3000);
  assert.deepEqual(ids(watch.take(true)), []);
  // Turned on again: only a new one is told.
  assert.equal(watch.receive([a1!, a2!, a3!], START + 4000), false);
  watch.receive([a1!, a2!, a3!, a4!], START + 5000);
  assert.deepEqual(ids(watch.take(false)), ["a4"]);
  assert.deepEqual(ids(watch.waitingTold()), ["a4"]);
});

const projects = [{ projectId: "p1", root: "C:\\work\\oscillator" }];

test("#111: a notification has what the card in the chat has, in EN and RU", () => {
  const item = approval("a1", {}, "Bash");
  item.payload.permissionMode = "supervised";
  const en = approvalNotices(t("en"), [item], [item], projects)!;
  assert.deepEqual(en, {
    notices: [
      {
        id: "p1::approval:a1",
        projectId: "p1",
        threadId: "thread-1",
        approvalId: "a1",
        title: "The agent asks for your approval",
        context: "oscillator · supervised",
        brief: "oscillator: run a command",
        tool: "Bash",
        summary: "rm -rf /secret/path",
        kind: null,
        whole: true,
      },
    ],
    others: null,
    locked: { title: "The agent asks for your approval", ids: ["p1::approval:a1"] },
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
  });
  const ru = approvalNotices(t("ru"), [item], [item], projects)!;
  assert.equal(ru.notices[0]!.title, "Агент просит вашего одобрения");
  assert.equal(ru.notices[0]!.brief, "oscillator: выполнить команду");
  assert.deepEqual(
    [ru.labels["allow-once"], ru.labels["allow-session"], ru.labels.deny],
    ["Один раз", "На сессию", "Отклонить"],
  );
  assert.equal(approvalNotices(t("en"), [], [item], projects), null);
  // The desktop side takes what this side makes.
  for (const request of [en, ru]) assert.deepEqual(parseApprovalNotices(request), request);
});

test("#111: the kind that the agent states, in EN and RU, and no unknown one", () => {
  const notice = (locale: "en" | "ru", toolName: string, toolKind?: unknown) => {
    const item = approval("a1", {}, toolName);
    item.payload.toolKind = toolKind;
    const { kind, brief } = parseApprovalNotices(approvalNotices(t(locale), [item], [item], projects)).notices[0]!;
    return [kind, brief];
  };
  const TITLE = "python fit.py /secret/path";
  assert.deepEqual(notice("en", TITLE, "execute"), [
    "Type, as the agent states it: command",
    "oscillator: run a command",
  ]);
  assert.deepEqual(notice("ru", TITLE, "delete"), ["Тип, по словам агента: удаление", "oscillator: изменить файлы"]);
  assert.deepEqual(notice("en", TITLE), [null, "oscillator: use a tool"]);
  for (const unknown of ["rm -rf /", "constructor", "EXECUTE", 7, null, { toString: () => "execute" }]) {
    assert.deepEqual(notice("en", TITLE, unknown), [null, "oscillator: use a tool"]);
  }
});

test("#111: each request has its own notification; of more than three the rest share one", () => {
  const items = ["a1", "a2", "a3", "a4", "a5"].map(x => approval(x));
  const three = approvalNotices(t("en"), items.slice(0, 3), items, projects)!;
  assert.equal(three.notices.length, 3);
  assert.equal(three.others, null);
  const five = approvalNotices(t("en"), items, items, projects)!;
  assert.deepEqual(
    five.notices.map(n => n.approvalId),
    ["a1", "a2", "a3"],
  );
  assert.deepEqual(five.others, {
    title: "And 2 more approval requests",
    body: "All of them are in Needs You.",
    ids: ["p1::approval:a4", "p1::approval:a5"],
  });
  assert.deepEqual(five.locked, { title: "New approval requests: 5", ids: items.map(i => i.id) });
  assert.equal(approvalNotices(t("ru"), items, items, projects)!.others!.title, "И ещё запросов на одобрение: 2");
});

test("#111: very long names and texts stay within what the desktop side takes", () => {
  const item = approval("a1", { projectRoot: `/w/${"p".repeat(300)}` }, "T".repeat(9000));
  item.payload.scopeSummary = "s".repeat(100_000);
  item.payload.permissionMode = "supervised";
  const [notice] = parseApprovalNotices(approvalNotices(t("en"), [item], [item], [])).notices;
  assert.equal(notice!.context, "p".repeat(39) + "… · supervised");
  assert.equal(notice!.summary.length, 2000);
});

test("a notification says that it does not show the permissions that an agent asks for", () => {
  const item = approval("a1", {}, "permissions");
  const whole = () => approvalNotices(t("en"), [item], [item], projects)!.notices[0]!.whole;
  assert.equal(whole(), true);
  item.payload.permissions = [{ access: "network" }];
  assert.equal(whole(), false);
  // Nor the environment: the notification has no place for it, and nothing can be allowed there.
  item.payload.environment = "gpu-box";
  assert.equal(whole(), false);
  assert.doesNotMatch(JSON.stringify(approvalNotices(t("en"), [item], [item], projects)), /gpu-box/);
});

test("a command can be allowed in a notification only if nothing is to be said about its environment", () => {
  const made = (environment: Record<string, unknown>) => {
    const item = approval("a1");
    Object.assign(item.payload, environment);
    return approvalNotices(t("en"), [item], [item], projects)!;
  };
  // An older journal, and an agent that names none, say nothing about it.
  for (const said of [{}, { environment: "local" }]) assert.equal(made(said).notices[0]!.whole, true);
  for (const environment of ["gpu-box", "Local", "local ", null, "", 7]) {
    const notices = made({ environment });
    assert.equal(notices.notices[0]!.whole, false, String(environment));
    assert.doesNotMatch(JSON.stringify(notices), /environment|gpu-box/i);
  }
});

test("#111: a stated kind goes before the name, which then only tells a request for permissions", () => {
  const cases = [
    ["Bash", "execute", "run a command"],
    ["Bash", "edit", "change files"],
    ["Write", "execute", "run a command"],
    ["make clean", "delete", "change files"],
    ["make clean", "move", "change files"],
    ["Bash", "read", "use a tool"],
    ["Write", "other", "use a tool"],
    ["permissions", "other", "get additional permissions"],
    ["permissions", "execute", "run a command"],
  ] as const;
  for (const [name, kind, text] of cases) assert.equal(approvalKind(t("en"), name, kind), text, `${name} ${kind}`);
});

test("#111: kinds are matched by the whole tool name", () => {
  const kinds = [
    "Bash",
    "execute",
    "fileChange",
    "Write",
    "permissions",
    "write /etc/passwd",
    "constructor",
    undefined,
  ];
  assert.deepEqual(
    kinds.map(k => approvalKind(t("en"), k)),
    [
      "run a command",
      "run a command",
      "change files",
      "change files",
      "get additional permissions",
      "use a tool",
      "use a tool",
      "use a tool",
    ],
  );
});

test("#111: the title counts the waiting approvals and goes back", () => {
  for (const locale of ["en", "ru"] as const) {
    assert.equal(windowTitle(t(locale), 2), "(2) ADEPT Science");
    assert.equal(windowTitle(t(locale), 0), "ADEPT Science");
  }
});
