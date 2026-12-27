import { ServiceError } from "./failures.ts";

export type PermissionMode = "supervised" | "auto-edit" | "auto" | "full";
export const DEFAULT_PERMISSION_MODE: PermissionMode = "supervised";
export const PERMISSION_RANK: Record<PermissionMode, number> = {
  supervised: 0,
  "auto-edit": 1,
  auto: 2,
  full: 3,
};

export function validatePermissionMode(value: unknown): PermissionMode {
  if (value === undefined) return DEFAULT_PERMISSION_MODE;
  if (value === "supervised" || value === "auto-edit" || value === "auto" || value === "full") {
    return value;
  }
  throw new ServiceError("INVALID_REQUEST", "Invalid permission mode: " + String(value));
}

/** What a client may decide about a harness approval. */
export type ClientApprovalDecision = "allow-once" | "allow-session" | "deny";

/** How an approval ended, as the journal records it. Only the host revokes one, when nobody may decide it any more. */
export type ApprovalDecision = ClientApprovalDecision | "revoked";

/** Why the host answered a request by itself: the user had allowed it for the session, or the session has the mode full. */
export type AutomaticApproval = "session" | "full";

/** The reason that an event gives, or undefined: a decision of the user, and every decision in an older journal. */
export const automaticApprovalOf = (raw: unknown): AutomaticApproval | undefined =>
  raw === "session" || raw === "full" ? raw : undefined;

/**
 * What makes an "Allow for the session" weaker than it reads: without an approved plan the Plan Gate still asks each time
 * for a request like this one.
 */
export type ApprovalNarrowing = "plan-gate";

/** The narrowing that an event gives, or undefined: there was none, or an older journal does not say so. */
export const approvalNarrowingOf = (raw: unknown): ApprovalNarrowing | undefined =>
  raw === "plan-gate" ? raw : undefined;

/** What a tool does, in the words of the Agent Client Protocol (`ToolKind`, protocol version 1). */
export const TOOL_KINDS = [
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
] as const;
export type ToolKind = (typeof TOOL_KINDS)[number];

/** The kind that an agent or an event gives, or undefined if it is none of the protocol. */
export const toolKindOf = (raw: unknown): ToolKind | undefined => TOOL_KINDS.find(kind => kind === raw);

/** One permission that an agent asks for beyond those it has. */
export type RequestedPermission = { access: "network" } | { access: "read" | "write"; path: string };

/** The permissions in an event or an inbox item, or undefined if it has none that can be read whole. */
export function requestedPermissionsOf(raw: unknown): RequestedPermission[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const list: RequestedPermission[] = [];
  for (const item of raw as unknown[]) {
    const { access, path } = (item ?? {}) as { access?: unknown; path?: unknown };
    if (access === "network") list.push({ access });
    else if ((access === "read" || access === "write") && typeof path === "string") list.push({ access, path });
    else return undefined;
  }
  return list;
}

/**
 * Where the requested command runs or the permissions hold, as the agent names it in an event or an inbox item. Null if
 * it gives no name that can be read, and undefined if nothing is said about it: a request for which the agent never names
 * one, or an older journal.
 */
export const requestedEnvironmentOf = (raw: unknown): string | null | undefined =>
  raw === undefined ? undefined : typeof raw === "string" && raw ? raw : null;

/** A harness approval as the journal records it, pending (no decision) or decided (`harness.approval.list`). */
export type ApprovalHistoryItem = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  threadId?: string;
  toolName: string;
  /** As the agent gives it; absent in older journals and if the agent gives none. */
  toolKind?: ToolKind;
  summary: string;
  /** Only of a request for permissions. */
  permissions?: RequestedPermission[];
  /** As `requestedEnvironmentOf` reads it. */
  environment?: string | null;
  permissionMode: PermissionMode;
  requestedAt?: string;
  decision?: ApprovalDecision;
  /** Only if the host answered by itself. */
  automatic?: AutomaticApproval;
  /** Only of "allow-session". */
  narrowedBy?: ApprovalNarrowing;
  reason?: string;
  decidedBy?: string;
  decidedAt?: string;
};
