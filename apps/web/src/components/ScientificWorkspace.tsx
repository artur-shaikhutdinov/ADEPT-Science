import { createPortal } from "react-dom";
import { NotebookInspection } from "./NotebookInspection.tsx";
import { Editor } from "./Papers.tsx";
import { ChevronLeft, ChevronRight, X, ArrowLeft, ArrowRight, Loader2 } from "lucide-react";
import { captureScienceViews, restoreScienceViews } from "../lib/scientificSelection.ts";
import { ownResults, useProjectData } from "../store/projectData.ts";
import { comparisonMarkdown } from "../../../../packages/contracts/src/comparison-report.ts";
import React, { useState, useEffect, useContext, useMemo } from "react";
import { FieldLocale, Viewer, Fields, ReviewInfo, useLoad } from "./ArtifactViewer.tsx";
import { Table, artifact, EvidenceData } from "./DataTableViewer/Workbench.tsx";
import { Plot, useView, type PlotData } from "./ScientificPlot/Plot.tsx";
import { operationProgress } from "../lib/operationProgress.ts";
import { plotOf } from "../lib/plot/plotOf.ts";
import { save } from "../lib/plot/sample.ts";
import { formatProjectDisplayName } from "../lib/projectDisplay.ts";
import { useTranslate } from "../hooks/useTranslate.ts";
import type { Locale, Translate } from "../i18n/index.ts";
import { requestsOf, type Send } from "../lib/dispatcher.ts";
import { dataError } from "../lib/dataError.ts";
import { saveComparison } from "../lib/desktopLibrary.ts";
import { errorText } from "../lib/errorText.ts";
import type { WsTransportClient } from "../transport/client.ts";
import type {
  AttemptEvidence,
  HostProjectListItem,
  InboxItem,
  RpcResultOf,
} from "../../../../packages/contracts/src/index.ts";
import type {
  DatasetColumn,
  DatasetDescriptor,
  ScientificPlotPayload,
  TypedArtifactRef,
} from "../../../../packages/contracts/src/browser.ts";
import "./desk.css";

import type {
  ComparisonQuery,
  ScientificSelection,
  ScientificSelectionManager,
  WorkspaceRef as Ref,
  WorkspaceTab as Tab,
} from "../lib/scientificSelection.ts";
type State = { tabs: Tab[]; active: string };
type SampleKind = "gallery" | "manuscript";
type DeskProps = {
  /** Null while no project is open. */
  pid: string | null;
  tid: string | null;
  /** Null until the first connection. */
  client: WsTransportClient | null;
  projects: HostProjectListItem[];
  locale: Locale;
  openGallery: (kind?: SampleKind) => unknown;
  manager: ScientificSelectionManager;
  epoch: number;
  openAttempt: (attemptId: string) => void;
};
type DeskProviderProps = DeskProps & {
  /** A manuscript that the desk has to open. */
  paperTask: InboxItem | null;
  clearPaperTask: () => void;
  children: React.ReactNode;
  /** Shows a chat of this project. */
  back: (threadId: string) => void;
  /** What Back, Forward or another view wants on the desk. */
  restore: { target: ScientificSelection; keepThread?: boolean } | null;
  historyBack: () => void;
  historyForward: () => void;
  onHistoryChange: () => void;
  railOpen: boolean;
  setRailOpen: (open: boolean) => void;
};
export type DeskValue = DeskProps & {
  notebookSlot: React.RefCallback<HTMLDivElement>;
  traceSlot: React.RefCallback<HTMLDivElement>;
  open: (left: Ref, compare?: boolean) => void;
  /** Undefined while the chat is on the screen. */
  current: Tab | undefined;
  patch: (change: Partial<Tab>) => void;
  state: State;
  /** The tab that was closed last. */
  closed: Tab | undefined;
  set: React.Dispatch<React.SetStateAction<State>>;
  close: (tab: Tab) => void;
  chat: (push?: boolean, keepThread?: boolean) => void;
  t: Translate;
  msg: string;
  error: (message: string) => void;
  navigate: (key: string, next?: Tab) => void;
  openResult: (attemptId: string) => Promise<void>;
  history: (forward?: boolean) => void;
  /** The point of a plot or the cell of a table that the inspector shows. */
  point: Record<string, unknown> | null;
  inspect: (point: Record<string, unknown> | null) => void;
};
/** Null outside the desk. */
export const Context = React.createContext<DeskValue | null>(null);
function useDesk(): DeskValue {
  const desk = useContext(Context);
  if (!desk) throw Error("There is no DeskProvider");
  return desk;
}
function displayName(t: Translate, item?: Ref | null) {
  if (!item) return "";
  if (item.kind === "notebook") return t("notebook.title");
  if (item.kind === "manuscript") return item.label;
  const id = item.attemptId ?? t("common.rev", { rev: item.revision! });
  return id === item.label ? id : id + " · " + item.label;
}
const keyOf = (a: Ref) =>
  JSON.stringify([
    a.projectId,
    a.attemptId,
    a.artifactId,
    a.inputRevision,
    a.datasetId,
    a.revision,
    a.schemaDigest,
    a.digest,
  ]);
const fromData = (projectId: string, d: DatasetDescriptor): Ref => ({
  projectId,
  kind: "table",
  datasetId: d.datasetId,
  revision: d.revision,
  schemaDigest: d.schemaDigest,
  digest: d.digest,
  label: d.label,
});
const fromArtifact = (projectId: string, ev: AttemptEvidence, a: TypedArtifactRef): Ref => ({
  projectId,
  kind: a.kind,
  attemptId: ev.manifest.attempt.attemptId,
  inputRevision: ev.manifest.attempt.inputRevision,
  artifactId: a.artifactId,
  digest: a.digest,
  label: a.label,
});

const stream = () => document.querySelector<HTMLElement>('[data-testid="turn-stream"]');
function capture() {
  const el = stream(),
    row =
      el &&
      Array.from(el.querySelectorAll<HTMLElement>("[data-msg]")).find(
        r => r.getBoundingClientRect().bottom > el.getBoundingClientRect().top,
      );
  return {
    id: row?.dataset.msg,
    top: el?.scrollTop || 0,
    offset: row ? row.getBoundingClientRect().top - el.getBoundingClientRect().top : 0,
  };
}
function readState(key: string): State {
  try {
    const x = JSON.parse(localStorage.getItem(key) ?? "null") as State | null;
    if (
      Array.isArray(x?.tabs) &&
      x.tabs.length <= 20 &&
      x.tabs.every(a => a?.left?.digest && typeof a.key === "string")
    )
      return x;
  } catch {
    // The desk starts empty, then.
  }
  return { active: "", tabs: [] };
}
export function DeskProvider({
  paperTask,
  clearPaperTask,
  pid,
  tid,
  client,
  projects,
  locale,
  children,
  back,
  openGallery,
  manager,
  restore,
  historyBack,
  historyForward,
  onHistoryChange,
  epoch,
  railOpen,
  setRailOpen,
  openAttempt,
}: DeskProviderProps) {
  // Keep a single editor mounted when moving between the rail and the center.
  const [trace, traceSlot] = useState<HTMLDivElement | null>(null);
  const [surface] = useState(() => (typeof document === "undefined" ? null : document.createElement("div")));
  const notebookSlot = React.useCallback(
    (el: HTMLDivElement | null) => {
      if (el && surface) el.appendChild(surface);
    },
    [surface],
  );
  const storage = "adept.scientificWorkspace.v2:" + pid;
  const [state, set] = useState(() => readState(storage)),
    [closed, remember] = useState<Tab>();
  const request = React.useRef(0);
  // A restored project can already be showing a pinned comparison on first mount.
  const mounted = React.useRef(false);
  useEffect(
    () => () => {
      request.current++;
    },
    [pid],
  );
  const restoreRail = React.useRef(false);
  const [point, inspect] = useState<DeskValue["point"]>(null);
  const [msg, error] = useState("");
  const { tabs, active } = state;
  const current = tabs.find(x => x.key === active);
  const t = useTranslate(locale);
  useEffect(() => {
    try {
      localStorage.setItem(storage, JSON.stringify(state));
    } catch {
      // The open tabs last as long as the window.
    }
  }, [state, storage]);
  const patch = (change: Partial<Tab>) =>
    set(old => ({
      ...old,
      tabs: old.tabs.map(a => (a.key === active ? { ...a, ...change } : a)),
    }));
  React.useLayoutEffect(() => {
    if (mounted.current) return;
    mounted.current = true;
    if (!current || !pid || restore?.target === manager.getCurrent()) return;
    manager.select({
      projectId: pid,
      threadId: current.thread ?? tid,
      objectKind: "thread",
      objectId: tid || "root",
      inspectorTab: "evidence",
      mode: "compact",
    });
    manager.select({
      projectId: pid,
      threadId: current.thread ?? tid,
      objectKind:
        current.left.kind === "notebook"
          ? "notebook"
          : current.left.kind === "manuscript"
            ? "manuscript_fragment"
            : current.compare
              ? "compare"
              : "artifact",
      objectId: current.left.attemptId ?? current.left.datasetId ?? current.left.digest,
      artifactId: current.left.artifactId,
      inspectorTab: "evidence",
      mode: "center",
      workspaceTabId: current.key,
      workspaceTab: current,
    });
    onHistoryChange();
  }, []);
  const history = (forward = false) => (forward ? historyForward() : historyBack());
  const navigate = (key: string, next = tabs.find(tab => tab.key === key)) => {
    if (key !== active && pid) {
      if (next && window.innerWidth < 1280 && railOpen) {
        restoreRail.current = true;
        setRailOpen(false);
      }
      request.current++;
      const compact: ScientificSelection = {
        projectId: pid,
        threadId: tid,
        objectKind: "thread",
        objectId: tid || "root",
        inspectorTab: "evidence",
        mode: "compact",
      };
      const previous = manager.getCurrent();
      if (previous?.projectId !== pid) manager.select(compact);
      manager.updateCurrent({ scienceViews: captureScienceViews() });
      restoreScienceViews();
      manager.select(
        next
          ? {
              ...compact,
              mode: "center",
              objectKind:
                next.left.kind === "notebook"
                  ? "notebook"
                  : next.left.kind === "manuscript"
                    ? "manuscript_fragment"
                    : next.compare
                      ? "compare"
                      : "artifact",
              objectId: next.left.attemptId ?? next.left.datasetId ?? next.left.digest,
              artifactId: next.left.artifactId,
              workspaceTabId: key,
              workspaceTab: next,
              threadId: next.thread ?? tid,
            }
          : compact,
      );
      onHistoryChange();
    }
    set(s => ({ ...s, active: key }));
  };
  React.useLayoutEffect(() => {
    if (current && manager.getCurrent()?.workspaceTabId === current.key)
      manager.updateCurrent({
        workspaceTab: current,
        artifactId: current.left.artifactId,
      });
  }, [current]);
  React.useLayoutEffect(() => {
    const target = restore?.target;
    if (!target || target.projectId !== pid || manager.getCurrent()?.workspaceTabId !== target.workspaceTabId) return;
    request.current++;
    const tab = target.workspaceTab;
    if (!tab) {
      if (current) chat(false, restore.keepThread);
      return;
    }
    restoreRail.current = window.innerWidth < 1280;
    set(s => ({
      active: tab.key,
      tabs: [...s.tabs.filter(x => x.key !== tab.key), tab].sort((a, b) => Number(!!b.pin) - Number(!!a.pin)),
    }));
  }, [restore]);
  /** Opens an attempt of the results on the screen. */
  async function openResult(attemptId: string) {
    if (ownResults(useProjectData.getState()) !== pid) return;
    const token = ++request.current;
    try {
      const { items } = await requestsOf(client, pid)("graph.artifacts.list", {
        attemptId,
      });
      if (token !== request.current) return;
      const item = items.find(a => a.kind === "figure") ?? items.find(a => a.kind === "table") ?? items[0];
      if (!item) throw Error(t("stand.noArtifact"));
      open(item);
    } catch (e) {
      if (token === request.current) error(errorText(t, e));
    }
  }
  useEffect(() => {
    inspect(null);
  }, [active]);
  // `keepThread`: the caller chose the thread, so neither the tab's own thread nor the place in it comes back.
  function chat(push = true, keepThread = false) {
    if (restoreRail.current) {
      setRailOpen(true);
      restoreRail.current = false;
    }
    if (current?.thread && !keepThread) back(current.thread);
    if (push) navigate("");
    else set(s => ({ ...s, active: "" }));
    const a = keepThread ? undefined : current?.anchor;
    if (a)
      requestAnimationFrame(() => {
        const el = stream();
        if (!el) return;
        const row = Array.from(el.querySelectorAll<HTMLElement>("[data-msg]")).find(r => r.dataset.msg === a.id);
        el.scrollTop = row
          ? el.scrollTop + row.getBoundingClientRect().top - el.getBoundingClientRect().top - a.offset
          : a.top;
      });
  }
  function open(left: Ref, compare = false) {
    const key = (compare ? "pair" : "view") + keyOf(left);
    const tab = tabs.find(x => x.key === key);
    if (!tab && tabs.length >= 20) return error(t("stand.Closeoneofthe20tabs"));
    const added = {
      key,
      left,
      compare,
      thread: current?.thread || tid,
      anchor: current?.anchor || capture(),
    };
    navigate(key, tab ?? added);
    set({ active: key, tabs: tab ? tabs : [...tabs, added] });
  }
  useEffect(() => {
    if (!pid || !paperTask || paperTask.projectId !== pid || !paperTask.targetObjectId) return;
    const id = paperTask.targetObjectId;
    open({ projectId: pid, kind: "manuscript", digest: id, artifactId: id, label: paperTask.summary });
    clearPaperTask();
  }, [pid, paperTask]);
  function close(tab: Tab) {
    if (tab.key === active) {
      const i = tabs.indexOf(tab);
      const adjacent = tabs[i + 1] ?? tabs[i - 1];
      if (adjacent) navigate(adjacent.key, adjacent);
      else chat();
    }
    if (pid) manager.forgetWorkspaceTab(pid, tab.key);
    onHistoryChange();
    requestAnimationFrame(() => {
      const selected = document.querySelector<HTMLButtonElement>('.desk-tabs button[aria-pressed="true"]');
      selected?.focus({ preventScroll: true });
      selected?.scrollIntoView({ block: "nearest", inline: "nearest" });
    });
    remember(tab);
    set(s => ({ ...s, tabs: s.tabs.filter(x => x.key !== tab.key) }));
  }
  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        !(e.ctrlKey || e.metaKey) ||
        document.querySelector('[role="dialog"]') ||
        (e.target as HTMLElement)?.closest(".xterm")
      )
        return;
      if (e.code === "KeyW" && current) close(current);
      else if (e.code === "KeyT" && e.shiftKey && closed && !tabs.some(x => x.key === closed.key) && tabs.length < 20) {
        navigate(closed.key, closed);
        set({ active: closed.key, tabs: [...tabs, closed] });
        remember(undefined);
      } else if (e.code === "Tab" && tabs.length) {
        const all = ["", ...tabs.map(x => x.key)],
          i = all.indexOf(active);
        const key = all[(i + (e.shiftKey ? -1 : 1) + all.length) % all.length];
        if (key) navigate(key);
        else chat();
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", handle, true);
    return () => window.removeEventListener("keydown", handle, true);
  });
  return (
    <Context.Provider
      value={{
        notebookSlot,
        traceSlot,
        pid,
        tid,
        client,
        projects,
        locale,
        open,
        openGallery,
        openAttempt,
        current,
        patch,
        state,
        closed,
        set,
        close,
        chat,
        t,
        msg,
        error,
        navigate,
        manager,
        openResult,
        epoch,
        history,
        point,
        inspect,
      }}
    >
      <FieldLocale.Provider value={locale}>
        {children}
        {surface &&
          createPortal(
            <NotebookInspection
              trace={trace}
              visible={current?.left.kind === "notebook"}
              projectId={pid}
              locale={locale}
              rpc={pid && client ? requestsOf(client, pid) : undefined}
            />,
            surface,
          )}
      </FieldLocale.Provider>
    </Context.Provider>
  );
}
type GalleryButtonProps = { disabled?: boolean; kind?: SampleKind; opening?: boolean; title?: string };
export function GalleryButton({ disabled, kind = "gallery", opening = false, title }: GalleryButtonProps) {
  const { openGallery, t } = useDesk();
  return (
    <button
      data-testid={"open-" + kind}
      disabled={disabled}
      aria-disabled={opening || undefined}
      title={title}
      onClick={() => openGallery(kind)}
    >
      {opening ? (
        <>
          <Loader2 size={13} className="spin" aria-hidden="true" />
          {t("welcome.sampleOpening")}
        </>
      ) : (
        <>{t("welcome.openSampleBtn")} →</>
      )}
    </button>
  );
}
export function OpenData({ d }: { d: DatasetDescriptor }) {
  const { pid, open, t } = useDesk();
  return <button onClick={() => pid && open(fromData(pid, d))}>↖ {t("stand.Openincenter")}</button>;
}
type CompactProps = { ev: RpcResultOf<"graph.evidence.get">; onOpen: (attemptId: string) => void };
export function Compact({ ev, onOpen }: CompactProps) {
  const { pid, open, client, t, locale } = useDesk();
  const rpc = requestsOf(client, pid);
  const list = ev.manifest.artifacts,
    [view, setView] = useView<{ id?: string }>(
      JSON.stringify(["compact", pid, ev.manifest.attempt.attemptId, ev.manifest.attempt.inputRevision]),
      {},
    );
  const id = view.id,
    choose = (id: string) => setView({ id });
  const a =
    list.find(x => x.artifactId === id) ??
    list.find(x => x.kind === "figure") ??
    list.find(x => x.kind === "table") ??
    list[0];
  if (!a || !pid) return null;
  const ref = fromArtifact(pid, ev, a);
  return (
    <div className="desk sci">
      <div className="sc-row">
        <select aria-label={t("stand.Artifact")} value={a.artifactId} onChange={e => choose(e.target.value)}>
          {list.map(x => (
            <option key={x.artifactId} value={x.artifactId}>
              {x.label} · {x.kind}
            </option>
          ))}
        </select>
        <button data-testid="center-open" onClick={() => open(ref)}>
          ↖ {t("stand.Openincenter")}
        </button>
        <button data-testid="center-compare" onClick={() => open(ref, true)}>
          {t("stand.Compare")}
        </button>
      </div>
      {!!ev.manifest.metadata?.educational && <strong>{t("stand.Teachingexample")}</strong>}
      {["figure", "table"].includes(a.kind) ? (
        <EvidenceData
          key={id}
          {...{
            rpc,
            pid,
            locale,
            ev,
            onOpen,
            initialId: a.artifactId,
            onSelect: choose,
          }}
          warning={ev.staleExplanation || ev.manifest.checks.some(c => !c.passed) ? "⚠" : ""}
        />
      ) : (
        <Viewer compact key={id} {...{ rpc, a, ev, pid, locale, t, onOpen }} />
      )}
      <ReviewInfo ev={ev} t={t} rpc={rpc} />
    </div>
  );
}
function TabStrip({ children, t, active }: { children: React.ReactNode; t: Translate; active: string }) {
  const holder = React.useRef<HTMLDivElement>(null);
  const viewport = React.useRef<HTMLDivElement>(null);
  const track = React.useRef<HTMLDivElement>(null);
  const [overflow, setOverflow] = useState(false);
  const [edges, setEdges] = useState({ left: true, right: true });

  const measure = React.useCallback(() => {
    const el = viewport.current!;
    const next = {
      left: el.scrollLeft <= 0.5,
      right: el.scrollWidth - el.clientWidth - el.scrollLeft <= 1,
    };
    setEdges(prev => (prev.left === next.left && prev.right === next.right ? prev : next));
  }, []);
  React.useLayoutEffect(() => {
    const rail = holder.current!,
      row = track.current!;
    // Measure the space before the arrow buttons take their share.
    const resize = () => {
      setOverflow(row.scrollWidth > rail.clientWidth);
      measure();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(rail);
    observer.observe(row);
    observer.observe(viewport.current!);
    resize();
    return () => observer.disconnect();
  }, [measure]);

  React.useLayoutEffect(() => {
    const row = track.current!,
      el = viewport.current!;
    const reveal = () => {
      const tab = row.querySelector<HTMLElement>('[aria-current="true"]');
      if (tab) {
        const a = tab.getBoundingClientRect(),
          b = el.getBoundingClientRect();
        if (a.left < b.left) el.scrollLeft += a.left - b.left;
        else if (a.right > b.right) el.scrollLeft += a.right - b.right;
      }
      measure();
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(el);
    reveal();
    return () => observer.disconnect();
  }, [active, overflow, measure]);

  // A cropped title must never leave an orphan close button next to Chat.
  const count = React.Children.count(children);
  React.useLayoutEffect(() => {
    const root = viewport.current!;
    const observer = new IntersectionObserver(
      entries => {
        for (const entry of entries) {
          entry.target.parentElement?.classList.toggle("desk-tab-clipped", entry.intersectionRatio < 0.5);
        }
      },
      { root, threshold: 0.5 },
    );
    root.querySelectorAll(".desk-tab-title").forEach(title => observer.observe(title));
    return () => observer.disconnect();
  }, [count]);

  function shift(direction: number) {
    const el = viewport.current!;
    el.scrollBy({
      left: direction * Math.max(32, el.clientWidth - 40),
      behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  }

  return (
    <div className="desk-strip" ref={holder}>
      <div
        className="desk-viewport"
        ref={viewport}
        onScroll={measure}
        onFocusCapture={event =>
          event.target.closest(".desk-tab")?.scrollIntoView({ block: "nearest", inline: "nearest" })
        }
      >
        <div className="desk-track" ref={track}>
          {children}
        </div>
      </div>
      {overflow && (
        <div className="desk-scroll-controls">
          <button
            type="button"
            data-testid="scroll-tabs-left"
            disabled={edges.left}
            aria-label={t("stand.scrollLeft")}
            title={t("stand.scrollLeft")}
            onClick={() => shift(-1)}
          >
            <ChevronLeft size={16} aria-hidden="true" />
          </button>
          <button
            type="button"
            data-testid="scroll-tabs-right"
            disabled={edges.right}
            aria-label={t("stand.scrollRight")}
            title={t("stand.scrollRight")}
            onClick={() => shift(1)}
          >
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}

export function Desk({ children }: { children: React.ReactNode }) {
  const desk = useDesk();
  const {
    pid,
    client,
    current,
    state,
    closed,
    set,
    chat,
    close,
    t,
    open,
    msg,
    error,
    navigate,
    manager,
    epoch,
    history,
  } = desk;
  const { tabs } = state;
  const { inspect } = desk;
  const inspectCell = (cell: HTMLTableCellElement, row: HTMLTableRowElement | null) =>
    inspect({
      row: row?.cells[0]?.innerText,
      column: cell.cellIndex,
      value: cell.innerText.slice(0, 512),
    });
  const [drag, move] = useState(""),
    [menu, show] = useState(false);
  return (
    <div className="pane center-pane">
      {(tabs.length > 0 || closed || manager.canBack() || manager.canForward()) && (
        <div className="desk-tabs">
          <button
            aria-label={t("stand.back")}
            data-testid="desk-back"
            disabled={!manager.canBack()}
            onClick={() => history(false)}
          >
            <ArrowLeft size={15} aria-hidden="true" />
          </button>
          <button
            aria-label={t("stand.forward")}
            data-testid="desk-forward"
            disabled={!manager.canForward()}
            onClick={() => history(true)}
          >
            <ArrowRight size={15} aria-hidden="true" />
          </button>
          <button data-testid="desk-chat" onClick={() => chat()} aria-pressed={!current}>
            {t("stand.Chat")}
          </button>
          <TabStrip active={current?.key ?? ""} t={t}>
            {tabs.map(tab => (
              <div className="desk-tab" key={tab.key} aria-current={current === tab}>
                <button
                  className="desk-tab-title"
                  title={displayName(t, tab.left)}
                  aria-pressed={current === tab}
                  draggable
                  onDragStart={() => move(tab.key)}
                  onDragOver={e => e.preventDefault()}
                  onDrop={() => {
                    const next = tabs.slice(),
                      i = next.findIndex(x => x.key === drag);
                    if (i < 0) return;
                    next.splice(tabs.indexOf(tab), 0, ...next.splice(i, 1));
                    set({
                      ...state,
                      tabs: next.sort((a, b) => Number(!!b.pin) - Number(!!a.pin)),
                    });
                  }}
                  onClick={() => navigate(tab.key)}
                  onAuxClick={e => {
                    if (e.button === 1) close(tab);
                  }}
                  onContextMenu={e => {
                    e.preventDefault();
                    navigate(tab.key);
                    show(true);
                  }}
                >
                  {tab.pin ? "◆ " : ""}
                  {displayName(t, tab.left)}
                  {tab.compare ? " ↔ " + (tab.right?.label || "B") : ""}
                </button>
                <button
                  type="button"
                  className="desk-tab-close"
                  data-testid={tab.compare ? "close-comparison" : "close-artifact"}
                  aria-label={[
                    t("stand.Close"),
                    displayName(t, tab.left),
                    tab.compare ? "↔ " + (tab.right?.label || "B") : "",
                  ]
                    .join(" ")
                    .trim()}
                  title={t("stand.Close") + (current === tab ? " (Ctrl+W)" : "")}
                  onClick={() => {
                    show(false);
                    close(tab);
                  }}
                >
                  <X size={14} strokeWidth={2} aria-hidden="true" />
                </button>
              </div>
            ))}
          </TabStrip>
        </div>
      )}
      {msg && <button onClick={() => error("")}>{msg} ×</button>}
      <div style={{ display: current ? "none" : "flex", minHeight: 0, flex: 1 }}>{children}</div>
      {current && (
        <section className="desk sci d-body">
          <div className="sc-row">
            <button onClick={() => chat()}>← {t("stand.Backtochat")}</button>
            {!current.compare && current.left.kind !== "notebook" && current.left.kind !== "manuscript" && (
              <button onClick={() => open(current.left, true)}>{t("stand.Compare")}</button>
            )}
            <button
              aria-label={t("a11y.moreActions")}
              title={t("a11y.moreActions")}
              aria-expanded={!!menu}
              onClick={() => show(!menu)}
            >
              •••
            </button>
          </div>
          {menu && (
            <div className="sc-row">
              <button
                onClick={() => {
                  const a = tabs.filter(x => x !== current);
                  const b = { ...current, pin: !current.pin };
                  set({ ...state, tabs: b.pin ? [b, ...a] : [...a, b] });
                  show(false);
                }}
              >
                {current.pin ? t("stand.Unpin") : t("stand.Pin")}
              </button>
              <button
                onClick={() => {
                  const projectId = manager.getCurrent()?.projectId;
                  if (projectId)
                    tabs
                      .filter(a => !a.pin && a !== current)
                      .forEach(a => manager.forgetWorkspaceTab(projectId, a.key));
                  set({
                    ...state,
                    tabs: tabs.filter(a => a.pin || a === current),
                  });
                  show(false);
                }}
              >
                {t("stand.Closeothers")}
              </button>
            </div>
          )}
          <div
            className="d-scroll"
            key={
              current.left.kind === "notebook" || current.left.kind === "manuscript" ? current.key : current.key + epoch
            }
            onClick={e => {
              const cell = (e.target as HTMLElement).closest("td");
              if (cell) {
                const row = cell.closest("tr");
                inspectCell(cell, row);
              }
            }}
          >
            {current.left.kind === "notebook" ? (
              <div ref={desk.notebookSlot} data-testid="notebook-center" />
            ) : current.left.kind === "manuscript" ? (
              pid &&
              client && <Editor key={current.left.digest} id={current.left.digest} desk={{ ...desk, pid, client }} />
            ) : current.compare ? (
              <Comparison tab={current} />
            ) : (
              <Resource item={current.left} />
            )}
          </div>
        </section>
      )}
    </div>
  );
}
type Loaded = RpcResultOf<"dataset.get"> | RpcResultOf<"graph.evidence.get">;
/** The dataset, or the evidence of the result. */
const load = (rpc: Send, item: Ref): Promise<Loaded> =>
  item.datasetId ? rpc("dataset.get", { source: item }) : rpc("graph.evidence.get", { attemptId: item.attemptId! });
function Resource({ item }: { item: Ref }) {
  const { client, t, locale, openAttempt } = useDesk(),
    pid = item.projectId,
    rpc = requestsOf(client, pid);
  const { value, waiting } = useLoad(t, keyOf(item), () => load(rpc, item));
  if (!value) return waiting;
  if (!("manifest" in value)) return <Table {...{ d: value, source: item, t, rpc, pid, onOpen: openAttempt }} />;
  const a = value.manifest.artifacts.find(x => x.artifactId === item.artifactId && x.digest === item.digest);
  if (!a || value.manifest.attempt.inputRevision !== item.inputRevision) return <strong>ARTIFACT_NOT_FOUND</strong>;
  return (
    <>
      <h3>{displayName(t, item)}</h3>
      {!!value.manifest.metadata?.educational && <strong>{t("stand.Teachingexample")}</strong>}
      {value.staleExplanation && <Fields data={{ stale: value.staleExplanation }} />}
      <Viewer key={keyOf(item)} {...{ a, pid, t, rpc, locale, ev: value, onOpen: openAttempt }} />
      <ReviewInfo ev={value} rpc={rpc} t={t} />
      <details>
        <summary>SHA-256 · JSON</summary>
        <Fields data={a} />
      </details>
    </>
  );
}
type PickerProps = { side: "A" | "B"; item?: Ref | null; select: (item: Ref | null) => void };
function Picker({ side, item, select }: PickerProps) {
  const { client, projects, t, pid } = useDesk();
  const [filter, search] = useState("");
  const [id, set] = useState(item?.projectId ?? pid ?? "");
  useEffect(() => {
    if (item) set(item.projectId);
  }, [item]);
  const { value, waiting } = useLoad<Ref[]>(t, id + JSON.stringify(projects.map(p => p.projectId)), async () => {
    const rpc = requestsOf(client, id),
      all: Ref[] = [];
    for (;;) {
      const page = await rpc("graph.artifacts.list", { offset: all.length });
      all.push(...page.items);
      if (all.length >= page.total) break;
    }
    for (const d of await rpc("dataset.list"))
      for (const rev of await rpc("dataset.history", {
        datasetId: d.datasetId,
      }))
        all.push(fromData(id, rev));
    return all;
  });
  return (
    <section>
      <strong>
        {side} · {displayName(t, item)}
      </strong>
      <div className="sc-row">
        <select
          aria-label={t(side === "A" ? "stand.projectA" : "stand.projectB")}
          value={id}
          onChange={e => {
            set(e.target.value);
            select(null);
          }}
        >
          {projects.map(p => (
            <option key={p.projectId} value={p.projectId}>
              {formatProjectDisplayName(t, p.root, projects)} · {p.projectId.slice(0, 7)}
            </option>
          ))}
        </select>
        <input type="search" placeholder="ID · SHA-256" value={filter} onChange={e => search(e.target.value)} />
        {value ? (
          <select
            aria-label={t(side === "A" ? "stand.artifactA" : "stand.artifactB")}
            data-testid={"pick-" + side}
            value={item ? keyOf(item) : ""}
            onChange={e => select(value.find(a => keyOf(a) === e.target.value) ?? null)}
          >
            <option value="">{t("stand.Select")}</option>
            {value.map(a => (
              <option key={keyOf(a)} value={keyOf(a)}>
                {displayName(t, a)} · {a.artifactId || a.kind}
              </option>
            ))}
          </select>
        ) : (
          waiting
        )}
      </div>
      <code title={item?.digest}>{item?.digest.slice(0, 14)}</code>
    </section>
  );
}
function Comparison({ tab }: { tab: Tab }) {
  const { patch, t } = useDesk();
  const [left, set] = useState<Ref | null>(tab.left);
  const [right, choose] = useState(tab.right);
  const swap = () => {
    if (!left || !right) return;
    set(right);
    choose(left);
    patch({ left: right, right: left, params: null });
  };
  return (
    <>
      <div className="sc-row">
        <strong>Δ = B − A</strong>
        <button disabled={!left || !right} onClick={swap}>
          ⇄ {t("stand.Swap")}
        </button>
      </div>
      <div className="d-pair">
        <Picker
          key={"A" + (left?.projectId ?? "")}
          side="A"
          item={left}
          select={a => {
            set(a);
            if (a) patch({ left: a, params: null });
          }}
        />
        <Picker
          key={"B" + (right?.projectId ?? "")}
          side="B"
          item={right}
          select={b => {
            choose(b);
            patch({ right: b, params: null });
          }}
        />
      </div>
      {left &&
        right &&
        (keyOf(left) === keyOf(right) ? (
          t("stand.Choosedifferentsources")
        ) : (
          <Report key={keyOf(left) + keyOf(right)} refs={[left, right]} />
        ))}
    </>
  );
}
type Side = TypedArtifactRef | (RpcResultOf<"dataset.get"> & { kind: "table" });
type Figure = Extract<TypedArtifactRef, { kind: "figure" }>;
type Pair<T> = [T, T];
type ColumnPair = NonNullable<NonNullable<ComparisonQuery>["time"]>;
/** Only for a side that is a result, or a part of one. */
const partOf = (ref: Ref, digest: string) => ({ attemptId: ref.attemptId!, artifactId: ref.artifactId!, digest });
async function sideData(client: WsTransportClient | null, ref: Ref): Promise<Side> {
  const rpc = requestsOf(client, ref.projectId);
  if (ref.datasetId) return { ...(await rpc("dataset.get", { source: ref })), kind: "table" };
  const { artifact: a } = await rpc("graph.artifact.describe", partOf(ref, ref.digest));
  return a;
}
type ComparisonProps = {
  /** How the rows belong together so far. */
  params: ComparisonQuery;
  /** Compares again with these. */
  apply: (params: ComparisonQuery) => void;
  t: Translate;
};
type SeriesColumnsProps = ComparisonProps & {
  figure: Figure;
  figureRef: Ref;
  /** Of the table on the other side. */
  columns: DatasetColumn[];
  client: WsTransportClient | null;
};
function SeriesColumns({ figure, figureRef, columns: all, apply, params, t, client }: SeriesColumnsProps) {
  const columns = all.filter(c => ["integer", "number"].includes(c.type));
  const [seriesId, select] = useState(params?.seriesId ?? "");
  const [x, setX] = useState(params?.x ?? "");
  const [y, setY] = useState(params?.y ?? "");
  const [confirmed, confirm] = useState(false);
  const { value, waiting } = useLoad(t, figure.seriesDigest ?? "", async () => {
    if (!figure.seriesDigest) return [];
    const rpc = requestsOf(client, figureRef.projectId);
    const { series } = await artifact(rpc, partOf(figureRef, figure.seriesDigest), t, "series");
    return series.map(({ id, label }) => ({ id, label }));
  });
  if (!value) return waiting;
  if (!value.length || columns.length < 2 || !figure.xAxis || !figure.yAxis)
    return <p>{t("stand.Nocompatiblenumericalaxes")}</p>;
  const axis = (
    name: string,
    spec: NonNullable<Figure["xAxis"]>,
    selected: string,
    set: (columnId: string) => void,
  ) => (
    <label>
      {name} · {spec.label} [{spec.unit}]
      <select
        aria-label={name}
        value={selected}
        onChange={e => {
          set(e.target.value);
          confirm(false);
        }}
      >
        <option value="">{t("stand.Select")}</option>
        {columns.map(c => (
          <option key={c.id} value={c.id}>
            {c.label} [{c.unit || "1"}]
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <fieldset className="series-columns" data-testid="series-columns">
      <legend>{t("stand.exactX")}</legend>
      <label>
        {t("stand.series")}
        <select
          value={seriesId}
          onChange={e => {
            select(e.target.value);
            confirm(false);
          }}
        >
          <option value="">{t("stand.Select")}</option>
          {value.map(s => (
            <option key={s.id} value={s.id}>
              {s.label || s.id}
            </option>
          ))}
        </select>
      </label>
      {axis("X", figure.xAxis, x, setX)}
      {axis("Y", figure.yAxis, y, setY)}
      <label>
        <input type="checkbox" checked={confirmed} onChange={e => confirm(e.target.checked)} /> {t("stand.confirmAxes")}
      </label>
      <button
        data-testid="compare-series"
        disabled={!confirmed || !seriesId || !x || !y || x === y}
        onClick={() => apply({ seriesId, x, y, confirmAxes: true })}
      >
        {t("stand.Compare")}
      </button>
    </fieldset>
  );
}
function TableOptions({ a, b, apply, params, t }: ComparisonProps & { a: DatasetColumn[]; b: DatasetColumn[] }) {
  const [keys, change] = useState<ColumnPair[]>(params?.keys ?? [[a[0].id, b[0].id]]);
  const [time, when] = useState<ColumnPair | null>(params?.time ?? null);
  const [opts, update] = useState(params ?? {});
  const [columns, mapColumns] = useState<ColumnPair[] | null>(params?.columns ?? null);
  function pair(k: ColumnPair, onChange: (pair: ColumnPair) => void) {
    return [a, b].map((cols, i) => (
      <select
        key={i}
        aria-label={t(i ? "stand.columnB" : "stand.columnA")}
        value={i ? k[1] : k[0]}
        onChange={e => onChange(i ? [k[0], e.target.value] : [e.target.value, k[1]])}
      >
        {cols.map(c => (
          <option value={c.id} key={c.id}>
            {c.label} · {c.id} {c.unit}
          </option>
        ))}
      </select>
    ));
  }
  return (
    <section>
      <h4>{t("stand.Matchrows")}</h4>
      {keys.map((k, i) => (
        <div key={i} className="sc-row">
          {pair(k, v => change(keys.map((o, j) => (i === j ? v : o))))}
          <button
            aria-label={t("stand.removeKey")}
            title={t("stand.removeKey")}
            onClick={() => change(keys.filter((_, j) => i !== j))}
          >
            −
          </button>
        </div>
      ))}
      <div className="sc-row">
        <button onClick={() => change([...keys, [a[0].id, b[0].id]])}>+ {t("stand.Key")}</button>
        <label>
          <input type="checkbox" checked={!!time} onChange={() => when(time ? null : [a[0].id, b[0].id])} />
          {t("stand.Nearesttime")}
        </label>
      </div>
      {time && (
        <div className="sc-row">
          {pair(time, when)}
          <label>
            <input type="checkbox" checked={!!opts.reuse} onChange={() => update({ ...opts, reuse: !opts.reuse })} />
            {t("stand.ReuseB")}
          </label>
        </div>
      )}
      {time && (
        <div className="sc-row">
          {(["a", "b"] as const).map(id => (
            <label key={id}>
              {id.toUpperCase()} UTC ± min{" "}
              <input
                type="number"
                style={{ width: 75 }}
                value={opts.zones?.[id] ?? ""}
                onChange={e =>
                  update({
                    ...opts,
                    zones: { ...opts.zones, [id]: Number(e.target.value) },
                  })
                }
              />
            </label>
          ))}
        </div>
      )}
      <details>
        <summary>{t("stand.Columnmapping")}</summary>
        {(columns ?? []).map((c, i) => (
          <div key={i} className="sc-row">
            {pair(c, v => mapColumns((columns ?? []).map((x, j) => (i === j ? v : x))))}
            <button
              aria-label={t("stand.removeColumnPair")}
              title={t("stand.removeColumnPair")}
              onClick={() => mapColumns((columns ?? []).filter((_, j) => j !== i))}
            >
              −
            </button>
          </div>
        ))}
        <button
          aria-label={t("stand.addColumnPair")}
          title={t("stand.addColumnPair")}
          onClick={() => mapColumns([...(columns ?? []), [a[0].id, b[0].id]])}
        >
          +
        </button>
        <button onClick={() => mapColumns(null)}>{t("stand.Automatic")}</button>
      </details>
      <div className="sc-row">
        {(["atol", "rtol", ...(time ? (["seconds", "offsetSeconds"] as const) : [])] as const).map(k => (
          <label key={k}>
            {k}{" "}
            <input
              style={{ width: 88 }}
              type="number"
              step="any"
              value={opts[k] ?? 0}
              onChange={e => update({ ...opts, [k]: Number(e.target.value) })}
            />
          </label>
        ))}
        <button
          className="primary"
          disabled={!time && !keys.length}
          onClick={() => apply({ ...opts, keys, time, columns, manual: {} })}
        >
          {t("stand.Comparerows")}
        </button>
      </div>
    </section>
  );
}
function Report({ refs }: { refs: Pair<Ref> }) {
  const { client, pid, t, locale, current, patch } = useDesk();
  const rpc = requestsOf(client, pid);
  const [params, update] = useState(current?.params),
    [confirmed, confirm] = useState(false);
  const [generation, refresh] = useState(0);
  const [reset, change] = useState(0);
  const key = JSON.stringify([refs, params, confirmed, generation, reset]);
  // A name of its own for each comparison: another window may compare the same two, and must not be stopped with this one.
  const operationKey = useMemo(() => crypto.randomUUID(), [key]);
  const { value, waiting } = useLoad(t, key, async () => {
    const sides = await Promise.all([sideData(client, refs[0]), sideData(client, refs[1])]);
    const report = await rpc("graph.compare.v2", {
      refs,
      query: params,
      confirmed,
      operationKey,
    });
    return { sides, report };
  });
  const [progress, updateProgress] = useState("");
  useEffect(() => {
    if (value || !params) return;
    const timer = setInterval(
      () =>
        rpc("data.operation.get", { token: operationKey })
          .then(job => updateProgress(operationProgress(job)))
          // It is asked again in half a second.
          .catch(() => {}),
      500,
    );
    return () => clearInterval(timer);
  }, [operationKey, value]);
  const [csv, full] = useState(false),
    [notice, setNotice] = useState("");
  const token = value?.report.table?.token;
  useEffect(
    () => () => {
      // If this fails, the host keeps a temporary table until it closes the project.
      if (token) void rpc("comparison.release", { token }).catch(() => {});
    },
    [token],
  );
  if (!value)
    return (
      <>
        {waiting}
        {params && (
          <>
            <span>{progress}</span>
            <button
              onClick={() => {
                update(null);
                patch({ params: null });
                change(v => v + 1);
              }}
            >
              {t("stand.resetMapping")}
            </button>
            <button onClick={() => rpc("comparison.cancel", { token: operationKey })}>
              {t("stand.Canceloperation")}
            </button>
          </>
        )}
      </>
    );
  const { sides, report } = value,
    [a, b] = sides;
  const same = a.kind === b.kind;
  const figure = a.kind === "figure" ? a : b.kind === "figure" ? b : null;
  const table = a.kind === "table" ? a : b.kind === "table" ? b : null;
  const apply = (q: ComparisonQuery) => {
    update(q);
    patch({ params: q });
  };
  const result = describe(a, b, report.allowed);
  const exportReport = async () => {
    if (!pid) return;
    // Recheck both projects without running a second table join.
    const latest = await rpc("graph.compare.v2", { refs, confirmed });
    if (latest.reason === "open_blocking_objections") throw Error(t("inspector.compareObjection"));
    if (JSON.stringify(latest.statuses) !== JSON.stringify(report.statuses)) throw Error(t("stand.resultsChanged"));
    const { table, ...summary } = report;
    const data = {
      ...summary,
      algorithm: "adept.compare.1",
      exportedAt: new Date().toISOString(),
      confirmed,
      result,
      table: table && { counts: table.counts, first100: table.rows },
    };
    const json = JSON.stringify(data, null, 2);
    const md = comparisonMarkdown(data, locale);
    if (window.adeptDesktop?.saveComparison) setNotice(await saveComparison(pid, md, json, csv ? token : null));
    else {
      save("comparison.md", new Blob([md]));
      save("comparison.json", new Blob([json]));
    }
  };
  return (
    <>
      <div className="sc-row">
        {token && window.adeptDesktop && (
          <label>
            <input type="checkbox" checked={csv} onChange={() => full(!csv)} /> CSV
          </label>
        )}
        {notice}
        <button onClick={() => exportReport().catch(e => setNotice(dataError(t, e)))}>
          {t("stand.Report")} · MD + JSON
        </button>
        {(report.table || report.quantity?.unitsCompatible) && (
          <button
            onClick={async () => {
              try {
                const snapshot = await rpc("comparison.snapshot.create", { refs, query: params, confirmed });
                setNotice(t("stand.snapshotSaved") + " · " + snapshot.snapshotId.slice(0, 12));
              } catch (e) {
                setNotice(errorText(t, e));
              }
            }}
          >
            {t("stand.saveSnapshot")}
          </button>
        )}
        <button onClick={() => refresh(n => n + 1)}>{t("stand.Refresh")}</button>
      </div>
      {report.reason === "confirm_semantics" ? (
        <button onClick={() => confirm(true)}>{t("stand.Confirmmatchingquantities")}</button>
      ) : (
        report.reason && (
          <p role="alert">
            ⚠ {report.reason === "open_blocking_objections" ? t("inspector.compareObjection") : report.reason}
          </p>
        )
      )}
      {report.quantity && (
        <>
          <Fields data={report.quantity} />
          {report.quantity.intervalsOverlap != null && (
            <small>{t("stand.Intervaloverlapdoesnotestablishequivalence")}</small>
          )}
        </>
      )}
      {report.allowed && table && figure && (
        <SeriesColumns
          {...{ figure, apply, params, t, client }}
          columns={table.columns}
          figureRef={refs[figure === a ? 0 : 1]}
        />
      )}
      {a.kind === "table" && b.kind === "table" && report.allowed && (
        <TableOptions a={a.columns} b={b.columns} {...{ params, apply, t }} />
      )}
      {token && report.table && <Rows key={token} {...{ rpc, t, apply, params, token, table: report.table }} />}
      {same && ["figure", "metrics"].includes(a.kind) && report.allowed && (
        <Overlay {...{ sides, refs, t, client, rpc }} />
      )}
      {result && <Fields data={result} />}
      {same && ["custom", "proof"].includes(a.kind) && <TextDiff {...{ refs, sides, client }} />}
      <div className="d-pair">
        {refs.map((r, i) => (
          <section key={keyOf(r)}>
            <strong>{"AB"[i]}</strong>
            {report.statuses[i] && <Fields data={{ ...report.statuses[i] }} />}
            <details>
              <summary>{t("stand.Viewresult")}</summary>
              <Deferred item={r} />
            </details>
          </section>
        ))}
      </div>
    </>
  );
}
function Deferred({ item }: { item: Ref }) {
  const ref = React.useRef<HTMLDivElement>(null),
    [show, set] = useState(false);
  useEffect(() => {
    const e = ref.current!.closest("details")!,
      f = () => set(e.open);
    e.addEventListener("toggle", f);
    return () => e.removeEventListener("toggle", f);
  }, []);
  return <div ref={ref}>{show && <Resource item={item} />}</div>;
}
type Description = Record<string, unknown> & { metrics?: Record<string, unknown>[] };
function describe(a: Side, b: Side, allowed: boolean): Description {
  const base = {
    kindA: a.kind,
    kindB: b.kind,
    identical: a.digest === b.digest,
  };
  if (a.kind === "metrics" && b.kind === "metrics") {
    const sameSplit = a.splitDigest === b.splitDigest;
    const rows = Object.entries(a.definitions ?? {}).map(([k, d]) => {
      const matches = Object.entries(b.definitions ?? {}).filter(
        ([, m]) => m.id === d.id && m.split === d.split && d.unit === m.unit,
      );
      if (matches.length !== 1 || !allowed) return { id: d.id, comparable: false };
      const [key, other] = matches[0],
        delta = b.scalars[key] - a.scalars[k];
      return {
        id: d.id,
        split: d.split,
        A: a.scalars[k],
        B: b.scalars[key],
        delta,
        improved:
          sameSplit && d.direction === other.direction && d.direction !== "neutral"
            ? d.direction === "maximize"
              ? delta > 0
              : delta < 0
            : null,
      };
    });
    return {
      ...base,
      split: sameSplit ? "=" : "⚠ splitDigest ≠",
      metrics: rows,
      backend: [a.backend, b.backend],
      device: [a.device, b.device],
      seed: [a.seed, b.seed],
      hyperparameters: [a.hyperparameters, b.hyperparameters],
    };
  }
  if (a.kind === "proof" && b.kind === "proof")
    return {
      ...base,
      theorem: [a.theorem, b.theorem],
      toolchain: [a.toolchain, b.toolchain],
      added: b.axioms.filter(x => !a.axioms.includes(x)),
      removed: a.axioms.filter(x => !b.axioms.includes(x)),
      sorry: [a.sorryCount, b.sorryCount],
      native_decide: [a.usesNativeDecide, b.usesNativeDecide],
      source: [a.sourceDigest, b.sourceDigest],
    };
  if (a.kind === "table" && b.kind === "table") return { ...base, schemaA: a.columns, schemaB: b.columns };
  if (a.kind !== b.kind) return base;
  return {
    ...base,
    bytes: [a.bytes, b.bytes],
    mediaType: [a, b].map(side => ("mediaType" in side ? side.mediaType : undefined)),
  };
}
type RowsProps = ComparisonProps & {
  table: NonNullable<RpcResultOf<"graph.compare.v2">["table"]>;
  token: string;
  rpc: Send;
};
function Rows({ table, token, t, rpc, apply, params }: RowsProps) {
  const [offset, page] = useState(0);
  const { value, waiting } = useLoad(t, String(offset), () =>
    offset ? rpc("comparison.page", { token, offset }) : Promise.resolve(table.rows),
  );
  const [a, setA] = useState(""),
    [b, setB] = useState("");
  return (
    <>
      <div data-testid="matched-rows" data-count={table.counts.matched ?? 0}>
        <Fields data={table.counts} />
      </div>
      {(table.counts.matched ?? 0) === 0 && (
        <div className="muted" data-testid="comparison-no-matches">
          {t("stand.noMatchedRows")}
        </div>
      )}
      {params?.time && (
        <div className="sc-row">
          <input type="number" placeholder={t("stand.rowA")} value={a} onChange={e => setA(e.target.value)} />
          <input type="number" placeholder={t("stand.rowB")} value={b} onChange={e => setB(e.target.value)} />
          <button
            disabled={!a || !b}
            onClick={() => apply({ ...params, manual: { ...params.manual, [a]: Number(b) } })}
          >
            {t("stand.Pairrows")}
          </button>
        </div>
      )}
      <div className="sc-scroll">
        {!value ? (
          waiting
        ) : (
          <table>
            <thead>
              <tr>
                {Object.keys(value[0] ?? {}).map(k => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {value.map((row, i) => (
                <tr key={i}>
                  {Object.values(row).map((v, j) => (
                    <td key={j}>{String(v ?? "—")}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <button
        aria-label={t("a11y.previousPage")}
        title={t("a11y.previousPage")}
        disabled={offset === 0}
        onClick={() => page(offset - 100)}
      >
        ←
      </button>{" "}
      {offset} / {table.counts.diff}{" "}
      <button
        aria-label={t("a11y.nextPage")}
        title={t("a11y.nextPage")}
        disabled={offset + 100 >= table.counts.diff}
        onClick={() => page(offset + 100)}
      >
        →
      </button>
    </>
  );
}
type SidesProps = { sides: Side[]; refs: Pair<Ref>; client: WsTransportClient | null };
function Overlay({ sides, refs, t, client, rpc }: SidesProps & { t: Translate; rpc: Send }) {
  const { value, waiting } = useLoad(t, JSON.stringify(refs), async (): Promise<PlotData | null> => {
    const [a, b] = await Promise.all(
      sides.map(async (s, i): Promise<ScientificPlotPayload | null> => {
        const read = requestsOf(client, refs[i].projectId);
        if (s.kind === "figure" && s.seriesDigest) return artifact(read, partOf(refs[i], s.seriesDigest), t, "series");
        if (s.kind === "metrics" && s.curvesDigest)
          return plotOf(await artifact(read, partOf(refs[i], s.curvesDigest), t, "curves"));
        return null;
      }),
    );
    if (!a || !b || a.xAxis.semanticId !== b.xAxis.semanticId || a.yAxis.semanticId !== b.yAxis.semanticId) return null;
    const cv = await rpc("plot.convertAxes", {
      left: { xAxis: a.xAxis, yAxis: a.yAxis },
      right: { xAxis: b.xAxis, yAxis: b.yAxis },
    });
    if (!cv) return null;
    const [x, y] = cv,
      convert = <L extends (number | null)[] | null | undefined>(xs: L, c: { scale: number; offset: number }) =>
        xs?.map(n => (n == null ? null : n * c.scale + c.offset));
    return {
      ...a,
      title: "A ↔ B",
      series: [a, b].flatMap((p, i) =>
        p.series.map(s => ({
          ...s,
          id: i + ":" + s.id,
          label: "AB"[i] + " · " + s.label,
          ...(i
            ? {
                x: convert(s.x, x),
                y: convert(s.y, y),
                yLow: convert(s.yLow, y),
                yHigh: convert(s.yHigh, y),
                yErr: convert(s.yErr, { offset: 0, scale: Math.abs(y.scale) }),
              }
            : {}),
        })),
      ),
    };
  });
  return value === undefined ? (
    waiting
  ) : value ? (
    <Plot identity={JSON.stringify(refs)} source={{ refs }} t={t} data={value} />
  ) : (
    <p>{t("stand.Nocompatiblenumericalaxes")}</p>
  );
}

export function ContextInspector({ tab: current }: { tab: Tab }) {
  const { t, point, client, projects, chat, open } = useDesk();
  const [side, select] = useState(0);
  const item: Ref = side && current.right ? current.right : current.left;
  const itemProject = projects.find(p => p.projectId === item.projectId);
  const { value, waiting } = useLoad(t, keyOf(item), () => load(requestsOf(client, item.projectId), item));
  return (
    <div className="desk sci">
      <button onClick={() => chat()}>← {t("stand.Backtochat")}</button>
      {current.right && (
        <div className="sc-row">
          {["A", "B"].map((k, i) => (
            <button key={k} aria-pressed={side === i} onClick={() => select(i)}>
              {k}
            </button>
          ))}
        </div>
      )}
      <h3>{item.label}</h3>
      <small>
        {itemProject && formatProjectDisplayName(t, itemProject.root, projects)} · {item.projectId.slice(0, 8)}
      </small>
      {point && <Fields data={point} />}
      <Fields
        data={{
          attempt: item.attemptId,
          revision: item.revision ?? item.inputRevision,
          sha256: item.digest,
        }}
      />
      {!current.compare && <button onClick={() => open(item, true)}>{t("stand.Compare")}</button>}
      {!value ? (
        waiting
      ) : !("manifest" in value) ? (
        <Fields data={{ columns: value.columns, rows: value.rowCount }} />
      ) : (
        <>
          {value.staleExplanation && <Fields data={{ stale: value.staleExplanation }} />}
          <Fields
            data={{
              checks: value.manifest.checks,
              objections: value.objections,
            }}
          />
          <details>
            <summary>{t("stand.Provenance")}</summary>
            <Fields data={{ lineage: value.lineage, environment: value.environment }} />
          </details>
        </>
      )}
    </div>
  );
}

/** Where the two texts differ: the number of a line or the path in the JSON, and what each side has there. */
type Change = [place: string | number, a?: string, b?: string];
type Tree = Record<string, unknown>;
function TextDiff({ refs, sides, client }: SidesProps) {
  const { t } = useDesk();
  const { value, waiting } = useLoad(t, JSON.stringify(refs), async () => {
    const [a, b] = await Promise.all(
      sides.map((s, i) => {
        const proof = s.kind === "proof";
        const part = partOf(refs[i], proof ? s.sourceDigest : s.digest);
        return artifact(requestsOf(client, refs[i].projectId), part, t, proof ? "source" : "content");
      }),
    );
    const displays = sides.map(s => (s.kind === "custom" ? s.display : null));
    if (displays.includes("download")) return [];
    const changes: Change[] = [];
    if (displays.every(display => display === "json")) {
      function walk(x: unknown, y: unknown, path: string, depth: number) {
        if (changes.length >= 1000 || Object.is(x, y)) return;
        if (
          depth < 40 &&
          x &&
          y &&
          typeof x === "object" &&
          typeof y === "object" &&
          Array.isArray(x) === Array.isArray(y)
        ) {
          for (const k of new Set([...Object.keys(x), ...Object.keys(y)]))
            walk(
              Object.hasOwn(x, k) ? (x as Tree)[k] : undefined,
              Object.hasOwn(y, k) ? (y as Tree)[k] : undefined,
              path + "/" + k.replaceAll("~", "~0").replaceAll("/", "~1"),
              depth + 1,
            );
        } else changes.push([path, JSON.stringify(x)?.slice(0, 1024), JSON.stringify(y)?.slice(0, 1024)]);
      }
      walk(JSON.parse(a), JSON.parse(b), "", 0);
    } else {
      const x = a.split("\n"),
        y = b.split("\n");
      for (let i = 0; i < Math.max(x.length, y.length) && changes.length < 1000; i++)
        if (x[i] !== y[i]) changes.push([i + 1, x[i]?.slice(0, 1024), y[i]?.slice(0, 1024)]);
    }
    return changes;
  });
  return value ? (
    <div className="sc-scroll">
      <table>
        <tbody>
          {value.map(([k, x, y]) => (
            <tr key={k}>
              <th>{k}</th>
              <td>− {x}</td>
              <td>+ {y}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {value.length === 1000 && "1000+ …"}
    </div>
  ) : (
    waiting
  );
}
