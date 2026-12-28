/**
 * Reconcile a pending selective apply against a fresh, host-owned observation.
 * No state here grants write access. Recheck under the worktree lock before restore.
 * An omitted entry is unknown, whereas null explicitly records a missing file.
 */
export type WorktreeObservation = {
  head: string;
  indexDigest: string;
  files: ReadonlyMap<string, string | null>;
};
export type ApplyIntent = {
  before: WorktreeObservation;
  after: ReadonlyMap<string, string | null>;
};
export type ApplyRecovery =
  | { state: "unchanged" | "applied" }
  | { state: "interrupted"; restore: string[] }
  | { state: "conflict"; reason: "head" | "index" | "files"; paths: string[] };

export function reconcileApply(intent: ApplyIntent, current: WorktreeObservation): ApplyRecovery {
  const { before, after } = intent;
  if (!after.size || after.size !== before.files.size) throw new Error("Incomplete worktree intent");
  if (current.head !== before.head) return { state: "conflict", reason: "head", paths: [] };
  if (current.indexDigest !== before.indexDigest) return { state: "conflict", reason: "index", paths: [] };
  const restore: string[] = [];
  const conflicts: string[] = [];
  let changed = 0;
  for (const [file, next] of after) {
    const previous = before.files.get(file);
    if (previous === undefined || next === undefined) throw new Error("Missing worktree preimage or target");
    const actual = current.files.get(file);
    if (actual !== previous && actual !== next) conflicts.push(file);
    if (previous === next) continue;
    changed++;
    if (actual === next) restore.push(file);
  }
  if (conflicts.length) return { state: "conflict", reason: "files", paths: conflicts };
  if (!restore.length) return { state: "unchanged" };
  if (restore.length === changed) return { state: "applied" };
  return { state: "interrupted", restore };
}
