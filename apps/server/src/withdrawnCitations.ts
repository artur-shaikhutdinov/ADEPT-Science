import type { Receipt } from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";

/** An acceptance that a text relies on and that was withdrawn since then (#110). */
export type WithdrawnAcceptance = {
  projectId: string;
  bindingId: string;
  attemptId: string;
  artifactId: string;
  /** The acceptance. */
  receipt: Receipt;
  withdrawal: Receipt;
};

/** What `cited` relies on, if its acceptance `eventId` was withdrawn. Another acceptance after that does not change it. */
export function withdrawnAcceptance(
  project: Project,
  cited: { bindingId: string; attemptId: string; artifactId: string },
  eventId: string | undefined,
): WithdrawnAcceptance | undefined {
  const { bindingId, attemptId, artifactId } = cited;
  const history = project.bindings.get(bindingId)?.decisionHistory ?? [];
  const accepted = history.find(h => h.eventId === eventId && h.decision === "Accepted");
  const withdrawn = accepted && history.find(h => h.withdrawnEventId === accepted.eventId);
  if (!accepted || !withdrawn) return undefined;
  const { projectId } = project;
  const receiptOf = (requestId: string) => {
    const receipt = project.receipt(projectId, requestId);
    // Both entries come from events of this journal.
    if (!receipt) throw Error("No receipt for request " + requestId);
    return receipt;
  };
  return {
    projectId,
    bindingId,
    attemptId,
    artifactId,
    receipt: receiptOf(accepted.requestId),
    withdrawal: receiptOf(withdrawn.requestId),
  };
}

/** One line of plain text for the reader of an exported text. */
export function withdrawalNote({ attemptId, receipt, withdrawal }: WithdrawnAcceptance, ru = false) {
  const day = withdrawal.at ? " " + withdrawal.at.slice(0, 10) : "";
  const reason = (withdrawal.reason ?? "").replace(/\s+/g, " ").trim();
  return ru
    ? `Примечание: принятие результата ${attemptId}, на который текст ссылается как на исторический, позже отозвано${day}. ` +
        `Причина: ${reason} (принятие ${receipt.eventId}, отзыв ${withdrawal.eventId})`
    : `Note: the acceptance of result ${attemptId}, which this text cites as historical, was withdrawn later${day}. ` +
        `Reason: ${reason} (acceptance ${receipt.eventId}, withdrawal ${withdrawal.eventId})`;
}
