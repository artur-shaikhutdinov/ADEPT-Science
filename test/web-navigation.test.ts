import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { createNavigationCommands } from "../apps/web/src/lib/navigationCommands.ts";
import { selection, useNavigation } from "../apps/web/src/store/navigation.ts";
import { loadProjectList, useProjectList } from "../apps/web/src/store/projectList.ts";
import { app, data, fakeHost, openTwoProjects, settled } from "./web-command-fixture.ts";

// The inspector with Back and Forward, without React (R4, #64).

const view = () => useNavigation.getState();
const results = (projectId: string) => ({ projectId, attempts: [] }) as never;

beforeEach(() => {
  openTwoProjects();
  useNavigation.setState(useNavigation.getInitialState(), true);
  useProjectList.setState({ projects: ["A", "B"].map(projectId => ({ projectId })) as never });
  selection.back(() => false);
  selection.forward(() => false);
  selection.select({
    projectId: "A",
    threadId: null,
    objectKind: "thread",
    objectId: "root",
    inspectorTab: "evidence",
  });
  selection.back(() => false);
  app().setInspectorTab("evidence");
  app().setRightRailOpen(false);
});

function theWindow() {
  const host = fakeHost();
  const page = { top: 0, wide: 1400, calls: [] as string[] };
  const opened: { projectId: string; ready: (loaded?: boolean) => void }[] = [];
  const navigation = createNavigationCommands({
    dispatch: host.dispatch,
    openProject: projectId => {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      const ready = (loaded = true) => {
        data().openProject(projectId);
        resolve(loaded);
      };
      opened.push({ projectId, ready });
      return promise;
    },
    page: {
      scrollTop: () => page.top,
      scrollTo: top => void page.calls.push(`scroll to ${top}`),
      focus: testId => void page.calls.push(`focus ${testId}`),
      width: () => page.wide,
    },
  });
  /** The host answers the last request for an attempt. */
  const evidence = async (attemptId: string, projectId = "A") => {
    const asked = await host.next("graph.evidence.get");
    assert.deepEqual([asked.params, asked.meta.projectId], [{ attemptId }, projectId]);
    asked.ok({ of: attemptId });
    await settled();
  };
  return { host, page, opened, navigation, evidence };
}

test("an attempt is shown at the top of the inspector, and is a step in the history", async () => {
  const { navigation, page, evidence } = theWindow();
  void navigation.loadEvidence("A", "R1");
  assert.deepEqual([data().of("A").selectedAttemptId, app().rightRailOpen], ["R1", true]);
  await evidence("R1");
  assert.deepEqual(data().of("A").evidence, { of: "R1" });
  assert.deepEqual(page.calls, ["scroll to 0"]);
  const { projectId, threadId, objectKind, objectId } = selection.getCurrent()!;
  assert.deepEqual([projectId, threadId, objectKind, objectId], ["A", "chat of A", "attempt", "R1"]);
  assert.equal(selection.canBack(), true);
});

test("an attempt of a project that is no longer open is not shown", async () => {
  const { navigation, host } = theWindow();
  await navigation.loadEvidence("B", "R1");
  await navigation.loadEvidence(null, "R1");
  assert.deepEqual([host.sent.length, data().of("B").selectedAttemptId], [0, null]);
  assert.equal(selection.getCurrent()!.objectKind, "thread");
});

test("Back brings the view of the step before, Forward the one after it", async () => {
  const { navigation, page, evidence } = theWindow();
  void navigation.loadEvidence("A", "R1");
  await evidence("R1");
  navigation.adjust({ filter: "osc", graphDepth: 3, focusedNodeId: "n1" });
  selection.updateCurrent({ scrollPosition: 40, focusTestId: "row-R1" });
  navigation.selectTab("graph");
  navigation.adjust({ filter: "", graphDepth: 1, focusedNodeId: "n2", graphFullscreen: true });
  page.calls = [];
  const { version, scienceEpoch } = view();

  navigation.back();
  await evidence("R1");
  assert.equal(app().inspectorTab, "evidence");
  assert.deepEqual([view().filter, view().graphDepth, view().focusedNodeId], ["osc", 3, "n1"]);
  assert.equal(view().graphFullscreen, false);
  assert.deepEqual(page.calls, ["scroll to 40", "focus row-R1"]);
  assert.deepEqual([view().version, view().scienceEpoch], [version + 1, scienceEpoch + 1]);
  assert.equal(view().deskRestore!.target, selection.getCurrent());

  navigation.forward();
  await evidence("R1");
  assert.equal(app().inspectorTab, "graph");
  assert.deepEqual([view().filter, view().graphDepth, view().focusedNodeId], ["", 1, "n2"]);
  assert.equal(view().graphFullscreen, true);
});

test("Back opens the project of the step first, unless the user goes elsewhere meanwhile", async () => {
  const { navigation, opened, evidence, host } = theWindow();
  void navigation.loadEvidence("A", "R1");
  await evidence("R1");
  data().openProject("B");
  navigation.selectTab("notebook");

  navigation.back();
  assert.deepEqual(app().inspectorTab, "notebook");
  assert.equal(opened[0].projectId, "A");
  opened[0].ready();
  await evidence("R1");
  assert.equal(app().inspectorTab, "evidence");

  navigation.forward();
  assert.equal(opened[1].projectId, "B");
  opened[1].ready();
  data().openProject("A");
  await settled();
  assert.deepEqual([app().inspectorTab, host.sent.length], ["evidence", 0]);
});

test("Back shows nothing of a project that cannot be opened (#206)", async () => {
  const { navigation, opened, evidence, host } = theWindow();
  void navigation.loadEvidence("A", "R1");
  await evidence("R1");
  data().openProject("B");
  navigation.selectTab("notebook");
  navigation.back();
  opened[0].ready(false);
  await settled();
  assert.deepEqual([app().inspectorTab, host.sent.length], ["notebook", 0]);
});

for (const [where, go, calls] of [
  [
    "another project",
    () => {
      data().openProject("B");
      selection.invalidateProject("B");
    },
    [],
  ],
  ["another attempt", w => void w.navigation.loadEvidence("A", "R3"), []],
  ["nothing else", () => {}, ["scroll to 40", "focus row-R1"]],
] as [string, (w: ReturnType<typeof theWindow>) => void, string[]][]) {
  const does = calls.length ? "scrolls and focuses" : "leaves the scroll position and the focus";
  test(`Back ${does} if the user has opened ${where} while the attempt was read`, async () => {
    const w = theWindow();
    void w.navigation.loadEvidence("A", "R1");
    await w.evidence("R1");
    selection.updateCurrent({ scrollPosition: 40, focusTestId: "row-R1" });
    void w.navigation.loadEvidence("A", "R2");
    await w.evidence("R2");
    w.page.calls = [];
    w.navigation.back();
    const asked = await w.host.next("graph.evidence.get");
    go(w);
    asked.ok({ of: "R1" });
    await settled();
    assert.deepEqual(w.page.calls, calls);
  });
}

test("Back and Forward pass over projects that are closed", async () => {
  const { navigation, opened, evidence } = theWindow();
  void navigation.loadEvidence("A", "R1");
  await evidence("R1");
  data().openProject("B");
  navigation.selectTab("graph");
  data().openProject("A");
  navigation.selectTab("notebook");
  useProjectList.setState({ projects: [{ projectId: "A" }] as never });
  navigation.back();
  await evidence("R1");
  assert.deepEqual([opened.length, app().inspectorTab], [0, "evidence"]);
  navigation.forward();
  await settled();
  assert.deepEqual([opened.length, app().inspectorTab], [0, "notebook"]);

  // The step to go forward to is in B, which is closed after the user has come back from it.
  selection.select({ ...selection.getCurrent()!, projectId: "B" });
  navigation.back();
  await settled();
  navigation.forward();
  await settled();
  assert.deepEqual([opened.length, selection.getCurrent()?.projectId], [0, "A"]);
});

test("a step in the workspace opens the inspector only where there is room for it", async () => {
  for (const [wide, open] of [
    [1024, false],
    [1280, true],
  ] as const) {
    const { navigation, page, host } = theWindow();
    page.wide = wide;
    const tab = { key: "t" } as never;
    selection.select({ ...selection.getCurrent()!, objectId: `R${wide}`, objectKind: "attempt", workspaceTab: tab });
    navigation.selectTab("graph");
    app().setRightRailOpen(!open);
    navigation.back();
    await settled();
    assert.deepEqual([app().rightRailOpen, host.sent.length], [open, 0]);
  }
});

test("an attempt chosen in the full-screen graph: Back is the full screen again, Forward is not", async () => {
  const { navigation, page, evidence } = theWindow();
  data().change("A", { graph: results("A"), selectedAttemptId: "R1" });
  navigation.selectTab("graph");
  navigation.adjust({ graphFullscreen: true });
  page.top = 70;
  navigation.selectAttemptFromGraph("R2");
  assert.equal(view().graphFullscreen, false);
  await evidence("R2");
  navigation.back();
  await evidence("R1");
  assert.deepEqual([view().graphFullscreen, app().inspectorTab, page.calls.at(-1)], [true, "graph", "scroll to 70"]);
  navigation.forward();
  await evidence("R2");
  assert.equal(view().graphFullscreen, false);
});

test("a graph that is still of the project before chooses nothing", async () => {
  const { navigation, host } = theWindow();
  data().change("A", { graph: results("A") });
  data().openProject("B");
  useNavigation.setState({ graphFullscreen: true });
  navigation.selectAttemptFromGraph("R1");
  await settled();
  assert.deepEqual([host.sent.length, data().of("B").selectedAttemptId, view().graphFullscreen], [0, null, true]);
});

test("another part of the graph is a step, a depth is not", () => {
  const { navigation } = theWindow();
  navigation.selectTab("graph");
  const { version } = view();
  navigation.adjust({ graphDepth: 3 });
  assert.equal(view().version, version);
  navigation.showGraphView({ mode: "focus", rootId: "n1" } as never);
  assert.equal(view().version, version + 1);
  const { graphView, graphDepth, inspectorTab } = selection.getCurrent()!;
  assert.deepEqual([graphView, graphDepth, inspectorTab], [{ mode: "focus", rootId: "n1" }, 3, "graph"]);
  data().openProject("B");
  navigation.showGraphView(undefined);
  assert.deepEqual([view().graphView, view().version], [undefined, version + 1]);
});

test("what is compared goes into the history, but not while the list is of the project before", async () => {
  const { navigation, evidence } = theWindow();
  data().change("A", { summary: results("A"), graph: results("A") });
  navigation.compare({ leftId: "R1" });
  void navigation.loadEvidence("A", "R1");
  await evidence("R1");
  assert.equal(selection.getCurrent()!.compare, undefined, "one alone is no comparison");
  navigation.compare({ rightId: "R2" });
  assert.equal(selection.getCurrent()!.compare?.rightAttemptId, "R2");
  navigation.setCompareMode("side-by-side");
  const compare = { leftAttemptId: "R1", rightAttemptId: "R2", mode: "side-by-side" };
  assert.deepEqual(selection.getCurrent()!.compare, compare);
  void navigation.loadEvidence("A", "R3");
  await evidence("R3");
  navigation.compare({ leftId: "R3", rightId: "R4" });
  navigation.setCompareMode("overlay");
  navigation.back();
  await settled();
  const { leftId, rightId } = data().of("A").compared;
  assert.deepEqual([leftId, rightId, view().compareMode], ["R1", "R2", "side-by-side"]);

  data().openProject("B");
  navigation.compare({ leftId: "R9" });
  assert.equal(data().of("B").compared.leftId, "");
  assert.deepEqual(selection.getCurrent()!.compare, compare);
});

test("an older list of projects does not replace a newer one", async () => {
  const host = fakeHost();
  const lists = [loadProjectList(host.client), loadProjectList(host.client)];
  const [older, newer] = host.sent;
  const list = (projectId: string) => ({ projects: [{ projectId }], recent: [], restore: { at: null, skipped: [] } });
  newer.ok(list("new"));
  await settled();
  older.ok(list("old"));
  assert.equal((await lists[0]).projects[0].projectId, "old");
  await lists[1];
  assert.equal(useProjectList.getState().projects[0].projectId, "new");
});
