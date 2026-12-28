import { create } from "zustand";
import type { HeldDecision } from "../lib/reviewDecision.ts";

/** What the user is deciding about the results. */
export const useDecisions = create<{
  /** Why a result is rejected, as the user has typed it, for each result. */
  reasons: Record<string, string>;
  /** The same for the withdrawal of a decision (#110). */
  withdrawReasons: Record<string, string>;
  // FUN-02 (#79): a confirmed decision waits here for 10 s (Undo / Send now) before it reaches the outbox.
  held: HeldDecision | null;
  // Where focus goes back to when the hold ends (the data-testid of the button that opened the confirm step).
  returnFocusTo: string | null;
}>(() => ({ reasons: {}, withdrawReasons: {}, held: null, returnFocusTo: null }));

export const setReason = (candidate: string, reason: string) =>
  useDecisions.setState(({ reasons }) => ({ reasons: { ...reasons, [candidate]: reason } }));

export const setWithdrawReason = (candidate: string, reason: string) =>
  useDecisions.setState(({ withdrawReasons }) => ({ withdrawReasons: { ...withdrawReasons, [candidate]: reason } }));

/** The host has the decision with its reason, so the next one about this result starts without one. */
export const forgetReasons = (candidate: string) => {
  setReason(candidate, "");
  setWithdrawReason(candidate, "");
};
