import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { InboxItem } from "../packages/contracts/src/browser.ts";
import { approvalKind, approvalNotice, ApprovalWatch, windowTitle } from "../apps/web/src/lib/approvalNotice.ts";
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

test("#111: one notification names the project and the kind of request, never the content, in EN and RU", () => {
  const projects = [{ projectId: "p1", root: "C:\\work\\oscillator" }];
  const en = approvalNotice(t("en"), [approval("a1")], projects);
  assert.deepEqual(en, {
    title: "The agent asks for your approval",
    body: "oscillator: run a command",
    projectId: "p1",
    threadId: "thread-1",
  });
  const ru = approvalNotice(t("ru"), [approval("a1", { targetThreadId: undefined })], projects);
  assert.deepEqual(ru, {
    title: "Агент просит вашего одобрения",
    body: "oscillator: выполнить команду",
    projectId: "p1",
    threadId: null,
  });
  assert.equal(approvalNotice(t("en"), [], projects), null);
  // An ACP agent's own title is the tool name. It can hold the command, so it is not repeated.
  const titled = approvalNotice(t("en"), [approval("a1", {}, "bash rm -rf /secret/path")], projects)!;
  assert.equal(titled.body, "oscillator: use a tool");
});

test("#111: several at once share one notification, which opens the first of them", () => {
  const other = { projectId: "p2", projectRoot: "/home/u/pendulum", targetThreadId: "thread-2" };
  const items = [
    approval("a1"),
    approval("a2"),
    approval("a3", {}, "fileChange"),
    approval("b1", { ...other, id: "p2::approval:b1" }),
  ];
  const notice = approvalNotice(t("en"), items, [])!;
  assert.equal(notice.title, "New approval requests: 4");
  assert.equal(notice.body, "oscillator: run a command, change files\npendulum: run a command");
  assert.deepEqual([notice.projectId, notice.threadId], ["p1", "thread-1"]);
  assert.equal(approvalNotice(t("ru"), items, [])!.title, "Новые запросы на одобрение: 4");

  const many = ["a", "b", "c", "d", "e"].map(p => approval(p, { projectRoot: `/w/${p.repeat(300)}` }));
  const lines = approvalNotice(t("ru"), many, [])!.body.split("\n");
  assert.equal(lines.length, 4);
  assert.equal(lines[3], "…");
  assert.ok(lines[0].startsWith("a".repeat(59) + "…: "), lines[0]);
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
