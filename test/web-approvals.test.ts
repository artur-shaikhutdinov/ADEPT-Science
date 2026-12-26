import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ApprovalHistoryItem, InboxItem, ThreadMessageItem } from "../packages/contracts/src/browser.ts";
import {
  environmentToShow,
  foldApprovals,
  inboxApprovalId,
  permissionText,
  placeApprovals,
  threadApprovals,
  toolKindText,
  visibleText,
} from "../apps/web/src/lib/approvals.ts";
import type { Translate } from "../apps/web/src/i18n/index.ts";

const history = (over: Partial<ApprovalHistoryItem> & { approvalId: string }): ApprovalHistoryItem => ({
  sessionId: "s1",
  turnId: "t1",
  threadId: "th1",
  toolName: "Write",
  summary: "artifact.txt",
  permissionMode: "supervised",
  requestedAt: "2026-12-21T10:00:00.000Z",
  ...over,
});

const inboxApproval = (approvalId: string, over: Partial<InboxItem> = {}, payload: Record<string, unknown> = {}) =>
  ({
    id: `p1::approval:${approvalId}`,
    kind: "approval",
    projectId: "p1",
    projectRoot: "/p1",
    summary: "Write: artifact.txt",
    createdAt: "2026-12-21T10:00:00.000Z",
    payload: {
      approvalId,
      sessionId: "s1",
      turnId: "t1",
      toolName: "Write",
      scopeSummary: "artifact.txt",
      permissionMode: "supervised",
      threadId: "th1",
      ...payload,
    },
    ...over,
  }) as InboxItem;

test("UX-02: Needs You decides what is pending; the journal gives the decided records", () => {
  const views = threadApprovals(
    [
      history({ approvalId: "a1", decision: "deny", decidedBy: "alice", decidedAt: "2026-12-21T10:01:00.000Z" }),
      history({ approvalId: "a0", decision: "allow-session", narrowedBy: "plan-gate" }),
      history({ approvalId: "a2" }), // pending in the journal and in Needs You
      history({ approvalId: "a3" }), // pending in the journal, already gone from Needs You
    ],
    [
      inboxApproval("a2"),
      inboxApproval("a4", {}, { turnId: "t2" }), // not in the history yet
      inboxApproval("x1", { projectId: "p2" }), // another project
      inboxApproval("x2", {}, { threadId: "th2" }), // another thread
      { ...inboxApproval("x3"), kind: "objection" } as InboxItem,
    ],
    "p1",
    "th1",
  );
  assert.deepEqual(
    views.map(v => [v.approvalId, v.pending, v.decision ?? null]),
    [
      ["a1", false, "deny"],
      ["a0", false, "allow-session"],
      ["a2", true, null],
      ["a4", true, null],
    ],
  );
  assert.equal(views[0].decidedBy, "alice");
  assert.deepEqual([views[0].narrowedBy, views[1].narrowedBy], [undefined, "plan-gate"]);
  assert.equal(views[3].turnId, "t2");
  assert.equal(views[3].summary, "artifact.txt");
  assert.equal(views[3].toolName, "Write");
});

test("UX-02: a decided approval wins over a stale Needs You entry", () => {
  const views = threadApprovals(
    [history({ approvalId: "a1", decision: "allow-once" })],
    [inboxApproval("a1")],
    "p1",
    "th1",
  );
  assert.deepEqual(
    views.map(v => [v.approvalId, v.pending]),
    [["a1", false]],
  );
});

test("the permissions that an agent asks for reach the card, waiting or decided", () => {
  const permissions = [{ access: "network" as const }, { access: "write" as const, path: "/data" }];
  const environment = "gpu-box";
  const views = threadApprovals(
    [
      history({ approvalId: "a1", permissions, environment, decision: "allow-once" }),
      history({ approvalId: "a2", permissions, environment }),
      history({ approvalId: "a4" }),
    ],
    [
      inboxApproval("a2", {}, { permissions }),
      inboxApproval("a3", {}, { permissions, environment }),
      inboxApproval("a4", {}, { permissions: "all" }),
    ],
    "p1",
    "th1",
  );
  assert.deepEqual(
    views.map(v => [v.approvalId, v.permissions, v.environment]),
    [
      ["a1", permissions, environment],
      ["a2", permissions, environment],
      ["a4", undefined, undefined],
      ["a3", permissions, environment],
    ],
  );
  const texts = ["en", "ru"].map(locale => {
    const catalog = JSON.parse(fs.readFileSync(path.resolve(`apps/web/src/i18n/${locale}.json`), "utf8"));
    return (["network", "read", "write"] as const).map(access => permissionText(key => catalog[key], access));
  });
  assert.deepEqual(texts, [
    ["network access", "reading", "reading and writing"],
    ["доступ к сети", "чтение", "чтение и запись"],
  ]);
});

test("automatic answers in a row are one entry, and nothing else is ever in it", () => {
  const auto = { decision: "allow-session", automatic: "session" } as const;
  const runs = (list: Array<Partial<ApprovalHistoryItem>>, waiting: string[] = []) => {
    const items = list.map((over, i) => history({ approvalId: `a${i}`, ...over }));
    const inbox = waiting.map(id => inboxApproval(id));
    return foldApprovals(threadApprovals(items, inbox, "p1", "th1")).map(run => run.map(a => a.approvalId).join());
  };
  assert.deepEqual(runs([]), []);
  assert.deepEqual(runs([auto]), ["a0"]);
  assert.deepEqual(runs([{ decision: "allow-session" }, auto, auto, auto]), ["a0", "a1,a2,a3"]);
  // What the user decided, with the words of the host as the reason, too; and an older journal, which does not say who did.
  for (const own of [
    { decision: "allow-session", reason: "Session-wide approval active" },
    { decision: "allow-once" },
    { decision: "deny" },
    { decision: "revoked" },
    // No journal has these. They must not be hidden either.
    { decision: "deny", automatic: "session" },
    { decision: "revoked", automatic: "full" },
  ] as const) {
    assert.deepEqual(runs([auto, auto, own, own, auto, auto]), ["a0,a1", "a2", "a3", "a4,a5"], JSON.stringify(own));
  }
  // A request that waits, for example one that the Plan Gate holds.
  assert.deepEqual(runs([auto, auto, { summary: "[Plan Gate] make" }, auto, auto], ["a2"]), ["a0,a1", "a2", "a3,a4"]);
  // Another reason of the host, and another turn (they can be together after the last card).
  const full = { decision: "allow-session", automatic: "full" } as const;
  assert.deepEqual(runs([full, full, auto, auto]), ["a0,a1", "a2,a3"]);
  assert.deepEqual(runs([auto, auto, { ...auto, turnId: "t2" }, { ...auto, turnId: "t2" }]), ["a0,a1", "a2,a3"]);
  // Growing: the entries before stay as they are, and each is still known by its first approval.
  assert.deepEqual(runs([auto, auto, { decision: "deny" }, auto, auto, auto]), ["a0,a1", "a2", "a3,a4,a5"]);
});

test("an environment is shown unless it is certainly the local one", () => {
  assert.equal(environmentToShow("local"), undefined);
  // An older journal and a command say nothing about it.
  assert.equal(environmentToShow(undefined), undefined);
  // The agent gave no name.
  assert.equal(environmentToShow(null), null);
  for (const name of ["gpu-box", "Local", " local", "local ", "l\u043Ecal"])
    assert.equal(environmentToShow(name), name);
  assert.equal(environmentToShow("local\u200B"), "local[U+200B]");
});

test("a path of an agent is shown with a mark for each character that is not seen or turns the text", () => {
  for (const path of ["C:\\data\\Показания 1", "/data/測定", "/a  b", "/donn\u0065\u0301es"]) {
    assert.equal(visibleText(path), path);
  }
  assert.equal(visibleText("/a\u202Etxt.b"), "/a[U+202E]txt.b");
  assert.equal(visibleText("/a\n/b\u200B\u00A0\u2800\uD800"), "/a[U+000A]/b[U+200B][U+00A0][U+2800][U+D800]");
  assert.equal(visibleText("\u{E0041}\u3164"), "[U+E0041][U+3164]");
});

test("UX-02: inboxApprovalId falls back to the item id", () => {
  assert.equal(inboxApprovalId(inboxApproval("a9")), "a9");
  const bare = { ...inboxApproval("a9"), payload: {} } as InboxItem;
  assert.equal(inboxApprovalId(bare), "a9");
});

test("UX-02: approvals go to the card of their turn, else to the running card, else after the last card", () => {
  const items: ThreadMessageItem[] = [
    { id: "u1", kind: "user", title: "", body: "first" },
    { id: "c1", kind: "assistant", title: "", body: "", status: "done", turnId: "t1" },
    { id: "u2", kind: "user", title: "", body: "second" },
    { id: "c2", kind: "assistant", title: "", body: "", status: "thinking" },
  ];
  const { byCard, unplaced } = placeApprovals(items, [
    { approvalId: "a1", turnId: "t1", toolName: "Write", summary: "", pending: false, decision: "deny" },
    { approvalId: "a2", turnId: "t2", toolName: "Write", summary: "", pending: true },
    { approvalId: "a3", turnId: "t0", toolName: "Write", summary: "", pending: false, decision: "allow-once" },
  ]);
  assert.deepEqual(
    byCard.get("c1")?.map(a => a.approvalId),
    ["a1"],
  );
  assert.deepEqual(
    byCard.get("c2")?.map(a => a.approvalId),
    ["a2"],
  );
  assert.deepEqual(
    unplaced.map(a => a.approvalId),
    ["a3"],
  );

  // The running card already belongs to another host turn: a pending approval of an unknown turn stays visible
  // after the last card instead of being attached to the wrong turn.
  const running: ThreadMessageItem[] = [
    { id: "c3", kind: "assistant", title: "", body: "", status: "streaming", turnId: "t3" },
  ];
  const placed = placeApprovals(running, [
    { approvalId: "a4", turnId: "t9", toolName: "Write", summary: "", pending: true },
  ]);
  assert.equal(placed.byCard.size, 0);
  assert.deepEqual(
    placed.unplaced.map(a => a.approvalId),
    ["a4"],
  );
});

test("the kind of a tool is shown as what the agent says, in EN and RU, and only if it is one of the protocol", () => {
  const t = (locale: string): Translate => {
    const texts = JSON.parse(fs.readFileSync(path.resolve(`apps/web/src/i18n/${locale}.json`), "utf8"));
    return (key, vars) => texts[key].replace("{kind}", String(vars?.kind));
  };
  assert.equal(toolKindText(t("en"), "execute"), "Type, as the agent states it: command");
  assert.equal(toolKindText(t("ru"), "edit"), "Тип, по словам агента: изменение файлов");
  for (const none of [undefined, null, "", "launch", "constructor", ["edit"]])
    assert.equal(toolKindText(t("en"), none), null);

  const views = threadApprovals(
    [
      history({ approvalId: "a1", toolKind: "execute" }),
      history({ approvalId: "a2", toolKind: "move", decision: "deny" }),
    ],
    [
      inboxApproval("a1"),
      inboxApproval("a3", {}, { toolKind: "read" }),
      inboxApproval("a4", {}, { toolKind: "launch" }),
    ],
    "p1",
    "th1",
  );
  assert.deepEqual(
    views.map(v => v.toolKind),
    ["execute", "move", "read", undefined],
  );
});
