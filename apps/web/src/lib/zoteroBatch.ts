import type { FailureCode, ZoteroUncertain, ZoteroUnreachable } from "../../../../packages/contracts/src/browser.ts";
import type { ZoteroRecordChanged } from "../../../../packages/contracts/src/rpc.ts";
import type { Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";

export type ZoteroRow = {
  key: string;
  title: string;
  version: number;
  citationId?: string;
  server: string;
};
export type BatchItem = {
  source: ZoteroRow;
  direction: "send" | "import";
  plan?: any;
  decision?: boolean;
  error?: string;
  applied?: string;
  uncertain?: boolean;
};
export type LibraryCall = (action: string, params: object) => Promise<any>;
type Changed = (row: BatchItem) => void;
const codeOf = (e: unknown) => (e instanceof ClientRpcError ? e.failure.code : undefined);

/** The codes with which `zotero.sync.apply` says that it has written nothing (see the RPC method map). */
const NOTHING_WRITTEN: ReadonlySet<FailureCode | undefined> = new Set<FailureCode>([
  "INVALID_REQUEST",
  "REVIEW_CONFLICT",
  "UNAUTHORIZED",
  "RESOURCE_LIMIT_EXCEEDED",
  "ATTEMPT_ACTIVE",
]);
/** Which Zotero does not answer the host, if that is the failure. A lost host has the same code, but not these details. */
function unreachable(e: unknown): ZoteroUnreachable | undefined {
  const details = e instanceof ClientRpcError ? (e.failure.details as ZoteroUnreachable | undefined) : undefined;
  return details?.zotero && details;
}
/**
 * Whether a failed `sync.apply` has certainly written nothing. Otherwise only its receipt can tell. The host has another
 * code than TRANSPORT_ERROR if Zotero did not answer the write itself.
 */
export const nothingWritten = (e: unknown) =>
  NOTHING_WRITTEN.has(codeOf(e)) || (codeOf(e) === "TRANSPORT_ERROR" && !!unreachable(e));

/** The plan whose receipt has to be checked before this source can be sent again, if the failure names one. */
export function planToCheck(e: unknown): string | undefined {
  if (codeOf(e) !== "ATTEMPT_UNCERTAIN") return undefined;
  return ((e as ClientRpcError).failure.details as ZoteroUncertain | undefined)?.planId;
}

/** The record whose contents are not those of the write, if a receipt has failed with that. Nothing waits for it any more. */
export function changedRecord(e: unknown): string | undefined {
  if (codeOf(e) !== "REVIEW_CONFLICT") return undefined;
  return ((e as ClientRpcError).failure.details as ZoteroRecordChanged | undefined)?.changedRecord;
}

/** These would meet the next record too: the key does not allow it, Zotero wants a pause, or it is not there. */
const STOPS_BATCH: ReadonlySet<FailureCode | undefined> = new Set<FailureCode>([
  "UNAUTHORIZED",
  "RESOURCE_LIMIT_EXCEEDED",
  "TRANSPORT_ERROR",
]);

/** The error with a message in the language of the window, if there is one for it. Its code and details stay. */
export function inWords(t: Translate, e: unknown): unknown {
  const key = changedRecord(e);
  if (key) return new ClientRpcError({ ...(e as ClientRpcError).failure, message: t("zotero.recordChanged", { key }) });
  const zotero = unreachable(e);
  if (!zotero) return e;
  const web = zotero.zotero === "web";
  const text = zotero.sent ? "zotero.noAnswer" : web ? "zotero.webUnreachable" : "zotero.desktopUnreachable";
  return new ClientRpcError({ ...(e as ClientRpcError).failure, message: t(text) });
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Previews never imply permission to apply, including for non-conflicting rows.
export async function previewBatch(
  call: LibraryCall,
  connection: object,
  rows: BatchItem[],
  changed: Changed,
  signal: AbortSignal,
) {
  for (const { source, direction } of rows) {
    if (signal.aborted) break;
    try {
      if (direction === "send" && !source.citationId) throw Error("Missing linked citation");
      const plan = await call("sync.preview", {
        connection,
        key: source.key,
        direction,
        citationId: source.citationId || "z-" + crypto.randomUUID(),
      });
      if (signal.aborted || plan.server !== source.server || plan.version !== source.version) {
        await call("sync.cancel", { planId: plan.planId });
        if (signal.aborted) break;
        throw Error("Zotero conflict");
      }
      changed({ source, direction, plan });
    } catch (e) {
      changed({ source, direction, error: message(e) });
    }
  }
}

// Persist only the single in-flight operation ID. A lost write acknowledgement
// halts the batch so the operator can check the receipt before doing more work.
export async function applyBatch(
  call: LibraryCall,
  rows: BatchItem[],
  pending: (id: string | null) => void,
  changed: Changed,
  signal: AbortSignal,
) {
  for (const row of rows) {
    if (signal.aborted) break;
    if (!row.decision || !row.plan || row.applied || row.error) continue;
    const { planId, conflicts } = row.plan;
    pending(planId);
    try {
      const result = await call("sync.apply", { planId, resolveConflicts: !!conflicts?.length });
      pending(null);
      changed({ ...row, decision: false, applied: result.citeKey || result.key });
    } catch (e) {
      // An earlier write of this source can be the one that is open. Then this plan has written nothing.
      const open = nothingWritten(e) ? null : (planToCheck(e) ?? planId);
      if (open !== planId) pending(open);
      changed({ ...row, decision: false, error: message(e), uncertain: open === planId });
      if (open || STOPS_BATCH.has(codeOf(e))) break;
    }
  }
}
