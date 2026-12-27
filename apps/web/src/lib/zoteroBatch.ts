import type { FailureCode } from "../../../../packages/contracts/src/browser.ts";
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
/** Whether a failed `sync.apply` has certainly written nothing. Otherwise only its receipt can tell. */
export const nothingWritten = (e: unknown) => NOTHING_WRITTEN.has(codeOf(e));

/** These would meet the next record too: the key does not allow it, or Zotero wants a pause. */
const STOPS_BATCH: ReadonlySet<FailureCode | undefined> = new Set<FailureCode>([
  "UNAUTHORIZED",
  "RESOURCE_LIMIT_EXCEEDED",
]);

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
      const definitive = nothingWritten(e);
      if (definitive) pending(null);
      changed({ ...row, decision: false, error: message(e), uncertain: !definitive });
      if (!definitive || STOPS_BATCH.has(codeOf(e))) break;
    }
  }
}
