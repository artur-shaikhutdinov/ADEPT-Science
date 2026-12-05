import { createHash } from "node:crypto";

export const digest = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex");
export type CellExecution = {
  executionId: string; cell: string; revision: string; epoch: string;
  predecessors: string[] | null; output?: string;
};
export type Attempt = {
  attemptId: string; inputRevision: string; source: string; environment: string;
};
export type Check = {
  name: string; criterion: string; observed: number; passed: boolean;
};
export type ResultManifest = {
  schema: 1; attempt: Attempt; artifact: string; period: number; checks: Check[];
};
export type Command = { requestId: string; type: string; data: Record<string, unknown> };
export type EventRecord = Command & { seq: number; fingerprint: string } & (
  {schema: 1} |
  {schema: 2; projectId: string; eventId: string; actor: string; checksum: string}
);

export function provenance(trace: CellExecution[], id: string) {
  const end = trace.findIndex(e => e.executionId === id);
  if (end < 0) return { status: "unknown" };
  const result = trace[end];
  const prior = trace.slice(0, end).filter(e => e.epoch === result.epoch);
  const chain = result.predecessors?.map(p => prior.find(e => e.executionId === p));
  if (!chain || chain.some(e => !e || !e.revision)) return { status: "unknown" };
  return { status: "observed", execution: result, predecessors: chain };
}
