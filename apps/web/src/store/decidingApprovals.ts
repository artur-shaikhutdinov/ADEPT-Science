import { create } from "zustand";

/** UX-02: the approvals being decided (`projectId::approvalId`). */
export const useDecidingApprovals = create<{ keys: ReadonlySet<string> }>(() => ({ keys: new Set() }));

/** Returns false if this one is being decided already. */
export function beginDeciding(key: string): boolean {
  const { keys } = useDecidingApprovals.getState();
  if (keys.has(key)) return false;
  useDecidingApprovals.setState({ keys: new Set([...keys, key]) });
  return true;
}

export const endDeciding = (key: string) =>
  useDecidingApprovals.setState(({ keys }) => ({ keys: new Set([...keys].filter(k => k !== key)) }));
