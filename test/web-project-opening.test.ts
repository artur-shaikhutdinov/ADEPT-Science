import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { SAMPLE_PROGRESS_TOPIC, type HostRecentProject } from "../packages/contracts/src/browser.ts";
import { createDispatcher } from "../apps/web/src/lib/dispatcher.ts";
import { isRefusedProject, restoreSkipReason } from "../apps/web/src/lib/projectFailures.ts";
import { createProjectCommands } from "../apps/web/src/lib/projectOpening.ts";
import { useBanners } from "../apps/web/src/store/banners.ts";
import { selection, useNavigation } from "../apps/web/src/store/navigation.ts";
import { openProjectId, useProjectData } from "../apps/web/src/store/projectData.ts";
import { dismissRestoreNotice, loadProjectList, useProjectList } from "../apps/web/src/store/projectList.ts";
import { useAppStore } from "../apps/web/src/store/useAppStore.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";
import { app, chatsOf, data, itemsOf, settled, text } from "./web-command-fixture.ts";

// Projects and samples come into the window and go, without React (R4, #64).

const banners = () => useBanners.getState();
const opening = () => useProjectList.getState().sampleOpening;
const streams = (projectId: string) => app().getSlice(projectId).activeStreamIds;

beforeEach(() => {
  useProjectData.setState(useProjectData.getInitialState(), true);
  useNavigation.setState(useNavigation.getInitialState(), true);
  useProjectList.setState(useProjectList.getInitialState(), true);
  useAppStore.setState({ byProject: {}, inspectorTab: "evidence", rightRailOpen: false });
  useBanners.setState(useBanners.getInitialState(), true);
});

/** The host answers by itself, except the methods in `held`: those wait for `release`. */
function theWindow() {
  const log: string[] = [];
  const held = new Set<string>();
  const waiting: { method: string; params: any; go: (answer?: unknown) => void; fail: (e: Error) => void }[] = [];
  const answers: Record<string, (params: any, projectId: string) => unknown> = {
    "journal.subscribe": (_, id) => ({ streamId: `journal ${id}`, snapshot: { projectId: id, sequence: 3 } }),
    "harness.events.subscribe": (_, id) => ({ streamId: `events ${id}`, runningTurns: [] }),
    "harness.wire.subscribe": (_, id) => ({ streamId: `wire ${id}` }),
    "thread.list": (_, id) => ({ threads: [{ threadId: `chat of ${id}`, title: "", triage: "active", items: [] }] }),
    "host.projects.list": () => ({ projects: [{ projectId: "A" }, { projectId: "B" }], recent: [] }),
    "host.projects.open": ({ root }) => ({ projectId: root }),
    "host.projects.close": () => ({}),
    "host.sample.open": () => ({ projectId: "S" }),
    "journal.unsubscribe": () => ({}),
    "workspace.files.list": () => ({ files: [] }),
  };
  const request = (method: string, params: any = {}, meta?: { projectId: string }): Promise<any> => {
    log.push(`${method} ${meta?.projectId ?? params.root ?? params.projectId ?? params.kind ?? ""}`.trim());
    const answer = () => answers[method]?.(params, meta?.projectId as string) ?? null;
    if (!held.has(method)) return Promise.resolve(answer());
    return new Promise((resolve, fail) => {
      waiting.push({ method, params, go: (a = answer()) => resolve(a), fail });
    });
  };
  const listeners = new Set<(frame: any) => void>();
  const client = {
    request,
    onEvent: (listener: (frame: any) => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  } as never;
  const dispatcher = createDispatcher({
    client: () => client,
    openProject: openProjectId,
    t: text,
    showError: (message, projectId) => useBanners.setState({ alert: { text: message, projectId: projectId ?? null } }),
  });
  const { chats, registry } = chatsOf(dispatcher);
  const decisions = { held: null as string | null, dropped: [] as (string | null)[] };
  const refreshed: string[] = [];
  const folder = { picked: null as string | null };
  const projects = createProjectCommands({
    ...dispatcher,
    client: () => client,
    t: text,
    registry,
    chats,
    decisions: {
      dropForSwitch: to => void decisions.dropped.push(to),
      dropForClosed: closed => void decisions.dropped.push(`closed ${closed}`),
      isHolding: () => decisions.held !== null,
      refreshOutbox: async () => {},
    },
    refreshResults: async projectId => void refreshed.push(projectId),
    refreshInbox: async () => {},
    pickFolder: async () => folder.picked,
  });
  /** Lets the requests go on that are held, oldest first. */
  const release = async (method: string, answer?: unknown) => {
    await settled();
    const i = waiting.findIndex(w => w.method === method);
    assert.ok(i >= 0, `no ${method} is waiting`);
    const [request] = waiting.splice(i, 1);
    if (answer instanceof Error) request.fail(answer);
    else request.go(answer);
    await settled();
  };
  const progress = (streamId: string, step: number) => {
    const payload = { sample: "oscillator", stage: "run", attemptId: "R1", step, totalSteps: 4, sequence: 1 };
    for (const listener of [...listeners]) listener({ topic: SAMPLE_PROGRESS_TOPIC, streamId, payload });
  };
  return {
    log,
    held,
    waiting,
    answers,
    projects,
    decisions,
    refreshed,
    folder,
    release,
    listeners,
    progress,
    registry,
  };
}

test("a project that is opened has its streams, its chats and its results", async () => {
  const { projects, log, refreshed, decisions } = theWindow();
  await projects.open("A");
  assert.equal(openProjectId(), "A");
  assert.deepEqual(streams("A").toSorted(), ["events A", "journal A", "wire A"]);
  assert.deepEqual([app().getSlice("A").loaded, app().getSlice("A").activeThreadId], [true, "chat of A"]);
  assert.deepEqual([data().of("A").sequence, refreshed, decisions.dropped], [3, ["A"], ["A"]]);
  log.length = 0;
  useNavigation.setState({ graphView: { mode: "focus" } as never, focusedNodeId: "n" });
  useBanners.setState({ alert: { projectId: "A", text: "of A" } });
  await projects.open("B");
  assert.deepEqual(
    log.slice(0, 3),
    ["journal A", "events A", "wire A"].map(() => "journal.unsubscribe A"),
  );
  const { graphView, focusedNodeId } = useNavigation.getState();
  assert.deepEqual([streams("A"), graphView, focusedNodeId, banners().alert], [[], undefined, null, null]);
});

test("after a lost connection the open terminal gets its text again", async () => {
  const { projects, answers, log } = theWindow();
  await projects.open("A");
  assert.ok(!log.includes("terminal.subscribe A"), "there is no terminal yet");
  data().change("A", ({ terminal }) => ({ terminal: { ...terminal, terminalId: "t", streamId: "old" } }));
  answers["terminal.subscribe"] = ({ terminalId }) => ({
    streamId: `text of ${terminalId}`,
    buffer: "PS> meanwhile",
    seq: 9,
    ptyGeneration: 1,
  });
  await projects.open("A");
  const { terminalId, streamId, output } = data().of("A").terminal;
  assert.deepEqual([terminalId, streamId, output], ["t", "text of t", "PS> meanwhile"]);
  await projects.open("B");
  assert.equal(data().of("A").terminal.terminalId, null, "another project has no terminal of this one");
});

test("the same project again keeps the view of its graph, and asks only for what is new", async () => {
  const { projects, answers } = theWindow();
  await projects.open("A");
  useNavigation.setState({ focusedNodeId: "n" });
  let since: number | null = null;
  answers["journal.subscribe"] = ({ afterSequence }) => ((since = afterSequence), { streamId: "again" });
  await projects.open("A");
  assert.deepEqual([useNavigation.getState().focusedNodeId, since], ["n", 3]);
  assert.deepEqual(streams("A").toSorted(), ["again", "events A", "wire A"]);
});

test("after a quick switch nothing of the first project comes on the screen, and its late stream ends", async () => {
  const { projects, held, release, log } = theWindow();
  held.add("journal.subscribe");
  const first = projects.open("A");
  await settled();
  const second = projects.open("B");
  await release("journal.subscribe");
  await first;
  assert.ok(log.includes("journal.unsubscribe A"));
  assert.ok(!log.includes("thread.list A"));
  assert.deepEqual([streams("A"), app().getSlice("A").loaded ?? false], [[], false]);
  await release("journal.subscribe");
  await second;
  assert.deepEqual([openProjectId(), streams("B").length], ["B", 3]);
});

test("a switch while the project before is being left opens only the last one", async () => {
  const { projects, held, release, log } = theWindow();
  await projects.open("A");
  held.add("journal.unsubscribe");
  const [first, second] = [projects.open("B"), projects.open("C")];
  for (let i = 0; i < 3; i++) await release("journal.unsubscribe");
  await first;
  assert.deepEqual([openProjectId(), log.includes("journal.subscribe B")], ["A", false]);
  for (let i = 0; i < 3; i++) await release("journal.unsubscribe");
  await second;
  assert.equal(openProjectId(), "C");
});

test("the terminal of the project before ends", async () => {
  const { projects, log } = theWindow();
  await projects.open("A");
  data().change("A", ({ terminal }) => ({ terminal: { ...terminal, streamId: "T" } }));
  await projects.open("B");
  assert.ok(log.includes("terminal.unsubscribe A"));
});

test("what waits in the host is shown after each opening, unless the user has gone elsewhere", async () => {
  const { projects, answers, held, release } = theWindow();
  const queue = (projectId: string) => data().of(projectId).queue;
  let queuedTurns: object[] | undefined = [{ turnId: "q", sessionId: "s" }];
  answers["harness.events.subscribe"] = () => ({ streamId: "events", runningTurns: [], queuedTurns });
  await projects.open("A");
  assert.deepEqual(queue("A"), queuedTurns);
  held.add("harness.events.subscribe");
  const again = projects.open("A");
  await settled();
  assert.deepEqual(queue("A"), [], "nobody knows yet");
  held.clear();
  await projects.open("C");
  await release("harness.events.subscribe");
  await again;
  assert.deepEqual(queue("A"), []);
  queuedTurns = undefined;
  await projects.open("A");
  assert.deepEqual(queue("A"), [], "an older host does not say");
});

test("that the chats cannot be saved is known after each opening", async () => {
  const { projects, answers } = theWindow();
  let chatsNotSaved: string | null | undefined = "ENOSPC";
  answers["harness.events.subscribe"] = () => ({ streamId: "events", runningTurns: [], chatsNotSaved });
  const known = async () => {
    await projects.open("A");
    return data().of("A").chatsNotSaved;
  };
  assert.equal(await known(), "ENOSPC");
  const again = projects.open("A");
  assert.equal(data().of("A").chatsNotSaved, "ENOSPC", "it does not go for a moment");
  await again;
  await projects.open("B");
  chatsNotSaved = null;
  assert.equal(await known(), null);
  chatsNotSaved = undefined;
  assert.equal(await known(), null, "an older host does not say");
});

test("a turn that runs in the host is running here, unless the user has gone elsewhere", async () => {
  const { projects, answers, held, release, registry } = theWindow();
  const running = { threadId: "t", sessionId: "s", profileId: "codex", startedAt: 1, textStart: 0, text: "" };
  answers["harness.events.subscribe"] = (_, id) => ({
    streamId: `events ${id}`,
    runningTurns: [{ ...running, turnId: `turn of ${id}` }],
  });
  await projects.open("A");
  assert.equal(registry.getActiveTurn("A", "t")?.turnId, "turn of A");
  held.add("harness.events.subscribe");
  const late = projects.open("B");
  await settled();
  held.clear();
  await projects.open("A");
  await release("harness.events.subscribe");
  await late;
  assert.equal(registry.getActiveTurn("B", "t"), undefined);
});

test("a late list of chats of the project before is left out", async () => {
  const { projects, held, release } = theWindow();
  held.add("thread.list");
  const first = projects.open("A");
  await settled();
  held.delete("thread.list");
  await projects.open("B");
  await release("thread.list");
  await first;
  assert.deepEqual([app().getSlice("A").threads, app().getSlice("B").activeThreadId], [[], "chat of B"]);
});

test("chats that cannot be read leave those that are there, and the user hears of it", async () => {
  const { projects, held, release } = theWindow();
  await projects.open("A");
  held.add("thread.list");
  const again = projects.open("A");
  await release("thread.list", new Error("no list"));
  await again;
  assert.equal(app().getSlice("A").threads.length, 1);
  assert.deepEqual(banners().alert, { projectId: "A", text: text("center.threadsLoadFailed", { message: "no list" }) });
});

test("the open Diff tab asks for the files of the project that comes, once", async () => {
  const { projects, log } = theWindow();
  app().setInspectorTab("diff");
  await projects.open("A");
  await projects.open("A");
  assert.equal(log.filter(l => l === "workspace.files.list A").length, 1);
});

test("a project that cannot be loaded says so, and nothing is thrown (#206)", async () => {
  const { projects, held, release } = theWindow();
  useProjectList.setState({ projects: [{ projectId: "A", root: "C:\\work\\alpha" }] as never });
  held.add("journal.subscribe");
  const failing = async (failure: Error, go: () => Promise<unknown>, meanwhile = () => {}) => {
    const done = go();
    await settled();
    meanwhile();
    await release("journal.subscribe", failure);
    return [await done, banners().alert];
  };
  const gone = new ClientRpcError({ version: 1, code: "SERVICE_ERROR", message: "disk" });
  const said = { projectId: "A", text: text("notice.projectNotOpened", { name: "alpha", message: "disk" }) };
  assert.deepEqual(await failing(gone, () => projects.open("A")), [false, said]);
  useBanners.setState(useBanners.getInitialState(), true);
  assert.deepEqual(await failing(gone, () => projects.select("A")), [false, said]);

  useBanners.setState(useBanners.getInitialState(), true);
  const lost = new ClientRpcError({ version: 1, code: "TRANSPORT_ERROR", message: "lost" });
  assert.deepEqual(await failing(lost, () => projects.open("A")), [false, null], "the next connection opens it");
  const elsewhere = () => data().openProject("B");
  assert.deepEqual(await failing(gone, () => projects.open("A"), elsewhere), [false, null]);

  held.delete("journal.subscribe");
  assert.equal(await projects.open("A"), true);
});

test("a folder is opened as a project, and a refusal is explained", async () => {
  const { projects, folder, decisions, held, release, log } = theWindow();
  await projects.openFolder();
  assert.deepEqual([log, decisions.dropped], [[], []]);
  folder.picked = "A";
  await projects.openFolder();
  assert.deepEqual([openProjectId(), decisions.dropped], ["A", [null, "A"]]);
  held.add("host.projects.open");
  folder.picked = "C:\\work\\new";
  for (const [failure, explained] of [
    [{ code: "PROJECT_TOO_NEW" }, text("notice.projectTooNew", { name: "new" })],
    [
      { code: "PROJECT_HAS_LINK", details: { link: "data" } },
      text("notice.projectHasLink", { name: "new", link: "data" }),
    ],
    [{ code: "OTHER" }, "refused"],
  ] as const) {
    const done = projects.openFolder();
    await release("host.projects.open", new ClientRpcError({ version: 1, message: "refused", ...failure } as never));
    await done;
    assert.equal(banners().alert?.text, explained);
  }
});

test("a recent project is selected if it is open, and else opened again without creating anything", async () => {
  const { projects, log, held, waiting, release } = theWindow();
  const recent = (more: object) => ({ available: true, projectId: "A", root: "A", ...more }) as HostRecentProject;
  await projects.openRecent(recent({ available: false }));
  assert.deepEqual([...log], []);
  await projects.openRecent(recent({ isOpen: true }));
  assert.ok(!log.some(l => l.startsWith("host.projects.open")));
  held.add("host.projects.open");
  const again = projects.openRecent(recent({ projectId: "B", root: "folder" }));
  assert.deepEqual(waiting[0].params, { root: "folder", mustExist: true, expectedProjectId: "B" });
  log.length = 0;
  await release("host.projects.open", new Error("gone"));
  await again;
  assert.deepEqual([log, banners().alert?.text], [["host.projects.list"], "gone"]);
  await projects.openRecent(recent({ projectId: "S", sampleKind: "gallery" }));
  assert.ok(log.includes("host.sample.open gallery"));
  assert.deepEqual([openProjectId(), app().rightRailOpen], ["S", true]);
});

test("the next project is shown when the open one is closed", async () => {
  const { projects, answers, decisions } = theWindow();
  await projects.open("A");
  answers["host.projects.list"] = () => ({ projects: [{ projectId: "B" }] });
  await projects.close("A");
  assert.deepEqual([openProjectId(), decisions.dropped], ["B", ["A", "closed A", "B"]]);
  answers["host.projects.list"] = () => ({ projects: [] });
  await projects.close("B");
  assert.equal(openProjectId(), null);
});

test("closing another project leaves the open one as it is", async () => {
  const { projects, log } = theWindow();
  await projects.open("B");
  log.length = 0;
  await projects.close("A");
  assert.deepEqual([log, openProjectId()], [["host.projects.close A", "host.projects.list"], "B"]);
});

test("a project that is closed while it loads does not come back", async () => {
  const { projects, answers, held, release } = theWindow();
  held.add("journal.subscribe");
  const loading = projects.open("A");
  await settled();
  answers["host.projects.list"] = () => ({ projects: [] });
  await projects.close("A");
  await release("journal.subscribe");
  await loading;
  assert.deepEqual([openProjectId(), streams("A")], [null, []]);
});

test("a project with work that runs stays open", async () => {
  const { projects, held, release, decisions } = theWindow();
  await projects.open("A");
  held.add("host.projects.close");
  const done = projects.close("A");
  await release(
    "host.projects.close",
    new ClientRpcError({ version: 1, code: "ATTEMPT_ACTIVE", message: "x" } as never),
  );
  await done;
  assert.deepEqual([openProjectId(), banners().alert?.text], ["A", "notice.projectBusy"]);
  assert.deepEqual([decisions.dropped, streams("A").length], [["A"], 3]);
});

test("a sample shows its progress, one at a time, and gets its card once", async () => {
  const { projects, answers, held, waiting, release, log, listeners, progress } = theWindow();
  held.add("host.sample.open");
  held.add("journal.subscribe");
  const done = projects.openOscillator();
  await projects.openGallery("gallery");
  assert.deepEqual([log, opening()?.kind], [["host.sample.open oscillator"], "oscillator"]);
  progress("of another call", 2);
  assert.equal(opening()?.progress, null);
  progress(waiting[0].params.progressId, 2);
  assert.equal(opening()?.progress?.step, 2);
  await release("host.sample.open");
  assert.deepEqual([opening()?.loading, listeners.size], [true, 0]);
  await release("journal.subscribe");
  await done;
  assert.deepEqual([opening(), openProjectId()], [null, "S"]);
  const cards = () => itemsOf("S", "chat of S")!.map(it => it.id);
  assert.deepEqual(cards(), ["oscillator-sample-card"]);
  held.clear();
  const saved = { id: "osc-1", kind: "assistant", title: "", body: "" };
  answers["thread.list"] = () => ({
    threads: [{ threadId: "chat of S", title: "", triage: "active", items: [saved] }],
  });
  await projects.openOscillator();
  assert.deepEqual(cards(), ["osc-1"]);
});

test("a sample does not take the screen from a user who has gone elsewhere, or who holds a decision", async () => {
  const { projects, held, release, decisions } = theWindow();
  await projects.open("A");
  held.add("host.sample.open");
  const first = projects.openGallery("gallery");
  await projects.open("B");
  await release("host.sample.open");
  await first;
  assert.equal(openProjectId(), "B");
  assert.equal(banners().notice?.action?.testId, "notice-open-sample");

  decisions.held = "R2";
  const second = projects.openOscillator();
  await release("host.sample.open");
  await second;
  assert.equal(openProjectId(), "B");
  banners().notice!.action!.run();
  await settled();
  await settled();
  assert.deepEqual([openProjectId(), banners().notice], ["S", null]);
  assert.deepEqual(
    itemsOf("S", "chat of S")!.map(it => it.id),
    ["oscillator-sample-card"],
    "the rest of its open",
  );
  await projects.select("S");
  assert.deepEqual(itemsOf("S", "chat of S"), [], "once");
});

test("a sample that is closed before it was shown opens later like any project", async () => {
  const { projects, decisions } = theWindow();
  decisions.held = "R2";
  await projects.openOscillator();
  await projects.close("S");
  await projects.select("S");
  assert.deepEqual([openProjectId(), itemsOf("S", "chat of S")], ["S", []]);
});

test("the trust of a project changes for the one that was open at the click, and the list shows it", async () => {
  const { projects, held, release, answers, log } = theWindow();
  const trusted = () => useProjectList.getState().projects.find(p => p.projectId === "A")?.trusted;
  await projects.open("A");
  held.add("host.projects.trust.set");
  const refused = projects.setTrust(true);
  await release("host.projects.trust.set", new Error("disk full"));
  await refused;
  assert.deepEqual([banners().alert?.text, trusted()], ["disk full", undefined]);
  const done = projects.setTrust(true);
  await projects.open("B");
  answers["host.projects.list"] = () => ({ projects: [{ projectId: "A", trusted: true }], recent: [] });
  await release("host.projects.trust.set");
  await done;
  assert.equal(trusted(), true);
  assert.equal(log.filter(line => line === "host.projects.trust.set A").length, 2);
});

test("why a project was not opened", () => {
  const failed = (code: string) => new ClientRpcError({ version: 1, code, message: "" } as never);
  const refused = ["PROJECT_TOO_NEW", "PROJECT_HAS_LINK", "OTHER"].map(code => isRefusedProject(failed(code)));
  assert.deepEqual([...refused, isRefusedProject(new Error("PROJECT_TOO_NEW"))], [true, true, false, false]);
  const reason = (code: string, details?: object) => restoreSkipReason(text, { root: "A", code, details } as never);
  assert.equal(reason("PROJECT_HAS_LINK", { link: "data" }), text("restore.reasonHasLink", { link: "data" }));
  assert.equal(reason("OTHER"), text("restore.reasonOther", { code: "OTHER" }));
  const known = [
    "PROJECT_NOT_FOUND",
    "PROJECT_MISMATCH",
    "PROJECT_LOCKED",
    "RESOURCE_LIMIT_EXCEEDED",
    "PROJECT_TOO_NEW",
  ];
  assert.deepEqual(
    known.map(code => reason(code)),
    ["NotFound", "Mismatch", "Locked", "Timeout", "TooNew"].map(name => `restore.reason${name}`),
  );
});

test("a sample that cannot be opened leaves its card free", async () => {
  const { projects, held, release, listeners } = theWindow();
  held.add("host.sample.open");
  const done = projects.openOscillator();
  await release("host.sample.open", new Error("no disk"));
  await done;
  assert.deepEqual([opening(), listeners.size, banners().alert?.text], [null, 0, "no disk"]);
});

test("the window says what the host could not open again, until the user has seen it", async () => {
  const saved: Record<string, string> = {};
  const localStorage = { setItem: (key: string, value: string) => void (saved[key] = value) };
  Object.assign(globalThis, { window: { localStorage } });
  const restore = { at: "now", skipped: [{ root: "A", code: "PROJECT_LOCKED" }] };
  const request = async () => ({ projects: [], recent: [], restore, registryError: "broken" });
  await loadProjectList({ request } as never);
  const list = useProjectList.getState();
  assert.deepEqual([list.restore, list.registryError, list.dismissedRestoreAt], [restore, "broken", null]);
  dismissRestoreNotice("now");
  Reflect.deleteProperty(globalThis, "window");
  assert.deepEqual([useProjectList.getState().dismissedRestoreAt, Object.values(saved)], ["now", ["now"]]);
});

test("the requests for an attempt of the project before are out of date", async () => {
  const { projects } = theWindow();
  await projects.open("A");
  const token = selection.beginRequest("A", "R1");
  await projects.open("B");
  await projects.open("A");
  assert.equal(selection.isCurrentRequest(token, "A", "R1"), false);
});
