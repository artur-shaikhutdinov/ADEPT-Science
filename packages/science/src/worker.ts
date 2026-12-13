import * as fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import {
  bindingId as defaultBindingId,
  ServiceError,
  type VerificationCheck,
  type VerificationEngine,
} from "../../contracts/src/index.ts";
import type { Project } from "../../storage/src/index.ts";

const runExecFile = promisify(execFile);

export function resolveScienceWorkerPath(): string {
  const candidates = [
    fileURLToPath(new URL("../python/science_worker.py", import.meta.url)),
    fileURLToPath(new URL("../packages/science/python/science_worker.py", import.meta.url)),
    path.resolve("packages/science/python/science_worker.py"),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new ServiceError("SERVICE_ERROR", "Could not locate packages/science/python/science_worker.py");
}

export class ScienceWorkerClient {
  readonly pythonBin: string;
  readonly workerPath: string;
  readonly timeoutMs: number;

  constructor(opts: { pythonBin?: string; workerPath?: string; timeoutMs?: number } = {}) {
    this.pythonBin = opts.pythonBin || process.env.ADEPT_PYTHON || "python";
    this.workerPath = opts.workerPath || resolveScienceWorkerPath();
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  async call<T = Record<string, unknown>>(action: string, params: Record<string, unknown> = {}): Promise<T> {
    const source = fs.readFileSync(this.workerPath, "utf8");
    const proc = runExecFile(this.pythonBin, ["-I", "-X", "utf8", "-c", source], {
      encoding: "utf8",
      timeout: this.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
    });
    proc.child.stdin?.on("error", () => {});
    proc.child.stdin?.end(JSON.stringify({ action, params }));
    try {
      const { stdout } = await proc;
      return JSON.parse(stdout) as T;
    } catch (err: any) {
      throw new ServiceError(
        "SERVICE_ERROR",
        `Science worker '${action}' failed: ${err?.stderr?.trim() || err?.message || String(err)}`,
      );
    }
  }

  environment() {
    return this.call<{ python: string; sympy: string; scipy: string; numpy: string; pint: string }>(
      "environment",
    );
  }

  verifyOscillatorCas(params: {
    massKg?: number;
    stiffnessNm?: number;
    displacementM?: number;
    velocityMs?: number;
  }) {
    return this.call<{
      passed: boolean;
      residual: number;
      formulaLatex: string;
      period: number;
      omega: number;
      criterion: string;
    }>("cas.verify_oscillator", params);
  }

  verifyIdentityCas(params: {
    lhs: string;
    rhs: string;
    symbols?: string[];
    assumptions?: Record<string, "real" | "positive" | "nonnegative" | "integer" | "complex">;
  }) {
    return this.call<{
      passed: boolean;
      status: "passed" | "failed" | "inconclusive";
      assumptions: Record<string, string>;
      lhs: string;
      rhs: string;
      simplifiedDiff: string;
      lhsLatex: string;
      rhsLatex: string;
    }>("cas.verify_identity", params);
  }

  checkUnits(params: Record<string, unknown>) {
    return this.call<Record<string, unknown>>("units.check", params);
  }

  solveOscillator(params: {
    massKg?: number;
    stiffnessNm?: number;
    displacementM?: number;
    velocityMs?: number;
    toleranceM?: number;
    seedUnitError?: boolean;
  }) {
    return this.call<{
      period: number;
      analyticalPeriod: number;
      formulaLatex: string;
      svg: string;
      checks: Array<{
        name: string;
        engine: VerificationEngine;
        criterion: string;
        observed: number;
        expected?: number;
        tolerance?: number;
        unit?: string;
        passed: boolean;
        blocking: boolean;
        details?: Record<string, unknown>;
      }>;
    }>("oscillator.solve", params);
  }

  numericCompare(params: { left: number | number[]; right: number | number[]; atol?: number; rtol?: number }) {
    return this.call<{
      passed: boolean;
      maxAbsError?: number;
      maxRelError?: number;
      error?: string;
    }>("verify.numeric_compare", params);
  }
}

export type OscillatorWorkflowInput = {
  attemptId: string;
  bindingId?: string;
  massKg?: number;
  stiffnessNm: number;
  displacementM?: number;
  velocityMs?: number;
  toleranceM?: number;
  seedUnitError?: boolean;
  updateTarget?: boolean;
};

export async function runOscillatorWorkflow(
  project: Project,
  input: OscillatorWorkflowInput,
  worker = new ScienceWorkerClient(),
) {
  const bId = input.bindingId ?? defaultBindingId;

  // Idempotent return for already-committed attempts (including legacy V-05 demo journals whose
  // `${attemptId}/target` had an older payload shape), backfilling any missing VerificationRecorded events.
  if (project.results.has(input.attemptId)) {
    const existing = project.evidence(input.attemptId);
    const recordedCount = existing.verifications?.length ?? 0;
    if (recordedCount < existing.manifest.checks.length) {
      for (let i = 0; i < existing.manifest.checks.length; i++) {
        const c = existing.manifest.checks[i];
        const engine: VerificationCheck["engine"] = /cas/i.test(c.name)
          ? "cas"
          : /unit|pint/i.test(c.name)
            ? "units"
            : /ode|scipy|traj/i.test(c.name)
              ? "ode"
              : "custom";
        const verification: VerificationCheck = {
          checkId: `${input.attemptId}:${engine}:${i}`,
          targetAttempt: input.attemptId,
          bindingId: bId,
          name: c.name,
          engine,
          criterion: c.criterion,
          observed: c.observed,
          passed: c.passed,
          blocking: true,
          sourceDigest: existing.manifest.attempt.source,
          envDigest: existing.manifest.attempt.environment,
        };
        project.recordVerification(`${input.attemptId}/verify/${i}`, verification);
      }
      return project.evidence(input.attemptId);
    }
    return existing;
  }

  const caseData = {
    massKg: input.massKg ?? 1,
    stiffnessNm: input.stiffnessNm,
    displacementM: input.displacementM ?? 1,
    velocityMs: input.velocityMs ?? 0,
    toleranceM: input.toleranceM ?? 1e-6,
    seedUnitError: Boolean(input.seedUnitError),
  };

  const sourceBytes = fs.readFileSync(worker.workerPath);
  const sourceHash = project.put(sourceBytes);
  const targetHash = project.json(caseData);
  const envInfo = await worker.environment();
  const envHash = project.json(envInfo);

  if (input.updateTarget !== false) {
    if (bId === defaultBindingId) {
      project.commit({
        requestId: `${input.attemptId}/target`,
        type: "TargetChanged",
        data: { target: targetHash },
      });
    } else {
      project.commit({
        requestId: `${input.attemptId}/target`,
        type: "BindingTargetChanged",
        data: { bindingId: bId, target: targetHash },
      });
    }
  }

  const fresh = !project.jobs.has(input.attemptId);
  project.commit({
    requestId: `${input.attemptId}/start`,
    type: "RunRequested",
    data: {
      attempt: input.attemptId,
      ...(bId === defaultBindingId ? {} : { bindingId: bId }),
      target: targetHash,
      source: sourceHash,
      environment: envHash,
    },
  });

  if (!fresh) {
    throw new ServiceError(
      "ATTEMPT_UNCERTAIN",
      "Interrupted attempt. Inspect it and use a new attempt ID to rerun.",
    );
  }

  const out = await worker.solveOscillator(caseData);
  const artifactHash = project.put(Buffer.from(out.svg, "utf8"));
  project.finish(`${input.attemptId}/finish`, {
    schema: 1,
    attempt: {
      attemptId: input.attemptId,
      inputRevision: targetHash,
      source: sourceHash,
      environment: envHash,
    },
    artifact: artifactHash,
    period: out.period,
    checks: out.checks.map(c => ({
      name: c.name,
      criterion: c.criterion,
      observed: c.observed,
      passed: c.passed,
    })),
  });

  for (let i = 0; i < out.checks.length; i++) {
    const c = out.checks[i];
    const verification: VerificationCheck = {
      checkId: `${input.attemptId}:${c.engine}:${i}`,
      targetAttempt: input.attemptId,
      bindingId: bId,
      name: c.name,
      engine: c.engine,
      criterion: c.criterion,
      observed: c.observed,
      ...(c.expected !== undefined ? { expected: c.expected } : {}),
      ...(c.tolerance !== undefined ? { tolerance: c.tolerance } : {}),
      ...(c.unit ? { unit: c.unit } : {}),
      passed: c.passed,
      blocking: c.blocking,
      sourceDigest: sourceHash,
      envDigest: envHash,
      ...(c.details ? { details: c.details } : {}),
    };
    project.recordVerification(`${input.attemptId}/verify/${i}`, verification);
  }

  return project.evidence(input.attemptId);
}
