import { DOMParser } from "@xmldom/xmldom";
import { z } from "zod";
import type { CitationRecord } from "../../../packages/contracts/src/paper.ts";

export const metadataRequest = z.strictObject({
  citationId: z.string().min(1).max(256),
  expectedRevision: z.number().int().positive(),
  provider: z.enum(["Crossref", "DataCite", "arXiv"]),
});
type Source = CitationRecord & { revision: number; citationId: string };
const clean = (value: unknown) =>
  String(value ?? "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
const doi = (v: string) =>
  clean(v)
    .replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "")
    .toLowerCase();
const arxiv = (v: string) => clean(v).replace(/^(?:arxiv:|https?:\/\/arxiv\.org\/abs\/)/i, "");
const limit = 2 * 1024 * 1024;

async function readResponse(response: Response) {
  if (!response.ok || !response.body) throw Error("Metadata HTTP " + response.status);
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > limit) throw Error("Metadata exceeds 2 MiB");
      chunks.push(Buffer.from(value));
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks).toString("utf8");
}

function atom(xml: string, id: string) {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error("Invalid Atom feed");
  const fail = () => {
    throw Error("Malformed Atom feed");
  };
  const doc = new DOMParser({ errorHandler: { warning: fail, error: fail, fatalError: fail } }).parseFromString(
    xml,
    "application/xml",
  );
  const ns = "http://www.w3.org/2005/Atom";
  const entries = doc.getElementsByTagNameNS(ns, "entry");
  if (entries.length !== 1) throw Error("Expected one arXiv record");
  const field = (key: string) => clean(entries[0].getElementsByTagNameNS(ns, key)[0]?.textContent);
  const found = arxiv(field("id"));
  if (found !== id && found.replace(/v\d+$/, "") !== id) throw Error("arXiv ID mismatch");
  return {
    title: field("title"),
    year: field("published").slice(0, 4),
    authors: Array.from(entries[0].getElementsByTagNameNS(ns, "author"), a =>
      clean(a.getElementsByTagNameNS(ns, "name")[0]?.textContent),
    ).join(" and "),
    journal: clean(entries[0].getElementsByTagNameNS("*", "journal_ref")[0]?.textContent),
  };
}

function registry(json: string, id: string, crossref: boolean) {
  const result = JSON.parse(json);
  const item = crossref ? result.message : result.data?.attributes;
  if (doi(item?.DOI ?? item?.doi) !== id) throw Error("DOI mismatch");
  const people: Record<string, string>[] = (crossref ? item.author : item.creators) ?? [];
  return {
    title: clean(crossref ? item.title?.[0] : item.titles?.[0]?.title),
    authors: people
      .map(a => clean(a.name || [a.given ?? a.givenName, a.family ?? a.familyName].filter(Boolean).join(" ")))
      .join(" and "),
    year: clean(crossref ? item.published?.["date-parts"]?.[0]?.[0] : item.publicationYear),
    journal: clean(crossref ? item["container-title"]?.[0] : item.container?.title),
  };
}

// Explicit lookup only. No local title, authors, credentials, or document text leave the host.
export async function checkMetadata(
  source: Source,
  provider: z.infer<typeof metadataRequest>["provider"],
  request = fetch,
) {
  const preprint = provider === "arXiv";
  const id = preprint ? arxiv(source.arxiv) : doi(source.doi);
  const valid = preprint ? /^(?:\d{4}\.\d{4,5}|[A-Za-z.-]+\/\d{7})(?:v[1-9]\d*)?$/ : /^10\.\d{4,9}\/[^\s?#]+$/;
  if (!valid.test(id) || id.length > 256) throw Error("Invalid publication identifier");
  const base = preprint
    ? "https://export.arxiv.org/api/query?id_list="
    : provider === "Crossref"
      ? "https://api.crossref.org/works/"
      : "https://api.datacite.org/dois/";
  const body = await readResponse(
    await request(base + encodeURIComponent(id), {
      signal: AbortSignal.timeout(12000),
      redirect: "error",
      credentials: "omit",
      headers: { Accept: preprint ? "application/atom+xml" : "application/json" },
    }),
  );
  const fields = preprint ? atom(body, id) : registry(body, id, provider === "Crossref");
  if (!fields.title) throw Error("Missing remote title");
  const comparisons = (Object.keys(fields) as (keyof typeof fields)[]).map(field => {
    const local = clean(source[field]),
      remote = fields[field];
    return { field, local, remote, status: !remote || !local ? "missing" : local === remote ? "match" : "different" };
  });
  return { citationId: source.citationId, revision: source.revision, provider, id, comparisons };
}
