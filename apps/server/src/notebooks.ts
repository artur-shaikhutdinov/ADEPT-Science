import {
  digest,
  ServiceError,
  inspectNotebook,
  notebookVersionSchema,
  notebookChunk,
  type NotebookSave,
  type NotebookVersion,
} from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";

type Upload = { id: string; chunks: Buffer[]; offset: number; expires: number };
const cached = new WeakMap<Project, { eventId: string; bytes: Buffer }>();
const uploads = new WeakMap<Project, Upload>();
function conflict(): never {
  throw new ServiceError("CONFIG_CONFLICT", "Notebook revision or transfer changed");
}
export function history(p: Project): NotebookVersion[] {
  return p.events
    .filter(e => e.type === "NotebookSaved")
    .map(e => ({ ...notebookVersionSchema.parse(e.data), eventId: e.eventId }))
    .reverse();
}
export function upload(p: Project, id: string, offset: number, base64: string) {
  p.assertHealthy();
  const chunk = Buffer.from(base64, "base64");
  if (!chunk.length || chunk.length > notebookChunk || chunk.toString("base64") !== base64)
    throw new ServiceError("INVALID_REQUEST", "Invalid notebook chunk");
  let state = uploads.get(p);
  if (state && state.expires <= Date.now()) {
    uploads.delete(p);
    state = undefined;
  }
  if (!state) {
    if (offset) conflict();
    state = { id, chunks: [], offset: 0, expires: 0 };
    uploads.set(p, state);
  }
  if (state.id !== id || state.offset !== offset || offset % notebookChunk !== 0) conflict();
  state.offset += chunk.length;
  state.chunks.push(chunk);
  state.expires = Date.now() + 60000;
  return state.offset;
}
export function discard(p: Project, id: string) {
  if (uploads.get(p)?.id === id) uploads.delete(p);
  return true;
}
export function save(p: Project, id: string, requestId: string, save: NotebookSave): NotebookVersion {
  p.assertHealthy();
  const previous = p.events.find(e => e.requestId === requestId);
  if (previous) {
    const item = history(p).find(v => v.eventId === previous.eventId);
    if (
      !item ||
      item.digest !== save.digest ||
      item.notebookId !== save.notebookId ||
      item.name !== save.name ||
      item.size !== save.size ||
      item.previous !== save.previous
    )
      throw new ServiceError("REQUEST_ID_REUSED", "Different notebook save");
    discard(p, id);
    return item;
  }
  const state = uploads.get(p);
  if (!state || state.id !== id || state.offset !== save.size || state.expires <= Date.now()) conflict();
  discard(p, id);
  const last = history(p).find(v => v.notebookId === save.notebookId);
  if ((last?.eventId ?? null) !== save.previous) conflict();
  const bytes = Buffer.concat(state.chunks);
  if (digest(bytes) !== save.digest) conflict();
  let cells: number;
  try {
    cells = inspectNotebook(bytes).cells.length;
  } catch {
    throw new ServiceError("INVALID_REQUEST", "Invalid Jupyter v4 notebook");
  }
  const data = notebookVersionSchema.parse({ ...save, revision: (last?.revision ?? 0) + 1, cells });
  p.put(bytes);
  const { eventId } = p.commit({ type: "NotebookSaved", requestId, data });
  return { ...data, eventId };
}
export function read(p: Project, eventId: string, offset: number) {
  const version = history(p).find(v => v.eventId === eventId);
  if (!version || offset >= version.size || p.objectByteLength(version.digest) !== version.size) conflict();
  const hit = cached.get(p);
  const bytes = offset && hit?.eventId === eventId ? hit.bytes : p.bytes(version.digest);
  if (offset + notebookChunk < version.size) cached.set(p, { eventId, bytes });
  else cached.delete(p);
  return bytes.subarray(offset, offset + notebookChunk).toString("base64");
}
