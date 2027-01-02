import {
  TRANSFER_PROGRESS_TOPIC,
  type ChatsSaving,
  type EventRecord,
  type HostConfig,
  type InboxState,
  type NormalizedTurnEvent,
  type QueuedTurnItem,
  type ResearchThread,
  type RpcEvtFrame,
  type TerminalDataEvent,
  type TransferProgress,
  type WireRecord,
} from "../../../../packages/contracts/src/browser.ts";
import { logError } from "./logError.ts";
import type { ActiveTurnRecord, ThreadSessionRegistry } from "./sessionRegistry.ts";

/** What the host sends without being asked, by topic. */
type PushPayloads = {
  "host.inbox": InboxState;
  "host.config.changed": HostConfig;
  "journal.event": EventRecord;
  "harness.event": NormalizedTurnEvent;
  "chats.saving": ChatsSaving;
  "harness.wire": WireRecord;
  "terminal.data": TerminalDataEvent;
  [TRANSFER_PROGRESS_TOPIC]: TransferProgress;
};
type PushFrame = {
  [T in keyof PushPayloads]: Omit<RpcEvtFrame, "topic" | "payload"> & { topic: T; payload: PushPayloads[T] | null };
}[keyof PushPayloads];

/**
 * The events that leave the approvals of a project as they are. Any other one may change them, also one that this window does
 * not know.
 */
const LEAVES_APPROVALS: ReadonlySet<string> = new Set([
  "TargetChanged",
  "BindingTargetChanged",
  "RunRequested",
  "AttemptChunkCommitted",
  "AttemptTerminal",
  "ResultCommitted",
  "ReproducibilityVerified",
  "VerificationRecorded",
  "AdversarialReviewRecorded",
  "ObjectionDecided",
  "EpistemicNodeRecorded",
  "GraphNodeUpserted",
  "GraphScopeChanged",
  "GraphEdgeAdded",
  "Accepted",
  "Rejected",
  "BindingDecisionWithdrawn",
  "WorktreeGitIntent",
  "WorktreeGitCompleted",
  "WorktreeApplyRequested",
  "WorktreeApplyDecided",
  "WorktreeRemoved",
  "WorktreeRequested",
  "WorktreeSettled",
  "LeanFileChecked",
  "UnitSkillChecked",
  "SkillPolicyChanged",
  "NotebookBatchStarted",
  "NotebookBatchEnded",
  "NotebookSaved",
  "SkillCopied",
  "SkillPinned",
  "DatasetRegistered",
  "DatasetRevisionAdded",
  "ManuscriptCreated",
  "ManuscriptRevisionCommitted",
  "ManuscriptArchived",
  "ManuscriptRestored",
  "ManuscriptUpdateProposed",
  "ManuscriptUpdateDecided",
  "CitationRevisionRecorded",
  "CitationReadingConfirmed",
  "ComparisonSnapshotCreated",
  "PublicationExported",
  "ResearchBranchCreated",
  "LibraryAttachmentRegistered",
]);

type StartedTurn = Parameters<ThreadSessionRegistry["startTurn"]>[1];

export type EventTargets = {
  /** The project that is open now. */
  activeProject: () => string | null;
  /**
   * The project of a stream. The events of agents do not name their project. Those of a stream that this window has ended
   * can still be on their way when another project is open: they are left out.
   */
  projectOfStream: (streamId: string) => string | undefined;
  registry: Pick<ThreadSessionRegistry, "addText" | "findTurn" | "startTurn">;
  inbox: (state: InboxState) => void;
  settings: (config: HostConfig) => void;
  /** The journal of the open project has a new event: what was read from the project is out of date. */
  projectChanged: (projectId: string, sequence: number) => void;
  /** The approvals of the open project may have changed. */
  approvalsChanged: (projectId: string) => void;
  /** Asks the host for a chat as it is saved. */
  savedChat: (projectId: string, threadId: string) => Promise<ResearchThread>;
  settleTurns: (projectId: string, threads: ResearchThread[]) => void;
  /** Text of a turn has come. */
  showText: (turn: ActiveTurnRecord) => void;
  /** Another turn is running. */
  showTurns: () => void;
  /** All that waits in a session now. */
  queue: (projectId: string, sessionId: string, waiting: QueuedTurnItem[]) => void;
  chatsSaving: (projectId: string, saving: ChatsSaving) => void;
  wire: (projectId: string, record: WireRecord) => void;
  terminal: (event: TerminalDataEvent) => void;
  transferProgress?: (progress: TransferProgress) => void;
};

/** Takes each push frame to the state that it changes. Topics that this window does not know are left out. */
export function createEventRouter(to: EventTargets): (frame: RpcEvtFrame) => void {
  /** Shows a chat as the host has saved it. Without it, the next subscription tells. */
  const showSaved = (projectId: string, threadId: string, before: () => void) => {
    to.savedChat(projectId, threadId)
      .then(saved => {
        before();
        to.settleTurns(projectId, [saved]);
      })
      .catch(error => logError("The chat of a turn was not read", error));
  };
  /** Unless this window waits for the answer itself. */
  const showEnd = (projectId: string, turn: ActiveTurnRecord | undefined) => {
    if (turn && !turn.awaited) showSaved(projectId, turn.threadId, () => (turn.ended = true));
  };

  const journalEvent = (event: EventRecord, seq: number | undefined) => {
    const pid = to.activeProject();
    if (!pid || event.projectId !== pid) return;
    to.projectChanged(pid, seq ?? event.seq ?? 0);
    if (!LEAVES_APPROVALS.has(event.type)) to.approvalsChanged(pid);
    if (event.type === "TurnCompleted") {
      const { sessionId, turnId } = event.data as { sessionId: string; turnId: string };
      // The host has saved the answer by the time it gets this request.
      showEnd(pid, to.registry.findTurn(sessionId, turnId));
    }
  };

  const harnessEvent = (pid: string, event: NormalizedTurnEvent) => {
    if (event.type === "text.delta" && typeof event.text === "string") {
      const turn = to.registry.addText(event);
      if (turn) to.showText(turn);
    } else if (event.type === "turn.started") {
      const { threadId } = event;
      if (!threadId) return;
      // With a chat the host also says which agent it is and when the turn began.
      const take = () => to.registry.startTurn(pid, event as StartedTurn);
      if (take()) {
        to.showTurns();
        // The host has saved its message before this event. A list of chats from before this turn may come meanwhile, and
        // the turn is dropped with it: it is taken again.
        showSaved(pid, threadId, take);
      }
    } else if (event.type === "queue.changed") {
      to.queue(pid, event.sessionId, event.queue);
    } else if (event.type === "turn.unrecorded" && event.threadId) {
      // One that waited in the queue is not known here yet.
      to.registry.startTurn(pid, { ...event, threadId: event.threadId });
      showEnd(pid, to.registry.findTurn(event.sessionId, event.turnId));
    }
  };

  return raw => {
    const frame = raw as PushFrame;
    if (!frame.payload) return;
    if (frame.topic === "host.inbox") to.inbox(frame.payload);
    else if (frame.topic === "host.config.changed") to.settings(frame.payload);
    else if (frame.topic === "journal.event") journalEvent(frame.payload, frame.seq);
    else if (frame.topic === "terminal.data") to.terminal(frame.payload);
    else if (frame.topic === TRANSFER_PROGRESS_TOPIC) to.transferProgress?.(frame.payload);
    else if (frame.topic === "harness.event" || frame.topic === "chats.saving" || frame.topic === "harness.wire") {
      const pid = to.projectOfStream(frame.streamId);
      if (!pid) return;
      if (frame.topic === "harness.event") harnessEvent(pid, frame.payload);
      else if (frame.topic === "chats.saving") to.chatsSaving(pid, frame.payload);
      else to.wire(pid, frame.payload);
    }
  };
}
