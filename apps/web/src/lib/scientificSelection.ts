import type { TypedArtifactKind } from "../../../../packages/contracts/src/browser.ts";
import type { Params } from "./dispatcher.ts";

export type ComparisonQuery = Params<"graph.compare.v2">["query"];

export type ScientificObjectKind =
  | "dataset"
  | "dataset_revision"
  | "manuscript_fragment"
  | "citation"
  | "claim"
  | "dead_end"
  | "thread"
  | "attempt"
  | "artifact"
  | "binding"
  | "check"
  | "review"
  | "objection"
  | "file"
  | "compare"
  | "notebook"
  | "graph";

export type InspectorTabKind = "evidence" | "manuscript" | "diff" | "graph" | "notebook";

export type GraphViewportState = { x: number; y: number; zoom: number };

export type ScientificSelection = {
  projectId: string;
  threadId: string | null;
  objectKind: ScientificObjectKind;
  objectId: string;
  revision?: string;
  inspectorTab: InspectorTabKind;
  scrollPosition?: number;
  filter?: string;
  graphViewport?: GraphViewportState;
  artifactId?: string;
  workspaceTabId?: string;
  workspaceTab?: WorkspaceTab;
  mode?: "compact" | "center" | "fullscreen";
  scienceViews?: Record<string, unknown>;
  graphView?: import("./graphScope.ts").GraphView;
  graphDepth?: 1 | 2 | 3 | "all";
  graphFullscreen?: boolean;
  focusedNodeId?: string | null;
  focusTestId?: string | null;
  compare?: {
    leftAttemptId: string;
    rightAttemptId: string;
    mode: "overlay" | "side-by-side";
  };
};

const STORAGE_KEY = "adept.scientificSelection.v1";
const MAX_HISTORY = 50;

function viewportKey(projectId: string, objectId: string): string {
  return `${projectId}::${objectId || "root"}`;
}

function sameSelection(a: ScientificSelection | null, b: ScientificSelection): boolean {
  if (!a) return false;
  return (
    a.projectId === b.projectId &&
    a.threadId === b.threadId &&
    a.artifactId === b.artifactId &&
    a.workspaceTabId === b.workspaceTabId &&
    a.mode === b.mode &&
    a.objectKind === b.objectKind &&
    a.objectId === b.objectId &&
    a.inspectorTab === b.inspectorTab &&
    (a.revision ?? "") === (b.revision ?? "") &&
    (a.graphView?.mode ?? "overview") === (b.graphView?.mode ?? "overview") &&
    a.graphView?.rootId === b.graphView?.rootId &&
    (a.graphDepth ?? 2) === (b.graphDepth ?? 2) &&
    Boolean(a.graphFullscreen) === Boolean(b.graphFullscreen) &&
    (a.focusedNodeId ?? "") === (b.focusedNodeId ?? "") &&
    (a.compare?.leftAttemptId ?? "") === (b.compare?.leftAttemptId ?? "") &&
    (a.compare?.rightAttemptId ?? "") === (b.compare?.rightAttemptId ?? "") &&
    (a.compare?.mode ?? "") === (b.compare?.mode ?? "")
  );
}

/**
 * Pure, browser-safe controller for unified ScientificSelection, Back/Forward navigation
 * (skipping deleted objects), per-(project, object) graph viewport persistence,
 * and monotonic request token guards rejecting stale RPC responses.
 */
export class ScientificSelectionManager {
  private current: ScientificSelection | null = null;
  private backStack: ScientificSelection[] = [];
  private forwardStack: ScientificSelection[] = [];
  private graphViewports = new Map<string, GraphViewportState>();
  private requestSeq = 0;
  private activeProjectId: string | null = null;
  private activeObjectId: string | null = null;

  getCurrent(): ScientificSelection | null {
    return this.current;
  }

  forgetWorkspaceTab(projectId: string, key: string) {
    const keep = (item: ScientificSelection) => item.projectId !== projectId || item.workspaceTabId !== key;
    this.backStack = this.backStack.filter(keep);
    this.forwardStack = this.forwardStack.filter(keep);
  }

  canBack(): boolean {
    return this.backStack.length > 0;
  }

  canForward(): boolean {
    return this.forwardStack.length > 0;
  }

  select(next: ScientificSelection): ScientificSelection {
    const hydrated: ScientificSelection = {
      ...next,
      graphViewport: next.graphViewport ?? this.graphViewports.get(viewportKey(next.projectId, next.objectId)),
    };
    if (this.current && !sameSelection(this.current, hydrated)) {
      this.backStack.push({ ...this.current });
      if (this.backStack.length > MAX_HISTORY) {
        this.backStack.shift();
      }
      this.forwardStack = [];
    }
    this.current = hydrated;
    this.activeProjectId = hydrated.projectId;
    this.activeObjectId = hydrated.objectId;
    if (hydrated.graphViewport) {
      this.graphViewports.set(viewportKey(hydrated.projectId, hydrated.objectId), hydrated.graphViewport);
    }
    return hydrated;
  }

  updateCurrent(patch: Partial<ScientificSelection>): ScientificSelection | null {
    if (!this.current) return null;
    this.current = { ...this.current, ...patch };
    if (patch.graphViewport) {
      this.graphViewports.set(viewportKey(this.current.projectId, this.current.objectId), patch.graphViewport);
    }
    return this.current;
  }

  setGraphViewport(projectId: string, objectId: string, vp: GraphViewportState): void {
    this.graphViewports.set(viewportKey(projectId, objectId), vp);
    if (this.current && this.current.projectId === projectId && this.current.objectId === objectId) {
      this.current = { ...this.current, graphViewport: vp };
    }
  }

  getGraphViewport(projectId: string, objectId: string): GraphViewportState | undefined {
    return this.graphViewports.get(viewportKey(projectId, objectId));
  }

  back(isValid?: (sel: ScientificSelection) => boolean): ScientificSelection | null {
    while (this.backStack.length > 0) {
      const candidate = this.backStack.pop()!;
      if (isValid && !isValid(candidate)) continue;
      if (this.current) {
        this.forwardStack.push({ ...this.current });
      }
      this.current = {
        ...candidate,
        graphViewport:
          this.graphViewports.get(viewportKey(candidate.projectId, candidate.objectId)) ?? candidate.graphViewport,
      };
      this.activeProjectId = this.current.projectId;
      this.activeObjectId = this.current.objectId;
      return this.current;
    }
    return null;
  }

  forward(isValid?: (sel: ScientificSelection) => boolean): ScientificSelection | null {
    while (this.forwardStack.length > 0) {
      const candidate = this.forwardStack.pop()!;
      if (isValid && !isValid(candidate)) continue;
      if (this.current) {
        this.backStack.push({ ...this.current });
      }
      this.current = {
        ...candidate,
        graphViewport:
          this.graphViewports.get(viewportKey(candidate.projectId, candidate.objectId)) ?? candidate.graphViewport,
      };
      this.activeProjectId = this.current.projectId;
      this.activeObjectId = this.current.objectId;
      return this.current;
    }
    return null;
  }

  /**
   * Begins an async RPC fetch scoped to (projectId, objectId).
   * Any earlier in-flight request (across projects OR R1->R2->R1 within one project)
   * will fail isCurrentRequest() and must be discarded.
   */
  beginRequest(projectId: string, objectId: string): number {
    this.activeProjectId = projectId;
    this.activeObjectId = objectId;
    return ++this.requestSeq;
  }

  invalidateProject(projectId: string): void {
    this.activeProjectId = projectId;
    this.activeObjectId = null;
    this.requestSeq++;
  }

  isCurrentRequest(token: number, projectId: string, objectId?: string): boolean {
    if (token !== this.requestSeq) return false;
    if (this.activeProjectId !== projectId) return false;
    if (objectId !== undefined && this.activeObjectId !== null && this.activeObjectId !== objectId) {
      return false;
    }
    return true;
  }

  saveToStorage(): void {
    try {
      if (typeof window === "undefined" || !this.current) return;
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(this.current));
    } catch {
      // The selection lasts as long as the window.
    }
  }

  loadFromStorage(): ScientificSelection | null {
    try {
      if (typeof window === "undefined") return null;
      const raw = window.localStorage.getItem(STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as ScientificSelection;
      if (parsed && typeof parsed.projectId === "string" && typeof parsed.objectId === "string") {
        this.current = parsed;
        this.activeProjectId = parsed.projectId;
        this.activeObjectId = parsed.objectId;
        return parsed;
      }
    } catch {
      // Nothing is selected at first, then.
    }
    return null;
  }
}

// Capture only view metadata for currently mounted scientific controls.
const views = new Map<string, () => unknown>();
let restored: Record<string, unknown> = {};
export function registerScienceView(key: string, read: () => unknown) {
  views.set(key, read);
  return () => {
    if (views.get(key) === read) views.delete(key);
  };
}
export function captureScienceViews() {
  return Object.fromEntries([...views].map(([k, get]) => [k, get()]));
}
export function restoreScienceViews(values?: Record<string, unknown>) {
  restored = values ?? {};
}
/** What `read` of `registerScienceView` gave for this key. It may come from another version of the window. */
export function initialScienceView(key: string): unknown {
  return restored[key];
}

type Named = { projectId: string; digest: string; label: string };
type NoArtifact = { attemptId?: undefined; inputRevision?: undefined };
type NoDataset = { datasetId?: undefined; revision?: undefined; schemaDigest?: undefined };
export type ArtifactRef = Named & {
  kind: TypedArtifactKind;
  attemptId: string;
  artifactId: string;
  inputRevision: string;
} & NoDataset;
export type DatasetRef = Named & {
  kind: "table";
  datasetId: string;
  revision: number;
  schemaDigest: string;
  artifactId?: undefined;
} & NoArtifact;
/** `digest` and `artifactId` are both the ID of the manuscript. */
export type ManuscriptRef = Named & { kind: "manuscript"; artifactId: string } & NoArtifact & NoDataset;
/** What a tab of the workspace shows, and what can be compared: a result or a revision of a dataset. */
export type WorkspaceRef =
  | ArtifactRef
  | DatasetRef
  | ManuscriptRef
  | (Named & { kind: "notebook"; artifactId: string } & NoArtifact & NoDataset);
export type WorkspaceTab = {
  key: string;
  left: WorkspaceRef;
  right?: WorkspaceRef | null;
  pin?: boolean;
  compare?: boolean;
  thread?: string | null;
  anchor?: { id?: string; top: number; offset: number };
  /** How the rows of the two sides belong together, as the user has chosen. */
  params?: ComparisonQuery;
};
