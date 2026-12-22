import { z } from "zod";
import { canonical, digest } from "../../../packages/contracts/src/index.ts";
import { logical } from "../../../packages/contracts/src/paper.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { paperRpc } from "./paper.ts";
import { field } from "../../../packages/harness/src/json-field.ts";

const key = z.string().regex(/^[A-Z0-9]{8}$/);
const content = z.string().max(128000);
export const materialInput = z.strictObject({
  kind: z.enum(["note", "annotation"]),
  parent: key,
  key: key.optional(),
  direction: z.enum(["send", "import"]),
  citationId: logical,
  text: content.optional(),
  expectedVersion: z.number().int().nonnegative().optional(),
  server: z.string().optional(),
});
type Input = z.infer<typeof materialInput>;

// Treat the complete source markup as data. Only a new, explicitly reviewed
// plain text edit is encoded as HTML for an outgoing Zotero note.
// `remote` is the `data` of a Zotero item as the Zotero API returned it: untrusted, read with field().
export function materialChange(input: Input, remote: unknown) {
  const get = (key: string) => field(remote, key);
  if (input.key && (!remote || get("itemType") !== input.kind || get("parentItem") !== input.parent || get("deleted")))
    throw Error("Zotero parent or material changed");
  if (input.direction === "send") {
    if (input.kind !== "note" || !input.text?.trim()) throw Error("Only selected nonempty notes can be sent");
    const html = input.text
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replace(/\r?\n/g, "<br>");
    return { note: "<p>" + html + "</p>", ...(!input.key ? { itemType: "note", parentItem: input.parent } : {}) };
  }
  if (!input.key || input.text !== undefined) throw Error("Select a Zotero material");
  if (input.kind === "note") return { note: content.parse(get("note")) };
  if (get("annotationType") !== "highlight") throw Error("Expected a highlight");
  return {
    text: content.parse(get("annotationText")),
    comment: content.parse(get("annotationComment") ?? ""),
    page: z
      .string()
      .max(256)
      .parse(get("annotationPageLabel") ?? ""),
    position: content.parse(get("annotationPosition") ?? ""),
  };
}

export function registerMaterial(
  project: Project,
  input: Input,
  revision: number,
  version: number,
  context: string,
  change: Record<string, unknown>,
  requestId: string,
) {
  const { citationId, kind, parent, key } = input;
  const citation = paperRpc(project, "citation.get", { citationId });
  if (citation.revision !== revision) throw Error("Citation changed");
  const record = { citationId, citationRevision: revision, kind, parent, key, version, context, change };
  const attachmentId = digest(canonical(record));
  const existing = project.events.find(
    e => e.type === "LibraryAttachmentRegistered" && e.data.nodeId === "paper:material:" + attachmentId,
  );
  if (existing) return JSON.parse(project.bytes(String(existing.data.digest)).toString());
  const result = { ...record, attachmentId };
  project.commit({
    type: "LibraryAttachmentRegistered",
    requestId,
    data: {
      nodeId: "paper:material:" + attachmentId,
      kind: "evidence",
      label: kind + " · " + citation.citeKey,
      digest: project.json(result),
      data: { logicalId: attachmentId, revision: 1, materialKind: kind, citationId },
      edges: [{ kind: "derivedFrom", targetId: "paper:citation:" + citationId + ":" + revision }],
    },
  });
  return result;
}
