import { digest } from "../../../packages/contracts/src/index.ts";

const fields = ["title", "authors", "year", "journal", "doi", "url"] as const;
type Field = (typeof fields)[number];
type Values = Partial<Record<Field, string>>;
export type SyncBase = Partial<Record<Field, string>>;

// Only advance hashes for fields that actually agree after applying this plan.
// Local-only edits must remain different from the baseline across later pulls.
export function citationPatch(base: SyncBase, current: Values, remote: Record<string, unknown>) {
  const before: Values = {};
  const change: Values = {};
  const next = { ...base };
  const conflicts: Field[] = [];
  const skipped: Field[] = [];
  const names = { title: "title", year: "date", journal: "publicationTitle", doi: "DOI", url: "url" } as const;
  for (const field of Object.keys(names) as (keyof typeof names)[]) {
    const name = names[field];
    const local = current[field] ?? "";
    const value = remote[name] ?? "";
    if (typeof value !== "string" || (name !== "title" && !(name in remote) && remote.itemType !== "journalArticle"))
      continue;
    if (local === value) {
      next[field] = digest(local);
      continue;
    }
    // Never erase a field, truncate a precise date, or undo a remote-only edit.
    if (
      !local.trim() ||
      (field === "year" && (!/^\d{4}$/.test(local) || (value && !/^\d{4}$/.test(value)))) ||
      base[field] === digest(local)
    ) {
      skipped.push(field);
      continue;
    }
    if (base[field] ? base[field] !== digest(value) : value && field !== "title") conflicts.push(field);
    before[field] = value;
    change[field] = local;
    next[field] = digest(local);
  }
  const encode = (obj: Values) =>
    Object.fromEntries(Object.entries(obj).map(([field, value]) => [names[field as keyof typeof names], value]));
  return { before: encode(before), change: encode(change), next, conflicts, skipped, retained: [] };
}

export function mergeCitation(
  base: SyncBase,
  current: Values | undefined,
  incoming: Values,
  direction: "send" | "import",
  existing: boolean,
) {
  const next = { ...base };
  const values = { ...incoming };
  const conflicts: Field[] = [];
  const retained: Field[] = [];
  for (const field of fields) {
    const local = digest(current?.[field] ?? "");
    const remote = digest(incoming[field] ?? "");
    const previous = base[field];
    if (direction === "send") {
      if (existing) throw Error("Use citationPatch for existing records");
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
  return { values, next, conflicts, retained };
}
