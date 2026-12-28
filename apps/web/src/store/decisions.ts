import { create } from "zustand";
import type { HeldDecision } from "../lib/reviewDecision.ts";

/** By project and then by result: another project can have a result with the same ID. */
type Reasons = Record<string, Record<string, string>>;

/** What the user is deciding about the results. */
export const useDecisions = create<{
  /** Why a result is rejected, as the user has typed it. */
  reasons: Reasons;
  /** The same for the withdrawal of a decision (#110). */
  withdrawReasons: Reasons;
  // FUN-02 (#79): a confirmed decision waits here for 10 s (Undo / Send now) before it reaches the outbox.
  held: HeldDecision | null;
  // Where focus goes back to when the hold ends (the data-testid of the button that opened the confirm step).
  returnFocusTo: string | null;
}>(() => ({ reasons: {}, withdrawReasons: {}, held: null, returnFocusTo: null }));

const withReason = (all: Reasons, projectId: string, candidate: string, reason: string): Reasons => ({
  ...all,
  [projectId]: { ...all[projectId], [candidate]: reason },
});

export const setReason = (projectId: string, candidate: string, reason: string) =>
  useDecisions.setState(({ reasons }) => ({ reasons: withReason(reasons, projectId, candidate, reason) }));

export const setWithdrawReason = (projectId: string, candidate: string, reason: string) =>
  useDecisions.setState(({ withdrawReasons }) => ({
    withdrawReasons: withReason(withdrawReasons, projectId, candidate, reason),
  }));

/** The host has the decision with its reason, so the next one about this result starts without one. */
export const forgetReasons = (projectId: string, candidate: string) => {
  setReason(projectId, candidate, "");
  setWithdrawReason(projectId, candidate, "");
};
