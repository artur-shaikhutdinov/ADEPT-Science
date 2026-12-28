import type {
  ClientOutboxEntry,
  DecisionHistoryEntry,
  DecisionStatus,
  Receipt,
} from "../../../../packages/contracts/src/browser.ts";
import type { Locale, Translate } from "../i18n/index.ts";

export function decisionText(t: Translate, decision: DecisionStatus): string {
  if (decision === "Withdrawn") return t("inspector.statusWithdrawn");
  return t(decision === "Accepted" ? "inspector.statusAccepted" : "inspector.statusRejected");
}

/**
 * One line of the journal about a result: a decision, or the withdrawal of one (#110). With `locale` it also says when, unless
 * the event was written without a time (FUN-02).
 */
export function receiptText(t: Translate, r: Receipt | DecisionHistoryEntry, locale?: Locale): string {
  const { candidate, seq } = r;
  const actor = r.actor ?? "unknown";
  const at = locale && r.at ? Date.parse(r.at) : NaN;
  const time = Number.isFinite(at) ? new Date(at).toLocaleString(locale) : null;
  if (r.decision === "Withdrawn") {
    return time
      ? t("inspector.withdrawalLineAt", { candidate, actor, time, seq })
      : t("inspector.withdrawalLine", { candidate, actor, seq });
  }
  const decided = { candidate, decision: decisionText(t, r.decision).toLowerCase(), actor, seq };
  return time ? t("inspector.receiptLineAt", { ...decided, time }) : t("inspector.receiptLine", decided);
}

/** The same with its reason, for the places that show the whole decision. */
export function decisionLine(t: Translate, r: Receipt | DecisionHistoryEntry, locale: Locale): string {
  const line = receiptText(t, r, locale);
  return r.reason ? `${line} · ${t("inspector.receiptReason", { reason: r.reason })}` : line;
}

/** What still waits for an answer of the host. */
export function outboxText(t: Translate, entry: ClientOutboxEntry, requestId = entry.requestId): string {
  const { candidate, decision } = entry;
  if (decision === "Withdrawn") return t("inspector.noWithdrawalReceipt", { candidate, requestId });
  return t("inspector.noReceipt", { decision: decisionText(t, decision).toLowerCase(), candidate, requestId });
}

export const retryText = (t: Translate, { decision }: ClientOutboxEntry) =>
  t(decision === "Withdrawn" ? "inspector.retryWithdrawal" : "inspector.retryOriginal");
