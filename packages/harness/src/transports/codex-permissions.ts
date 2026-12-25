import path from "node:path";
import type { RequestedPermission } from "../../../contracts/src/index.ts";
import { isRecord } from "../json-field.ts";

// `item/permissions/requestApproval` of Codex, read from openai/codex f8cc658d (2026-12-25), codex-rs/app-server-protocol,
// schema/typescript/v2: PermissionsRequestApprovalParams, PermissionsRequestApprovalResponse. An answer of another shape
// grants nothing there.

/** `GrantedPermissionProfile`: what is absent is not granted. */
type CodexGrant = {
  network?: { enabled: true };
  fileSystem?: {
    read: string[] | null;
    write: string[] | null;
    entries?: Array<{ path: { type: "path"; path: string }; access: "read" | "write" }>;
  };
};
/** `PermissionsRequestApprovalResponse`: "turn" is until the end of the turn, "session" for the later ones, too. */
type CodexPermissionsAnswer = { permissions: CodexGrant; scope: "turn" | "session" };

export const NO_CODEX_PERMISSIONS: CodexPermissionsAnswer = { permissions: {}, scope: "turn" };

/** An object with no other fields than these. An unknown one could change what the others mean. */
const only = (raw: unknown, ...keys: string[]): Record<string, unknown> | null =>
  isRecord(raw) && Object.keys(raw).every(key => raw[key] === null || keys.includes(key)) ? raw : null;

/** A relative path is none: the user could not see where it leads. */
const isPath = (raw: unknown): raw is string => typeof raw === "string" && path.win32.isAbsolute(raw);

const pathsOrNull = (raw: unknown): string[] | null | undefined =>
  raw == null ? null : Array.isArray(raw) && raw.every(isPath) ? raw : undefined;

/**
 * What a `RequestPermissionProfile` asks for, to show it, and the same as a grant. Null if it asks for nothing or if any
 * part of it is not known here: it can then neither be shown in full nor be granted. That includes patterns, special
 * folders and exceptions ("deny"), which the tool of the model for such requests does not have.
 */
export function readPermissionProfile(raw: unknown): { asked: RequestedPermission[]; grant: CodexGrant } | null {
  const profile = only(raw, "network", "fileSystem");
  if (!profile) return null;
  const asked: RequestedPermission[] = [];
  const grant: CodexGrant = {};
  if (profile.network != null) {
    const network = only(profile.network, "enabled");
    if (!network || (network.enabled != null && typeof network.enabled !== "boolean")) return null;
    if (network.enabled) {
      asked.push({ access: "network" });
      grant.network = { enabled: true };
    }
  }
  if (profile.fileSystem != null) {
    const files = only(profile.fileSystem, "read", "write", "entries");
    const read = pathsOrNull(files?.read);
    const write = pathsOrNull(files?.write);
    if (!files || read === undefined || write === undefined) return null;
    if (files.entries != null && !Array.isArray(files.entries)) return null;
    const entries: Array<{ path: { type: "path"; path: string }; access: "read" | "write" }> = [];
    for (const item of (files.entries as unknown[] | null | undefined) ?? []) {
      const entry = only(item, "path", "access");
      const place = only(entry?.path, "type", "path");
      if (place?.type !== "path" || !isPath(place.path)) return null;
      if (entry?.access !== "read" && entry?.access !== "write") return null;
      entries.push({ path: { type: "path", path: place.path }, access: entry.access });
    }
    const all: RequestedPermission[] = [
      ...(read ?? []).map(p => ({ access: "read" as const, path: p })),
      ...(write ?? []).map(p => ({ access: "write" as const, path: p })),
      ...entries.map(e => ({ access: e.access, path: e.path.path })),
    ];
    // Codex gives the same path in `entries` and in the older lists.
    const seen = new Set<string>();
    for (const p of all) if (seen.size < seen.add(JSON.stringify(p)).size) asked.push(p);
    if (all.length) grant.fileSystem = { read, write, ...(files.entries != null ? { entries } : {}) };
  }
  return asked.length ? { asked, grant } : null;
}
