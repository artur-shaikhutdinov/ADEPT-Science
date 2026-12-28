import type { ClientOutboxEntry, FailureCode, Receipt } from "../../../../packages/contracts/src/index.ts";
import type { Command } from "../lib/dispatcher.ts";
import { logError } from "../lib/logError.ts";
import { isLegacyReasonlessReject } from "../lib/reviewDecision.ts";
import { ClientRpcError } from "../transport/client.ts";
import { clearOutboxEntry, listOutboxEntries, saveOutboxEntry } from "./outbox.ts";
import { useProjectData } from "./projectData.ts";
import { readWorkspace } from "./projectQueries.ts";
import { useAppStore } from "./useAppStore.ts";

// Commands of the user about one project, as `dispatch` runs them.

/** Updates host project trust (#53) and refreshes the project list and workspace git state. */
export async function setProjectTrust(
  { client, projectId, send }: Command,
  trusted: boolean,
  refreshProjects: () => Promise<unknown>,
) {
  const result = await send("host.projects.trust.set", { trusted });
  await Promise.all([
    refreshProjects(),
    readWorkspace(client, projectId).catch(err => logError("The files of the project were not read", err)),
  ]);
  return result;
}

/** Creates a chat at the top of the list and shows it. Returns its ID. */
export async function createChat({ projectId, send }: Command, title: string): Promise<string> {
  const created = await send("thread.create", { title });
  const { getSlice, setProjectThreads } = useAppStore.getState();
  setProjectThreads(projectId, [created, ...getSlice(projectId).threads], created.threadId);
  return created.threadId;
}

/** The host has decided about the request, so to send it again changes nothing. */
const TERMINAL_CONFLICT_CODES = new Set([
  "REVIEW_CONFLICT",
  "CANDIDATE_INELIGIBLE",
  "REQUEST_ID_REUSED",
  "INVALID_REQUEST",
  "PROJECT_MISMATCH",
]);

/** What became of a decision about a result. */
type DecisionNews = {
  committed: (receipt: Receipt) => Promise<unknown>;
  /** `winning`: the decision that the host has instead, if it says so. */
  refused: (code: FailureCode, message: string, winning: Receipt | null | undefined) => void;
  needsReason: () => void;
  /** The entry stays in the outbox, since the host may have committed it. */
  unknown: (error: unknown) => void;
};

/**
 * Sends a decision about a result, or its withdrawal. It is in the outbox before it is sent, and a retry has the same request ID, so the host
 * commits it once.
 */
export async function sendDecision(
  { projectId, send }: Command,
  entry: ClientOutboxEntry,
  isRetry: boolean,
  news: DecisionNews,
): Promise<void> {
  const { requestId, candidate, decision } = entry;
  const change = useProjectData.getState().change;
  const showOutbox = async () => change(projectId, { outbox: await listOutboxEntries(projectId) });
  try {
    if (!isRetry) {
      await saveOutboxEntry(entry);
      await showOutbox();
    }
    const { bindingId, expectedAccepted, expectedTarget, reason } = entry;
    const request = { bindingId, candidate, requestId, expectedAccepted, expectedTarget };
    const receipt =
      entry.decision === "Withdrawn"
        ? await send(
            "review.withdraw",
            { ...request, withdrawnEventId: entry.withdrawnEventId, reason: entry.reason },
            { requestId },
          )
        : await send(
            "review.submit",
            { ...request, decision: entry.decision, ...(reason ? { reason } : {}) },
            { requestId },
          );
    await clearOutboxEntry(projectId, requestId);
    await showOutbox();
    await news.committed(receipt);
  } catch (err) {
    const { message } = err as Error;
    const code = err instanceof ClientRpcError ? err.failure.code : "TRANSPORT_ERROR";
    if (!TERMINAL_CONFLICT_CODES.has(code)) return news.unknown(err);
    await clearOutboxEntry(projectId, requestId);
    await showOutbox();
    if (code === "INVALID_REQUEST" && isLegacyReasonlessReject(entry)) {
      // FUN-02: an outbox entry from before reasons were required. If it was committed after all, show its
      // receipt; otherwise the host refused it, so it is gone and the user has to reject again with a reason. Without an
      // answer too: the host refuses a second decision and sends the first.
      const committed = await send("journal.receipt", { requestId }).catch(() => null);
      if (committed) await news.committed(committed);
      else news.needsReason();
      return;
    }
    const winning = err instanceof ClientRpcError ? (err.failure.details as { review?: Receipt } | null)?.review : null;
    if (code === "REVIEW_CONFLICT") {
      const winningReceipt = winning && typeof winning === "object" ? winning : null;
      change(projectId, { reviewConflict: { candidate, attemptedDecision: decision, winningReceipt, message } });
    }
    news.refused(code, message, winning);
  }
}
