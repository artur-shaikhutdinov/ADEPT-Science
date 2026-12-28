import type { ClientApprovalDecision, InboxItem } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { setAlert } from "../store/banners.ts";
import { showChat } from "../store/chats.ts";
import { beginDeciding, endDeciding } from "../store/decidingApprovals.ts";
import { historyChanged, selection, useNavigation } from "../store/navigation.ts";
import { openProjectId, useProjectData } from "../store/projectData.ts";
import { loadProjectList } from "../store/projectList.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { WsTransportClient } from "../transport/client.ts";
import type { ApprovalClick, ApprovalTarget } from "./approvalNotice.ts";
import type { Dispatcher } from "./dispatcher.ts";
import { errorText } from "./errorText.ts";
import type { layoutOf } from "./layout.ts";
import type { NavigationCommands } from "./navigationCommands.ts";

export type NeedsYouCommands = ReturnType<typeof createNeedsYouCommands>;

/** What waits for the user, in any project: approvals, and the way to everything else in Needs You. */
export function createNeedsYouCommands(to: {
  dispatch: Dispatcher["dispatch"];
  client: () => Pick<WsTransportClient, "request"> | null;
  t: Translate;
  navigation: Pick<NavigationCommands, "loadEvidence">;
  /**
   * `selectProject` also finishes a sample that became ready in the background. Both resolve with false if the project
   * could not be opened. The user knows that already.
   */
  openProject: (projectId: string) => Promise<boolean>;
  selectProject: (projectId: string) => Promise<boolean>;
  refreshInbox: () => Promise<void>;
  refreshApprovals: (projectId: string) => Promise<void>;
  layout: () => ReturnType<typeof layoutOf>;
  /** Brings the approval in the chat into view. */
  revealApproval: () => void;
  /** The window comes to the front: a decision from a notification did not go through. */
  decisionFailed: () => void;
}) {
  const { t, refreshInbox, refreshApprovals } = to;
  const { setInspectorTab, setLeftRailOpen, setRightRailOpen, setViewMode } = useAppStore.getState();

  // One handler for Needs You, the chat card and the notifications, so all act on the same host approval and are busy
  // together. Resolves with the error, if the decision was refused or not sent.
  const decide = async (
    projectId: string,
    approvalId: string,
    decision: ClientApprovalDecision,
    reason?: string | null,
  ): Promise<string | null> => {
    const key = `${projectId}::${approvalId}`;
    if (!to.client()) return t("approval.notSent");
    if (!beginDeciding(key)) return null;
    let failed: string | null = null;
    await to.dispatch(
      ({ send }) => send("harness.approval.decide", { approvalId, decision, ...(reason ? { reason } : {}) }),
      { project: projectId, error: err => (failed = errorText(t, err)) },
    );
    void Promise.all([refreshInbox(), refreshApprovals(projectId)]).finally(() => endDeciding(key));
    return failed;
  };

  /** A click on an approval notification (#111): its chat, whatever the window was showing. It decides nothing. */
  const openApproval = async (approval: ApprovalTarget) => {
    const client = to.client();
    if (!client) return;
    const { leftIsOverlay, rightIsOverlay } = to.layout();
    setViewMode("workspace");
    useNavigation.setState({ graphFullscreen: false });
    if (!approval) return setLeftRailOpen(true);
    const { projectId, threadId } = approval;
    try {
      if (openProjectId() !== projectId || (threadId && !showChat(projectId, threadId))) {
        const list = await loadProjectList(client);
        if (!list.projects.some(p => p.projectId === projectId)) return;
        if (!(await to.selectProject(projectId))) return;
        // The user chose another project while this one was loading.
        if (openProjectId() !== projectId) return;
      }
      const target = selection.select({
        projectId,
        threadId,
        objectKind: "thread",
        objectId: threadId ?? "root",
        inspectorTab: "evidence",
        mode: "compact",
      });
      useNavigation.setState({ deskRestore: { target, keepThread: true } });
      historyChanged();
      if (rightIsOverlay) setRightRailOpen(false);
      if (!threadId || !showChat(projectId, threadId)) {
        // A request without a chat is only in Needs You.
        setLeftRailOpen(true);
        return;
      }
      if (leftIsOverlay) setLeftRailOpen(false);
      // The earlier decisions of the chat stand above the approval and would push it out of view again.
      await refreshApprovals(projectId);
      to.revealApproval();
    } catch (err) {
      setAlert(errorText(t, err));
    }
  };

  return {
    decide,
    openApproval,

    /** A button of an approval notification (#111). If the decision did not go through, the user has to see that. */
    decideFromNotice: async ({ projectId, threadId, approvalId, decision, reason }: ApprovalClick) => {
      const failed = await decide(projectId, approvalId, decision, reason);
      if (!failed) return;
      to.decisionFailed();
      await openApproval({ projectId, threadId });
      setAlert(failed, null);
    },

    /** The user has chosen something in Needs You: it is shown where it can be decided. */
    inspect: async (item: InboxItem) => {
      const targetTab = item.targetTab ?? (item.kind === "objection" ? "graph" : "evidence");
      if (item.projectId !== openProjectId()) {
        if (!(await to.openProject(item.projectId))) return;
        // The user chose another project while this one was loading.
        if (item.projectId !== openProjectId()) return;
      }
      if (item.kind === "plan") {
        if (item.targetThreadId) showChat(item.projectId, item.targetThreadId);
        return;
      }
      setRightRailOpen(true);
      setInspectorTab(targetTab);
      if (item.kind === "manuscript") useNavigation.setState({ paperTask: item });
      if (item.targetAttemptId) {
        useProjectData.getState().change(item.projectId, { selectedAttemptId: item.targetAttemptId });
        if (targetTab === "evidence") {
          await to.navigation.loadEvidence(item.projectId, item.targetAttemptId);
        }
      }
    },
  };
}
