import type { FailureCode, ZoteroUncertain, ZoteroUnreachable } from "../../../../packages/contracts/src/browser.ts";
import type {
  ZoteroPlan,
  ZoteroRecord,
  ZoteroRecordChanged,
  ZoteroSyncResult,
} from "../../../../packages/contracts/src/rpc.ts";
import type { Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";
import type { LibraryParams, LibraryResult, ZoteroAction } from "./desktopLibrary.ts";
import type { Params } from "./dispatcher.ts";
import { ErrorInWords, failureText } from "./errorText.ts";

export type BatchItem = {
  source: ZoteroRecord;
  direction: "send" | "import";
  plan?: ZoteroPlan;
  decision?: boolean;
  error?: string;
  applied?: string;
  uncertain?: boolean;
};
/** The library that the user has chosen. The host checks the ID that they have typed. */
export type ZoteroConnection = Params<"zotero.search">["connection"];
export type LibraryCall = <A extends ZoteroAction>(action: A, params: LibraryParams<A>) => Promise<LibraryResult<A>>;
type Changed = (row: BatchItem) => void;
/** What a message calls something that an exchange has saved: a source has its own key, all else the one in Zotero. */
export const savedKey = (saved: ZoteroSyncResult) => ("citeKey" in saved ? saved.citeKey : saved.key);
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

/** The message of an error that `call` has put into the language of the window. */
const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
/** The error with its message in the language of the window. Its code and details stay. */
export function inWords(t: Translate, e: unknown): unknown {
  if (!(e instanceof ClientRpcError)) return e;
  const say = (text?: string) => new ErrorInWords({ ...e.failure, message: failureText(t, e.failure, text) });
  const key = changedRecord(e);
  if (key) return say(t("zotero.recordChanged", { key }));
  const zotero = unreachable(e);
  if (!zotero) return say();
  const web = zotero.zotero === "web";
  return say(t(zotero.sent ? "zotero.noAnswer" : web ? "zotero.webUnreachable" : "zotero.desktopUnreachable"));
}

// Previews never imply permission to apply, including for non-conflicting rows.
export async function previewBatch(
  call: LibraryCall,
  connection: ZoteroConnection,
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
      changed({ source, direction, error: messageOf(e) });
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
      changed({ ...row, decision: false, applied: savedKey(result) });
    } catch (e) {
      // An earlier write of this source can be the one that is open. Then this plan has written nothing.
      const open = nothingWritten(e) ? null : (planToCheck(e) ?? planId);
      if (open !== planId) pending(open);
      changed({ ...row, decision: false, error: messageOf(e), uncertain: open === planId });
      if (open || STOPS_BATCH.has(codeOf(e))) break;
    }
  }
}
