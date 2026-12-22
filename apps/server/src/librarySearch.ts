import { setImmediate } from "node:timers/promises";
import { z } from "zod";
import type { Project } from "../../../packages/storage/src/index.ts";

// A revision event owns the search key. Never cache the record or the original
// BibTeX. A new revision has a new event, even when its citationId is unchanged.
type SearchKey = { text: string; citeKey: string; citationId: string; doi: string; arxiv: string };
const index = new WeakMap<object, SearchKey>();
// A journal event of a citation; `data.digest` names its record.
type Head = { data: Record<string, unknown> };
function load(project: Project, head: Head) {
  return JSON.parse(project.bytes(String(head.data.digest)).toString());
}
function key(project: Project, head: Head) {
  const existing = index.get(head);
  if (existing !== undefined) return existing;
  const c = load(project, head);
  const text = [c.title, c.citeKey, c.authors, c.doi, c.arxiv, c.year, c.journal].join(" ").toLowerCase();
  const value = { text, citeKey: c.citeKey, citationId: c.citationId, doi: c.doi, arxiv: c.arxiv };
  index.set(head, value);
  return value;
}

export function findCitation(project: Project, citationId: string) {
  const event = project.events.findLast(
    e =>
      (e.type === "CitationRevisionRecorded" || e.type === "CitationReadingConfirmed") &&
      (e.data.data as { logicalId: string }).logicalId === citationId,
  );
  return event ? JSON.parse(project.bytes(String(event.data.digest)).toString()) : undefined;
}

export function duplicateSource(
  project: Project,
  heads: Head[],
  id: string,
  source: Pick<SearchKey, "citeKey" | "doi" | "arxiv">,
) {
  const doi = (s: string) =>
    s
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\/(dx\.)?doi\.org\//, "");
  return heads.some(h => {
    const existing = key(project, h);
    return (
      existing.citationId !== id &&
      (existing.citeKey === source.citeKey ||
        (source.doi && doi(source.doi) === doi(existing.doi)) ||
        (source.arxiv && source.arxiv === existing.arxiv))
    );
  });
}

export const pageInput = z.strictObject({
  search: z.string().max(512).default(""),
  offset: z.number().int().nonnegative().default(0),
  limit: z.number().int().positive().max(100),
});

export async function prepareLibrarySearch(project: Project) {
  const heads = new Map<string, Head>();
  for (const event of project.events) {
    if (event.type === "CitationRevisionRecorded" || event.type === "CitationReadingConfirmed") {
      const meta = event.data.data as { logicalId: string };
      heads.set(meta.logicalId, event as unknown as Head);
    }
  }
  let start = performance.now();
  for (const head of heads.values()) {
    key(project, head);
    if (performance.now() - start >= 8) {
      await setImmediate();
      project.assertHealthy();
      start = performance.now();
    }
  }
}

export function searchLibrary(project: Project, heads: Head[], input: Record<string, unknown>) {
  const query = String(input.search ?? "")
    .trim()
    .toLowerCase();
  const matches = query ? heads.filter(h => key(project, h).text.includes(query)) : heads;
  if (input.limit === undefined) return matches.map(h => load(project, h));
  const { offset, limit } = pageInput.parse(input);
  const start = Math.min(Math.floor(Math.max(0, matches.length - 1) / limit) * limit, offset);
  const items = matches.slice(start, start + limit).map(h => {
    // Re-read and verify each selected digest even on a warm search.
    const { original, resolvedBibTeX, ...entry } = load(project, h);
    return entry;
  });
  return { items, offset: start, total: matches.length, librarySize: heads.length };
}
