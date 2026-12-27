import { open, stat, rm } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { Project } from "../../../packages/storage/src/index.ts";
import { logical } from "../../../packages/contracts/src/paper.ts";
import { canonical, digest, ServiceError } from "../../../packages/contracts/src/index.ts";
import { cas, hash, publish } from "./data.ts";
import { paperRpc } from "./paper.ts";
import { field } from "../../../packages/harness/src/json-field.ts";
const maxPdf = 512 * 1024 * 1024;
export async function importPdf(
  project: Project,
  stream: AsyncIterable<Uint8Array>,
  params: unknown,
  requestId: string,
) {
  const { citationId, expectedRevision } = z
    .strictObject({
      citationId: logical,
      expectedRevision: z.number().int().positive(),
    })
    .parse(params);
  if (!requestId) throw Error("Missing request ID");
  const file = path.join(project.dir, randomUUID() + ".part");
  try {
    const fd = await open(file, "wx", 0o600);
    let size = 0;
    try {
      for await (const chunk of stream) {
        size += chunk.length;
        if (size > maxPdf) throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "PDF exceeds 512 MiB");
        await fd.writeFile(chunk);
      }
    } finally {
      await fd.close();
    }
    const input = await open(file, "r");
    try {
      const header = Buffer.alloc(8),
        tail = Buffer.alloc(1024);
      await input.read(header, 0, 8, 0);
      const { bytesRead } = await input.read(tail, 0, 1024, Math.max(0, size - 1024));
      if (!/^%PDF-[12]\.\d/.test(header.toString("latin1")) || !tail.subarray(0, bytesRead).includes("%%EOF"))
        throw new ServiceError("INVALID_REQUEST", "Invalid PDF envelope");
    } finally {
      await input.close();
    }
    const commandOf = (pdfDigest: string) => digest(canonical({ citationId, expectedRevision, pdfDigest }));
    /** The event of the same request, if it is a repeated one, or else the source. Refuses any other request. */
    const accept = (pdfDigest: string) => {
      const replay = project.events.find(e => e.requestId === requestId);
      if (replay) {
        if (
          replay.type !== "LibraryAttachmentRegistered" ||
          field(replay.data.data, "commandDigest") !== commandOf(pdfDigest)
        )
          throw new ServiceError("REQUEST_ID_REUSED", "Different attachment");
        return { replay };
      }
      const ref = paperRpc(project, "citation.get", { citationId });
      if (ref.revision !== expectedRevision) throw new ServiceError("REVIEW_CONFLICT", "Source changed");
      return { ref };
    };
    const pdfDigest = await publish(project, file, true, accept);
    // Again: the project can change while the file is stored.
    const { replay, ref } = accept(pdfDigest);
    if (replay) return JSON.parse(project.bytes(String(replay.data.digest)).toString());
    const attachmentId = digest(canonical([citationId, expectedRevision, pdfDigest]));
    const previous = project.events.find(
      e => e.type === "LibraryAttachmentRegistered" && field(e.data.data, "logicalId") === attachmentId,
    );
    if (previous) return JSON.parse(project.bytes(String(previous.data.digest)).toString());
    const record = {
      attachmentId,
      citationId,
      citationRevision: expectedRevision,
      pdfDigest,
      size,
      mediaType: "application/pdf",
    };
    project.commit({
      requestId,
      type: "LibraryAttachmentRegistered",
      data: {
        nodeId: "paper:pdf:" + attachmentId,
        kind: "evidence",
        label: "PDF · " + ref.citeKey,
        digest: project.json(record),
        data: {
          logicalId: attachmentId,
          revision: 1,
          pdfDigest,
          commandDigest: commandOf(pdfDigest),
        },
        edges: [
          {
            kind: "derivedFrom",
            targetId: "paper:citation:" + citationId + ":" + expectedRevision,
          },
        ],
      },
    });
    return record;
  } finally {
    await rm(file, { force: true });
  }
}
export async function attachmentRpc(project: Project, method: string, p: Record<string, unknown>) {
  project.assertHealthy();
  const material = method === "library.attachment.materials";
  const matches = project.events.filter(e => {
    if (e.type !== "LibraryAttachmentRegistered") return false;
    const meta = e.data.data as { materialKind?: string; citationId?: string };
    return !!meta.materialKind === material && (!material || meta.citationId === p.citationId);
  });
  const start = material
    ? z
        .number()
        .int()
        .nonnegative()
        .parse(p.start ?? 0)
    : 0;
  const records = (material ? matches.slice(start, start + 5) : matches).map(e =>
    JSON.parse(project.bytes(String(e.data.digest)).toString()),
  );
  if (method === "library.attachment.list")
    return records.filter(r => r.citationId === p.citationId && r.mediaType === "application/pdf");
  if (method === "library.attachment.materials")
    return {
      items: records.filter(r => r.citationId === p.citationId && ["note", "annotation"].includes(r.kind)),
      next: start + records.length < matches.length ? start + records.length : null,
    };
  const item = records.find(
    r => r.mediaType === "application/pdf" && r.attachmentId === p.attachmentId && r.pdfDigest === p.pdfDigest,
  );
  if (!item) throw Error("Unknown PDF attachment");
  const file = cas(project, item.pdfDigest);
  if (!["library.attachment.verify", "library.attachment.open"].includes(method))
    throw Error("Unknown attachment action");
  const offset = z
    .number()
    .int()
    .min(0)
    .max(item.size)
    .parse(p.offset ?? 0);
  if (method === "library.attachment.verify" || offset === 0) {
    if ((await stat(file)).size !== item.size || (await hash(file)) !== item.pdfDigest)
      throw new ServiceError("CORRUPT_STORE", "PDF digest mismatch");
    if (method === "library.attachment.verify") return { ...item, verified: true };
  }
  const fd = await open(file, "r");
  try {
    const b = Buffer.alloc(Math.min(1024 * 1024, item.size - offset));
    const { bytesRead } = await fd.read(b, 0, b.length, offset);
    if (!bytesRead && offset < item.size) throw Error("Truncated attachment");
    return {
      offset,
      total: item.size,
      next: offset + bytesRead,
      bytes: b.subarray(0, bytesRead).toString("base64"),
    };
  } finally {
    await fd.close();
  }
}
