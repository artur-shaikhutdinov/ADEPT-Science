import { create } from "zustand";
import type {
  ApprovalHistoryItem,
  ClientOutboxEntry,
  EvidencePacketPreview,
  GraphSnapshot,
  ProjectSummary,
  QueuedTurnItem,
  RpcResultOf,
  TerminalDataEvent,
  WireRecord,
  WorkspaceDiffResult,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceGitStatus,
} from "../../../../packages/contracts/src/index.ts";
import type { WorkbenchItem } from "../components/CenterStage.tsx";
import type { ReviewConflictBanner } from "../components/RightInspector.tsx";
import type { TerminalChunk } from "../components/TerminalPane.tsx";
import type { ComparedPair, ComparedResults } from "../lib/comparedResults.ts";
import { AnswerOrder } from "../lib/hostState.ts";
import { stripAnsi } from "../lib/terminalText.ts";

export type ProjectTerminal = {
  terminalId: string | null;
  /** Its shell is being ended. It is still shown, but nothing goes to it any more. */
  closing: boolean;
  streamId: string | null;
  /** The last text that is shown. */
  last: { generation: number; seq: number };
  chunks: TerminalChunk[];
  output: string;
};

/** What this window has of one project from the host. Its chats are in `useAppStore`. */
export type ProjectData = {
  summary: ProjectSummary | null;
  graph: GraphSnapshot | null;
  syncedAt: string | null;
  /** The last event of the journal that this window knows. */
  sequence: number;
  outbox: ClientOutboxEntry[];
  reviewConflict: ReviewConflictBanner | null;
  selectedAttemptId: string | null;
  /** The attempt that the inspector shows. */
  evidence: RpcResultOf<"graph.evidence.get"> | null;
  compared: ComparedPair & ComparedResults;
  /** The dialog for a review is open, and shows this packet as soon as it has come. `asked` is from `ask`. */
  packet: { asked: number; preview: EvidencePacketPreview | null } | null;
  /** The approvals of the chat that was open when they were asked for, from the journal. */
  approvals: { threadId: string; items: ApprovalHistoryItem[] } | null;
  files: WorkspaceFileEntry[];
  gitStatus: WorkspaceGitStatus | null;
  diff: WorkspaceDiffResult | null;
  selectedFile: WorkspaceFileContent | null;
  wire: WireRecord[];
  terminal: ProjectTerminal;
  /** The messages that wait for the end of a running turn, as the host has them. They are not in their chats yet. */
  queue: QueuedTurnItem[];
  /** Why the host cannot save the chats, or null. Each opening tells it again. */
  chatsNotSaved: string | null;
  /** What the centre shows if the project has no chat, for example after quick checks. */
  unsavedCards: WorkbenchItem[];
};

type Results = Pick<ProjectData, "summary" | "graph" | "syncedAt">;

export const NO_TERMINAL: ProjectTerminal = {
  terminalId: null,
  closing: false,
  streamId: null,
  last: { generation: 0, seq: 0 },
  chunks: [],
  output: "",
};
const NO_RESULTS: Results = { summary: null, graph: null, syncedAt: null };
const NOTHING_COMPARED = { leftId: "", rightId: "", comparison: null, left: null, right: null };
/** What a project starts with each time it is opened or left. The rest stays for when it is opened again. Its terminal
 *  goes only when another project is opened: after a lost connection its shell still runs. */
const FRESH = {
  ...NO_RESULTS,
  reviewConflict: null,
  selectedAttemptId: null,
  evidence: null,
  compared: NOTHING_COMPARED,
  wire: [],
  terminal: NO_TERMINAL,
  queue: [],
  unsavedCards: [],
};
/** The dialog for a review stays if the same project is opened again, after a lost connection. */
const LEFT = { ...FRESH, packet: null };
const EMPTY: ProjectData = {
  ...LEFT,
  sequence: 0,
  chatsNotSaved: null,
  outbox: [],
  approvals: null,
  files: [],
  gitStatus: null,
  diff: null,
  selectedFile: null,
};

/** What is asked for again while an earlier answer may still be on its way. */
type Part = "workspace" | "file" | "compared" | "approvals";
type Change = Partial<ProjectData> | ((data: ProjectData) => Partial<ProjectData>);

export type ProjectDataState = {
  /** The project that is open. */
  activeProjectId: string | null;
  byProject: Record<string, ProjectData>;
  /** What was on the screen when the open project was opened. It stays until the first answer for that project. */
  before: Results;

  openProject: (projectId: string) => void;
  /** The last project was closed. */
  leaveProject: () => void;
  /** The host has closed this project. It may still be on the screen. */
  forgetProject: (projectId: string) => void;
  of: (projectId: string) => ProjectData;
  /**
   * Changes what is known of a project, whichever is open: a late answer is never shown in another project. A project that
   * is closed, or was never open, takes nothing.
   */
  change: (projectId: string, change: Change) => void;
  /** Call this when a request is sent; the number is for `answer`. */
  ask: () => number;
  /** The same for an answer that may come after that of a later request for the same `part`. The older one is left out. */
  answer: (projectId: string, part: Part, asked: number, change: Change) => void;
  addWireRecord: (projectId: string, record: WireRecord) => void;
  /** All that waits in one session now. What waits in the others stays. */
  showQueue: (projectId: string, sessionId: string, waiting: QueuedTurnItem[]) => void;
  /** Adds the text of a terminal that is shown. Text that has come before is left out. */
  addTerminalText: (event: TerminalDataEvent) => void;
};

const order = new AnswerOrder();

export const useProjectData = create<ProjectDataState>((set, get) => ({
  activeProjectId: null,
  byProject: {},
  before: NO_RESULTS,

  openProject: projectId =>
    set(s => {
      const left = s.activeProjectId;
      return {
        activeProjectId: projectId,
        before: shownResults(s),
        byProject: {
          ...s.byProject,
          ...(left && s.byProject[left] ? { [left]: { ...s.byProject[left], ...LEFT } } : {}),
          [projectId]: {
            ...(s.byProject[projectId] ?? EMPTY),
            ...FRESH,
            ...(left === projectId ? { terminal: { ...s.byProject[projectId].terminal, streamId: null } } : {}),
          },
        },
      };
    }),

  leaveProject: () =>
    set(s => ({ activeProjectId: null, before: { ...NO_RESULTS, syncedAt: shownResults(s).syncedAt } })),

  forgetProject: projectId => {
    if (get().activeProjectId === projectId) return get().change(projectId, { sequence: 0 });
    set(s => {
      const { [projectId]: _, ...byProject } = s.byProject;
      return { byProject };
    });
  },

  of: projectId => get().byProject[projectId] ?? EMPTY,

  change: (projectId, change) =>
    set(s => {
      const data = s.byProject[projectId];
      if (!data) return s;
      const next = typeof change === "function" ? change(data) : change;
      return { byProject: { ...s.byProject, [projectId]: { ...data, ...next } } };
    }),

  ask: () => order.ask(),

  answer: (projectId, part, asked, change) => {
    if (order.takes(`${projectId}/${part}`, asked)) get().change(projectId, change);
  },

  addWireRecord: (projectId, record) =>
    get().change(projectId, ({ wire }) => ({ wire: [...wire.slice(-150), record] })),

  showQueue: (projectId, sessionId, waiting) =>
    get().change(projectId, ({ queue }) => ({
      queue: [...queue.filter(item => item.sessionId !== sessionId), ...waiting],
    })),

  addTerminalText: ({ projectId, terminalId, data, seq, ptyGeneration: generation }) => {
    const { terminal } = get().of(projectId);
    if (!terminal.terminalId || terminal.terminalId !== terminalId) return;
    const { last, chunks, output } = terminal;
    if (generation === last.generation && seq <= last.seq && seq > 0) return;
    const text = data
      ? {
          // What a new shell writes does not go under the text of the one before.
          chunks: [
            ...(generation === last.generation ? chunks.slice(-800) : []),
            { seq, data, ptyGeneration: generation },
          ],
          output: (output + stripAnsi(data)).slice(-128000),
        }
      : {};
    get().change(projectId, { terminal: { ...terminal, last: { generation, seq }, ...text } });
  },
}));

/** The project that is open now. A component that shows it reads `activeProjectId` from the store instead. */
export const openProjectId = () => useProjectData.getState().activeProjectId;

/** The open project, or an empty one. */
export const openData = (s: ProjectDataState): ProjectData =>
  (s.activeProjectId && s.byProject[s.activeProjectId]) || EMPTY;

/**
 * The open project, if all results on the screen are its own. Until its first answers they are those of the project
 * before, at first both and then only the graph, and then nothing on the screen may go into a command.
 */
export function ownResults(s: ProjectDataState): string | null {
  const { summary, graph } = shownResults(s);
  const own = (results: { projectId: string } | null) => !results || results.projectId === s.activeProjectId;
  return own(summary) && own(graph) ? s.activeProjectId : null;
}

/** The results on the screen: those of the open project, and until they come, those that were there before. */
export function shownResults(s: ProjectDataState): Results {
  const { summary, graph, syncedAt } = openData(s);
  return {
    summary: summary ?? s.before.summary,
    graph: graph ?? s.before.graph,
    syncedAt: syncedAt ?? s.before.syncedAt,
  };
}
