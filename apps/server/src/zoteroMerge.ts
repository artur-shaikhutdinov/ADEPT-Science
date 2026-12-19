import { digest } from "../../../packages/contracts/src/index.ts";

const fields = ["title","authors","year","journal","doi","url"] as const;
type Field = typeof fields[number];
type Values = Partial<Record<Field,string>>;
export type SyncBase = Partial<Record<Field,string>>;

// Only advance hashes for fields that actually agree after applying this plan.
// Local-only edits must remain different from the baseline across later pulls.
export function mergeCitation(base:SyncBase, current:Values | undefined,
  incoming:Values, direction:"send"|"import", existing:boolean) {
  const next = {...base};
  const values = {...incoming};
  const conflicts:Field[] = [];
  const retained:Field[] = [];
  for (const field of fields) {
    const local = digest(current?.[field] ?? "");
    const remote = digest(incoming[field] ?? "");
    const previous = base[field];
    if (direction === "send") {
      // Existing Zotero records receive title-only patches.
      if (existing && field !== "title") continue;
      if (previous && existing && local !== remote && previous !== remote) conflicts.push(field);
      next[field] = local;
    } else if (previous && current && local !== remote && local !== previous) {
      if (remote === previous) {
        values[field] = current[field];
        retained.push(field);
        continue;
      }
      conflicts.push(field);
      next[field] = remote;
    } else {
      next[field] = remote;
    }
  }
  return {values, next, conflicts, retained};
}
