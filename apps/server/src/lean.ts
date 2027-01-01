import fs from "node:fs";
import path from "node:path";
import { canonical, ServiceError } from "../../../packages/contracts/src/index.ts";
import { leanCheckSchema, type LeanTarget, type LeanView } from "../../../packages/contracts/src/lean.ts";
import { checkLeanFile } from "../../../packages/execution/src/lean.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { leanReceiptSignature } from "./dataLinks.ts";

const active = new WeakMap<Project, { controller: AbortController; done: Promise<void> }>();

export function leanBusy(p: Project): boolean {
  return active.has(p);
}

export async function stopLean(p: Project, deadline: number): Promise<void> {
  const entry = active.get(p);
  if (!entry) return;
  entry.controller.abort();
  const ms = Math.max(0, deadline - performance.now());
  await Promise.race([entry.done, new Promise<void>(resolve => setTimeout(resolve, ms).unref())]);
}
function proofOf(p: Project, target: LeanTarget) {
  const proof = p.results.get(target.attemptId)?.artifacts.find(a => a.artifactId === target.artifactId);
  if (proof?.kind !== "proof" || proof.sourceDigest !== target.sourceDigest)
    throw new ServiceError("CONFIG_CONFLICT", "Proof has changed");
  return proof;
}
function receipt(p: Project, target: LeanTarget, requestId?: string) {
  const e = p.events.findLast(e =>
    requestId
      ? e.requestId === requestId
      : e.type === "LeanFileChecked" &&
        e.data.attemptId === target.attemptId &&
        e.data.artifactId === target.artifactId,
  );
  if (!e) return null;
  const parsed = leanCheckSchema.safeParse(e.data);
  if (
    e.type !== "LeanFileChecked" ||
    !parsed.success ||
    parsed.data.sourceDigest !== target.sourceDigest ||
    parsed.data.attemptId !== target.attemptId ||
    parsed.data.artifactId !== target.artifactId
  ) {
    if (requestId) throw new ServiceError("REQUEST_ID_REUSED", "Different Lean request");
    return null;
  }
  const { signature, ...body } = parsed.data;
  if (signature !== leanReceiptSignature(p, canonical(body))) {
    if (requestId) throw new ServiceError("CONFIG_CONFLICT", "Receipt is from another host");
    return null;
  }
  return body;
}

export function latestProof(p: Project, target: LeanTarget, requestId?: string): LeanView | null {
  const proof = proofOf(p, target);
  const body = receipt(p, target, requestId);
  if (!body || body.theorem !== proof.theorem) return null;
  const report = JSON.parse(p.bytes(body.reportDigest).toString("utf8")) as Awaited<ReturnType<typeof checkLeanFile>>;
  return {
    status: body.status,
    exitCode: report.exitCode,
    elapsedMs: report.elapsedMs,
    axioms: report.audit?.axioms ?? [],
    usesNativeDecide: !!report.audit?.usesNativeDecide,
    reportDigest: body.reportDigest,
    diagnostic: [report.error, report.stderr, report.stdout].filter(Boolean).join("\n").slice(0, 16384),
  };
}

export async function checkProof(
  p: Project,
  hostDir: string | undefined,
  requestId: string,
  target: LeanTarget,
  installed?: { prefix: string; executableSha256: string },
) {
  p.assertHealthy();
  const prior = latestProof(p, target, requestId);
  if (prior) return prior;
  const proof = proofOf(p, target);
  if (active.has(p)) throw new ServiceError("CONFIG_CONFLICT", "A Lean check is already running");
  if (!hostDir) throw new ServiceError("INVALID_REQUEST", "Lean 4.37.1 unavailable");
  const version = "4.37.1" as const;
  const prefix = installed?.prefix ?? path.join(hostDir, "toolchains", "lean-" + version);
  const pin = path.join(prefix, "lean.sha256");
  if (!installed && !fs.existsSync(pin)) throw new ServiceError("INVALID_REQUEST", "Lean 4.37.1 unavailable");
  const executableSha256 = installed?.executableSha256 ?? fs.readFileSync(pin, "utf8").trim();
  if (p.objectByteLength(proof.sourceDigest) > 1024 * 1024)
    throw new ServiceError("INVALID_REQUEST", "Lean file exceeds 1 MiB");
  const source = new TextDecoder("utf8", { fatal: true, ignoreBOM: true }).decode(p.bytes(proof.sourceDigest));
  const controller = new AbortController();
  let finish!: () => void;
  const done = new Promise<void>(resolve => {
    finish = resolve;
  });
  active.set(p, { controller, done });
  try {
    const result = await checkLeanFile(
      { prefix, version, executableSha256 },
      { source, theorem: proof.theorem, stagingRoot: hostDir, signal: controller.signal },
    );
    if (controller.signal.aborted) throw new ServiceError("CONFIG_CONFLICT", "Lean check cancelled");
    proofOf(p, target);
    if (result.sourceDigest !== target.sourceDigest) throw new ServiceError("CONFIG_CONFLICT", "Source digest changed");
    const body = {
      attemptId: target.attemptId,
      artifactId: target.artifactId,
      sourceDigest: target.sourceDigest,
      theorem: proof.theorem,
      policy: "lean-core-v1",
      version,
      executableSha256,
      status: result.status,
      reportDigest: p.json(result),
    };
    const data = leanCheckSchema.parse({ ...body, signature: leanReceiptSignature(p, canonical(body)) });
    p.commit({ type: "LeanFileChecked", requestId, data });
    return latestProof(p, target, requestId)!;
  } finally {
    active.delete(p);
    finish();
  }
}
