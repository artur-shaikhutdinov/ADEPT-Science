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
      const error = message(e);
      const definitive =
        /Zotero HTTP (401|403|412|429)\b|Zotero conflict|Citation changed|Zotero instance changed|Zotero citation revision already sent|Zotero citation send in progress|Expired Zotero plan|Already linked/.test(
          error,
        );
      if (definitive) pending(null);
      changed({ ...row, decision: false, error, uncertain: !definitive });
      if (!definitive || /Zotero HTTP (401|403|429)\b/.test(error)) break;
    }
  }
}
