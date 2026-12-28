import type { ClientOutboxEntry, Decision, Receipt } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { setAlert, setNotice } from "../store/banners.ts";
import { forgetReasons, useDecisions } from "../store/decisions.ts";
import { sendDecision } from "../store/projectCommands.ts";
import { openProjectId, ownResults, shownResults, useProjectData } from "../store/projectData.ts";
import { decideObjection, reconcileOutbox } from "../store/projectQueries.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { WsTransportClient } from "../transport/client.ts";
import { receiptText } from "./decisionText.ts";
import type { Command, Dispatcher } from "./dispatcher.ts";
import { errorText, failureText } from "./errorText.ts";
import { buildDecisionEntry, buildWithdrawalEntry, DecisionHold, SerialReviewSender } from "./reviewDecision.ts";

export type DecisionCommands = ReturnType<typeof createDecisionCommands>;

/** Decisions about results: the hold with Undo, withdrawals, the outbox, and objections. */
export function createDecisionCommands(to: {
  dispatch: Dispatcher["dispatch"];
  client: () => Pick<WsTransportClient, "request"> | null;
  t: Translate;
  refreshResults: (projectId: string) => Promise<void>;
  refreshInbox: () => Promise<void>;
}) {
  const { dispatch, t, refreshResults, refreshInbox } = to;
  const { setBusy } = useAppStore.getState();
  let sending = false;

  const committed = (projectId: string, receipt: Receipt) => {
    forgetReasons(projectId, receipt.candidate);
    setNotice(receiptText(t, receipt), projectId);
  };

  // Runs one review send. SerialReviewSender makes sure only one runs at a time (FUN-02).
  const sendReview = async (entry: ClientOutboxEntry, isRetry: boolean) => {
    const { projectId, candidate, requestId } = entry;
    const send = async (command: Command) => {
      sending = true;
      setBusy(true);
      setAlert("");
      setNotice("");
      try {
        await sendDecision(command, entry, isRetry, {
          committed: async receipt => {
            committed(projectId, receipt);
            await Promise.all([refreshResults(projectId), refreshInbox()]);
          },
          refused: (code, message, winning) => {
            const conflict = code === "REVIEW_CONFLICT" ? t("decision.notRecorded") : undefined;
            const text = failureText(t, { code, message }, conflict);
            setAlert(winning?.decision ? `${text} · ${receiptText(t, winning)}` : text, projectId);
          },
          needsReason: () => setAlert(t("decision.legacyRejectCleared", { candidate, requestId }), projectId),
          unknown: err => setAlert(t("notice.reviewStatusCheck", { message: errorText(t, err) }), projectId),
        });
      } finally {
        sending = false;
        setBusy(false);
      }
    };
    await dispatch(send, { project: projectId });
  };

  // Sends one review at a time; a decision that becomes ready while another is in flight is queued, not dropped.
  const sender = new SerialReviewSender(sendReview);
  const hold = new DecisionHold(entry => {
    // Fail closed: a held decision only ever commits for the project that is still open.
    if (entry.projectId !== openProjectId()) {
      setNotice(t("decision.droppedNotActive", { candidate: entry.candidate }), null);
      return;
    }
    void sender.submit(entry, false);
  });
  /** The results that the user sees, if they are all of the open project: a decision may follow from its graph too. */
  const ownSummary = () => {
    const data = useProjectData.getState();
    const { summary } = shownResults(data);
    return summary && ownResults(data) === summary.projectId ? summary : null;
  };

  return {
    /** The window shows the hold from now on. Returns what ends that. */
    start: () => {
      const off = hold.subscribe(held => useDecisions.setState({ held }));
      // Closing the window during the hold sends nothing: the held decision only ever lived in memory.
      return () => {
        off();
        hold.dispose();
      };
    },

    /** FUN-02: the user confirmed a decision. Hold it for 10 s; returns false if nothing was held. */
    decide: (candidate: string, decision: Decision, returnFocusTo: string): boolean => {
      const summary = ownSummary();
      if (!summary) return false;
      const reason = useDecisions.getState().reasons[summary.projectId]?.[candidate];
      const entry = buildDecisionEntry(summary, candidate, decision, reason, crypto.randomUUID(), new Date());
      if (!entry) return false;
      useDecisions.setState({ returnFocusTo });
      return hold.hold(entry);
    },

    /**
     * The user confirmed the withdrawal of a decision (#110). It is sent at once: a withdrawn decision can be made again.
     * Returns false if nothing is sent.
     */
    withdraw: (candidate: string): boolean => {
      const summary = ownSummary();
      if (!summary || hold.current || sender.sending) return false;
      const reason = useDecisions.getState().withdrawReasons[summary.projectId]?.[candidate];
      const entry = buildWithdrawalEntry(summary, candidate, reason, crypto.randomUUID(), new Date());
      if (!entry) return false;
      void sender.submit(entry);
      return true;
    },

    undo: () => {
      const undone = hold.undo();
      if (undone) setNotice(t("decision.undone", { candidate: undone.candidate }), undone.projectId);
    },
    sendNow: () => void hold.sendNow(),
    isHolding: () => hold.current !== null,

    /**
     * FUN-02: a project switch is starting. Drop a held decision that belongs to another project now, synchronously,
     * before anything is awaited, so its timer cannot fire mid-switch. `null` means the target is not known yet (a
     * project or sample is about to be opened), and any held decision is dropped.
     */
    dropForSwitch: (targetProjectId: string | null) => {
      const dropped = targetProjectId === null ? hold.undo() : hold.dropUnlessProject(targetProjectId);
      if (dropped) {
        // Not tied to a project, so it stays visible while the switch is still loading and after it.
        setNotice(t("decision.droppedOnSwitch", { candidate: dropped.candidate }), null);
      }
    },
    /** A held decision for a closed project can no longer be sent: its bar goes now, not when the timer ends (FUN-02). */
    dropForClosed: (projectId: string) => {
      if (hold.current?.entry.projectId !== projectId) return;
      const { candidate } = hold.current.entry;
      hold.undo();
      setNotice(t("decision.droppedNotActive", { candidate }), null);
    },

    /** The user sends a decision or a withdrawal from the outbox again. */
    retry: (entry: ClientOutboxEntry) => void sender.submit(entry, true),
    refreshOutbox: async (projectId: string) => {
      const client = to.client();
      if (!client || sending) return;
      await reconcileOutbox(client, projectId, receipt => {
        setAlert("");
        committed(projectId, receipt);
      });
    },

    decideObjection: (
      projectId: string,
      reviewId: string,
      objectionId: string,
      status: "addressed" | "waived" | "rejected",
      reason: string,
      resolvedByAttempt?: string,
    ) => {
      const decision = {
        reviewId,
        objectionId,
        status,
        reason: reason.trim(),
        ...(resolvedByAttempt ? { resolvedByAttempt } : {}),
      };
      const decide = async ({ client }: Command) => {
        if (!(await decideObjection(client, projectId, decision))) return;
        await Promise.all([refreshResults(projectId), refreshInbox()]);
      };
      return dispatch(decide, { project: projectId });
    },
  };
}
