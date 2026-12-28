import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { InboxItem } from "../packages/contracts/src/browser.ts";
import { layoutOf } from "../apps/web/src/lib/layout.ts";
import { createNeedsYouCommands } from "../apps/web/src/lib/needsYouCommands.ts";
import { useBanners } from "../apps/web/src/store/banners.ts";
import { useDecidingApprovals } from "../apps/web/src/store/decidingApprovals.ts";
import { selection, useNavigation } from "../apps/web/src/store/navigation.ts";
import { app, data, fakeHost, openTwoProjects, settled, text } from "./web-command-fixture.ts";

// What waits for the user, without React (R4, #64).

const deciding = () => [...useDecidingApprovals.getState().keys];
const alert = () => useBanners.getState().alert;

beforeEach(() => {
  openTwoProjects();
  useNavigation.setState(useNavigation.getInitialState(), true);
  useDecidingApprovals.setState({ keys: new Set() });
  useBanners.setState(useBanners.getInitialState(), true);
  app().setViewMode("workspace");
  app().setInspectorTab("evidence");
  app().setLeftRailOpen(true);
  app().setRightRailOpen(true);
});

function theWindow({ width = 1400, connected = true } = {}) {
  const host = fakeHost();
  const calls: string[] = [];
  const opens: { projectId: string; ready: (loaded?: boolean) => void }[] = [];
  const open = (projectId: string) => {
    const { promise, resolve } = Promise.withResolvers<boolean>();
    const ready = (loaded = true) => {
      data().openProject(projectId);
      resolve(loaded);
    };
    opens.push({ projectId, ready });
    return promise;
  };
  const needsYou = createNeedsYouCommands({
    dispatch: host.dispatch,
    client: () => (connected ? host.client : null),
    t: text,
    navigation: { loadEvidence: async (projectId, attempt) => void calls.push(`evidence ${projectId} ${attempt}`) },
    openProject: open,
    selectProject: open,
    refreshInbox: async () => void calls.push("inbox"),
    refreshApprovals: async projectId => void calls.push(`approvals ${projectId}`),
    layout: () => layoutOf(width, 800, app().rightRailOpen),
    revealApproval: () => void calls.push("reveal"),
    decisionFailed: () => void calls.push("window to the front"),
  });
  /** The host answers with these projects. */
  const listed = async (...ids: string[]) =>
    (await host.next("host.projects.list")).ok({ projects: ids.map(projectId => ({ projectId })) });
  return { host, calls, opens, needsYou, listed };
}

test("an approval is decided once, and is busy until Needs You is read again", async () => {
  const { host, calls, needsYou } = theWindow();
  const first = needsYou.decide("B", "ap", "allow_once" as never, "why");
  assert.equal(await needsYou.decide("B", "ap", "reject_once" as never), null);
  assert.deepEqual(deciding(), ["B::ap"]);
  void needsYou.decide("A", "ap", "reject_once" as never);
  const { params, meta, ok } = await host.next("harness.approval.decide");
  assert.deepEqual([params, meta.projectId], [{ approvalId: "ap", decision: "allow_once", reason: "why" }, "B"]);
  const other = await host.next("harness.approval.decide");
  assert.deepEqual([other.params, other.meta.projectId], [{ approvalId: "ap", decision: "reject_once" }, "A"]);
  ok({});
  assert.equal(await first, null);
  await settled();
  assert.deepEqual([deciding(), calls], [["A::ap"], ["inbox", "approvals B"]]);
});

test("a decision that is refused, or cannot be sent, says so", async () => {
  const offline = theWindow({ connected: false });
  assert.equal(await offline.needsYou.decide("A", "ap", "allow_once" as never), "approval.notSent");
  assert.deepEqual(deciding(), []);
  const { host, needsYou } = theWindow();
  const failed = needsYou.decide("A", "ap", "allow_once" as never);
  (await host.next("harness.approval.decide")).fail(new Error("too late"));
  assert.equal(await failed, "too late");
  assert.deepEqual(host.errors, [["too late", "A"]]);
  await settled();
  assert.deepEqual(deciding(), []);
});

test("a click on a notification shows the chat, whatever the window was showing", async () => {
  const { calls, opens, needsYou } = theWindow();
  app().setViewMode("settings");
  useNavigation.setState({ graphFullscreen: true });
  await needsYou.openApproval({ projectId: "A", threadId: "other" });
  assert.deepEqual([app().viewMode, useNavigation.getState().graphFullscreen], ["workspace", false]);
  assert.equal(app().getSlice("A").activeThreadId, "other");
  assert.deepEqual([opens.length, calls], [0, ["approvals A", "reveal"]]);
  const { deskRestore } = useNavigation.getState();
  assert.deepEqual([deskRestore?.target, deskRestore?.keepThread], [selection.getCurrent(), true]);
  assert.deepEqual([app().leftRailOpen, app().rightRailOpen], [true, true]);
});

test("in a small window the panels do not cover the approval", async () => {
  const { needsYou } = theWindow({ width: 900 });
  await needsYou.openApproval({ projectId: "A", threadId: "other" });
  assert.deepEqual([app().leftRailOpen, app().rightRailOpen], [false, false]);
});

test("a request without a chat, or without a project, is shown in Needs You", async () => {
  const { calls, needsYou } = theWindow({ width: 900 });
  for (const target of [null, { projectId: "A", threadId: null }]) {
    app().setLeftRailOpen(false);
    await needsYou.openApproval(target);
    assert.equal(app().leftRailOpen, true);
  }
  assert.deepEqual(calls, []);
});

test("the project of the notification is opened first, if the host still has it", async () => {
  const { calls, opens, needsYou, listed } = theWindow();
  const gone = needsYou.openApproval({ projectId: "B", threadId: "other" });
  await listed("A");
  await gone;
  assert.equal(opens.length, 0);

  const done = needsYou.openApproval({ projectId: "B", threadId: "other" });
  await listed("A", "B");
  await settled();
  assert.equal(opens[0].projectId, "B");
  opens[0].ready();
  await done;
  assert.equal(app().getSlice("B").activeThreadId, "other");
  assert.deepEqual(calls, ["approvals B", "reveal"]);
});

test("nothing changes if the user goes elsewhere while the project of the notification is loading", async () => {
  const { calls, opens, needsYou, listed } = theWindow();
  const done = needsYou.openApproval({ projectId: "B", threadId: "other" });
  await listed("A", "B");
  await settled();
  opens[0].ready();
  data().openProject("A");
  await done;
  assert.deepEqual([calls, app().getSlice("B").activeThreadId], [[], "chat of B"]);
  assert.equal(useNavigation.getState().deskRestore, null);
});

test("a decision from a notification that did not go through is shown with its chat", async () => {
  const { host, calls, needsYou } = theWindow();
  const click = { projectId: "A", threadId: "other", approvalId: "ap", decision: "allow_once", reason: null } as never;
  const good = needsYou.decideFromNotice(click);
  (await host.next("harness.approval.decide")).ok({});
  await good;
  assert.equal(app().getSlice("A").activeThreadId, "chat of A");
  await settled();
  const bad = needsYou.decideFromNotice(click);
  (await host.next("harness.approval.decide")).fail(new Error("too late"));
  await bad;
  assert.ok(calls.includes("window to the front"));
  assert.equal(app().getSlice("A").activeThreadId, "other");
  assert.deepEqual(alert(), { projectId: null, text: "too late" });
});

test("something in Needs You is shown in its project, where it can be decided", async () => {
  const { calls, opens, needsYou } = theWindow();
  const item = (more: Partial<InboxItem>) => ({ projectId: "A", kind: "review", ...more }) as InboxItem;
  app().setRightRailOpen(false);
  await needsYou.inspect(item({ targetAttemptId: "R1" }));
  assert.deepEqual([calls.splice(0), app().inspectorTab, app().rightRailOpen], [["evidence A R1"], "evidence", true]);

  await needsYou.inspect(item({ kind: "objection", targetAttemptId: "R2" }));
  assert.deepEqual([calls, app().inspectorTab, data().of("A").selectedAttemptId], [[], "graph", "R2"]);

  const paper = item({ kind: "manuscript", targetTab: "manuscript" });
  await needsYou.inspect(paper);
  assert.equal(useNavigation.getState().paperTask, paper);

  const plan = needsYou.inspect(item({ projectId: "B", kind: "plan", targetThreadId: "other" }));
  opens[0].ready();
  await plan;
  assert.deepEqual([app().getSlice("B").activeThreadId, app().inspectorTab], ["other", "manuscript"]);

  const late = needsYou.inspect(item({ projectId: "A", targetAttemptId: "R3" }));
  opens[1].ready();
  data().openProject("B");
  await late;
  assert.deepEqual([calls, data().of("A").selectedAttemptId], [[], null]);

  app().setInspectorTab("diff");
  const failed = needsYou.inspect(item({ projectId: "A", targetAttemptId: "R3" }));
  opens[2].ready(false);
  await failed;
  assert.deepEqual([calls, app().inspectorTab], [[], "diff"], "nothing of a project that cannot be opened (#206)");
});

test("the panels cover the canvas only in a window that is too small for them", () => {
  const overlays = (width: number, rightRailOpen: boolean) => {
    const { isNarrow, leftIsOverlay, rightIsOverlay } = layoutOf(width, 800, rightRailOpen);
    return [isNarrow, leftIsOverlay, rightIsOverlay];
  };
  assert.deepEqual(overlays(999, false), [true, true, true]);
  assert.deepEqual(overlays(1000, false), [false, false, false]);
  assert.deepEqual(overlays(1000, true), [false, true, false]);
  assert.deepEqual(overlays(1279, true), [false, true, false]);
  assert.deepEqual(overlays(1280, true), [false, false, false]);
  assert.deepEqual([layoutOf(1280, 649, true).isShort, layoutOf(1280, 650, true).isShort], [true, false]);
});
