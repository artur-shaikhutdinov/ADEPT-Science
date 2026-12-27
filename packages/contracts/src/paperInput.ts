// What an author gives a manuscript and a source of the library. It is apart from paper.ts, which needs a Markdown parser:
// the RPC method map checks requests with these schemas, and every client loads the map.
import { z } from "zod";

export const logical = z.string().regex(/^[\p{L}\p{N}_.-]{1,80}$/u);
/**
 * The same with messages that name the field: the name that a client gives a document, a source or a node of the graph.
 * With a wrong one nothing else is checked: it may decide what the other fields are.
 */
export const logicalId = (name: string) =>
  z.string({ error: `${name} must be a string` }).refine(value => logical.safeParse(value).success, {
    error: `${name} must have 1 to 80 letters, digits, "_", "." or "-"`,
    abort: true,
  });
export const templates = [
  "article",
  "report",
  "ieee",
  "conference",
  "aps",
  "preprint",
  "springer",
  "elsevier",
] as const;
export const templateNames = {
  article: "ADEPT Article",
  report: "ADEPT Research Report",
  ieee: "IEEE Journal",
  conference: "IEEE Conference",
  aps: "REVTeX APS",
  preprint: "REVTeX Preprint",
  springer: "Springer Nature · sn-jnl",
  elsevier: "Elsevier · elsarticle",
};
export const documentInput = z.strictObject({
  title: z.string().trim().min(1).max(300),
  authors: z.string().max(1000).default(""),
  language: z.enum(["en", "ru"]).default("en"),
  template: z.enum(templates).default("article"),
  text: z.string().max(2000000),
});
export type ManuscriptDocument = z.infer<typeof documentInput>;
export const sourceInput = z.strictObject({
  citeKey: logical,
  title: z.string().min(1),
  authors: z.string().default(""),
  year: z.string().default(""),
  journal: z.string().default(""),
  doi: z.string().default(""),
  url: z.string().default(""),
  arxiv: z.string().default(""),
  original: z.string().default(""),
  resolvedBibTeX: z.string().optional(),
});
export type CitationRecord = z.infer<typeof sourceInput>;
export const bindingInput = z.strictObject({
  key: logical,
  attemptId: z.string().min(1),
  artifactId: z.string().min(1),
  digits: z.number().int().min(0).max(16).optional(),
  metric: z.string().optional(),
});
