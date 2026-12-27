import { create } from "zustand";
import type { HeldDecision } from "../lib/reviewDecision.ts";

/** What the user is deciding about the results. */
export const useDecisions = create<{
  /** What the user has typed, for each result. */
  reasons: Record<string, string>;
  // FUN-02 (#79): a confirmed decision waits here for 10 s (Undo / Send now) before it reaches the outbox.
  held: HeldDecision | null;
  // Where focus goes back to when the hold ends (the data-testid of the button that opened the confirm step).
  returnFocusTo: string | null;
}>(() => ({ reasons: {}, held: null, returnFocusTo: null }));

export const setReason = (candidate: string, reason: string) =>
  useDecisions.setState(({ reasons }) => ({ reasons: { ...reasons, [candidate]: reason } }));
