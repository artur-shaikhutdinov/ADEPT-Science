import { scientificPlotSchema, scientificTableSchema } from "../../contracts/src/browser.ts";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline";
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

/** The versions that a computed result depends on. A receipt records them as `environmentDigest`. */
export type ScienceEnvironment = { python: string; sympy: string; scipy: string; numpy: string; pint: string };

// Runs the worker for each line of the input instead of once. It stands here and not in science_worker.py, because the
// digest of that file is the `sourceDigest` of every recorded run: a rerun is refused once the file has changed.
const REQUEST_PER_LINE = `
import io, sys
with open(sys.argv[1], encoding='utf-8') as file:
    worker = {'__name__': 'science_worker'}
    exec(compile(file.read(), sys.argv[1], 'exec'), worker)
for line in sys.stdin:
    sys.stdin = io.StringIO(line)
    worker['main']()
    sys.stdout.flush()
`;

export class ScienceWorkerClient {
  readonly pythonBin: string;
  readonly workerPath: string;
  readonly timeoutMs: number;

  constructor(opts: { pythonBin?: string; workerPath?: string; timeoutMs?: number } = {}) {
    this.pythonBin = opts.pythonBin || process.env.ADEPT_PYTHON || "python";
    this.workerPath = opts.workerPath || resolveScienceWorkerPath();
    this.timeoutMs = opts.timeoutMs ?? 60_000;
  }

  /**
   * Runs an action in a Python process of its own. `before` gets the versions which that very process has loaded. The
   * action starts when it returns, and not at all if it throws: the journal can name the environment before the run.
   */
  async call<T = Record<string, unknown>>(
    action: string,
    params: Record<string, unknown> = {},
    before?: (environment: ScienceEnvironment) => void,
  ): Promise<T> {
    const source = fs.readFileSync(this.workerPath, "utf8");
    const hash = createHash("sha256").update(source).digest("hex").slice(0, 16);
    const cachedPath = path.join(os.tmpdir(), `adept-science-worker-${hash}.py`);
    if (!fs.existsSync(cachedPath)) {
      const tmp = `${cachedPath}.${randomUUID()}.tmp`;
      fs.writeFileSync(tmp, source, "utf8");
      try {
        fs.renameSync(tmp, cachedPath);
      } catch {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // A failed rename means another worker wrote the same cached file first; a leftover temp file is harmless.
        }
      }
    }
    const proc = runExecFile(
      this.pythonBin,
      ["-I", "-X", "utf8", ...(before ? ["-c", REQUEST_PER_LINE] : []), cachedPath],
      {
        encoding: "utf8",
        timeout: this.timeoutMs,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      },
    );
    proc.child.stdin?.on("error", () => {});
    const request = JSON.stringify({ action, params }) + "\n";
    let refused: { reason: unknown } | undefined;
    if (before) {
      // Without a process there is no output either: `proc` says why.
      const lines = proc.child.stdout && createInterface({ input: proc.child.stdout });
      lines?.once("line", line => {
        try {
          before(JSON.parse(line) as ScienceEnvironment);
          proc.child.stdin?.end(request);
        } catch (reason) {
          refused = { reason };
          proc.child.kill();
        }
      });
      proc.child.stdin?.write(JSON.stringify({ action: "environment" }) + "\n");
    } else {
      proc.child.stdin?.end(request);
    }
    try {
      const { stdout } = await proc;
      return JSON.parse(before ? stdout.slice(stdout.indexOf("\n") + 1) : stdout) as T;
    } catch (err) {
      if (refused) throw refused.reason;
      // execFile rejects with an Error that carries the worker's stderr (a string, as encoding is utf8).
      const stderr =
        typeof err === "object" && err !== null && "stderr" in err && typeof err.stderr === "string"
          ? err.stderr.trim()
          : "";
      throw new ServiceError(
        "SERVICE_ERROR",
        `Science worker '${action}' failed: ${stderr || (err instanceof Error && err.message) || String(err)}`,
      );
    }
  }

  environment() {
    return this.call<ScienceEnvironment>("environment");
  }

  verifyOscillatorCas(params: { massKg?: number; stiffnessNm?: number; displacementM?: number; velocityMs?: number }) {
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

  solveOscillator(
    params: {
      massKg?: number;
      stiffnessNm?: number;
      displacementM?: number;
      velocityMs?: number;
      toleranceM?: number;
      seedUnitError?: boolean;
    },
    before?: (environment: ScienceEnvironment) => void,
  ) {
    return this.call<{
      period: number;
      analyticalPeriod: number;
      samples: Record<"t" | "x" | "v" | "reference" | "residual", number[]>;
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
    }>("oscillator.solve", params, before);
  }

  numericCompare(params: { left: number | number[]; right: number | number[]; atol?: number; rtol?: number }) {
    return this.call<{
      passed: boolean;
      maxAbsError?: number;
      maxRelError?: number;
      error?: string;
    }>("verify.numeric_compare", params);
  }

  propagateUncertainty(params: {
    formula: string;
    inputs: Array<{
      name: string;
      value: number;
      uncertainty: number;
      unit?: string;
      type?: "A" | "B";
      dof?: number | null;
      distribution?: "normal" | "uniform" | "triangular" | "student_t";
    }>;
    correlations?: Array<{ left: string; right: string; r: number }>;
    correlationMatrix?: number[][];
    outputUnit?: string;
    coverageProbability?: number;
    monteCarloSamples?: number;
    seed?: number;
  }) {
    return this.call<{
      formula: string;
      formulaLatex: string;
      value: number;
      unit: string | null;
      temperatureSemantics?: "absolute" | "interval" | null;
      uncertaintyGUM: number;
      expandedUncertaintyGUM: number;
      coverageFactor: number;
      effectiveDof: number | null;
      coverageProbability: number;
      uncertaintyMC: number;
      mcMean: number;
      mcMedian: number;
      intervalLow: number;
      intervalHigh: number;
      asymmetric: boolean;
      nearZero: boolean;
      absDiffMean: number;
      absDiffStd: number;
      relDiffPct: number | null;
      gumMcConsistent: boolean;
      convergence: {
        samples: number;
        seed: number;
        halfMeanDiff: number;
        halfStdDiff: number;
        converged: boolean;
      };
      budget: Array<{
        name: string;
        value: number;
        uncertainty: number;
        unit: string | null;
        type: string;
        dof: number | null;
        distribution: string;
        sensitivity: number;
        varianceContribution: number;
        sharePct: number;
      }>;
    }>("metrology.propagate_uncertainty", params as Record<string, unknown>);
  }

  calibrationFit(params: {
    x: number[];
    y: number[];
    sigmaY?: number[];
    model?: "linear" | "quadratic" | "power" | "exponential";
    xLabel?: string;
    yLabel?: string;
    xUnit?: string;
    yUnit?: string;
  }) {
    return this.call<{
      model: string;
      parameters: Record<string, number>;
      uncertainties: Record<string, number>;
      covarianceMatrix: number[][];
      chi2: number;
      dof: number;
      reducedChi2: number | null;
      r2: number;
      residuals: number[];
      series: {
        x: number[];
        y: number[];
        sigmaY: number[] | null;
        yFit: number[];
        residuals: number[];
      };
      svg: string;
    }>("metrology.calibration_fit", params as Record<string, unknown>);
  }

  auditUnits(params: { source: string }) {
    return this.call<{
      passed: boolean;
      errorCount: number;
      warningCount: number;
      findings: Array<{
        severity: "error" | "warning";
        code: string;
        line: number;
        message: string;
        explanation: string;
      }>;
    }>("metrology.audit_units", params);
  }

  verifyStatisticalEquivalence(params: {
    method: "tost_mean" | "ci_equivalence";
    samples: number[];
    referenceValue: number;
    equivalenceMargin: number;
    confidenceLevel: number;
  }) {
    return this.call<{
      method: "tost_mean" | "ci_equivalence";
      passed: boolean;
      n: number;
      df: number;
      mean: number;
      std: number;
      se: number;
      referenceValue: number;
      equivalenceMargin: number;
      confidenceLevel: number;
      pValue: number | null;
      ciLow: number;
      ciHigh: number;
    }>("verify.statistical_equivalence", params as Record<string, unknown>);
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

export function oscillatorInputs(input: Omit<OscillatorWorkflowInput, "attemptId">) {
  return {
    massKg: input.massKg ?? 1,
    stiffnessNm: input.stiffnessNm,
    displacementM: input.displacementM ?? 1,
    velocityMs: input.velocityMs ?? 0,
    toleranceM: input.toleranceM ?? 1e-6,
    seedUnitError: Boolean(input.seedUnitError),
  };
}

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
          observed: c.observed ?? 0,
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

  const caseData = oscillatorInputs(input);
  const sourceBytes = fs.readFileSync(worker.workerPath);
  const sourceHash = project.put(sourceBytes);
  const targetHash = project.json(caseData);
  let envHash = "";
  // The journal names the environment before the run, so the process that solves it says first which one it has.
  const out = await worker.solveOscillator(caseData, environment => {
    envHash = project.json(environment);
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
      throw new ServiceError("ATTEMPT_UNCERTAIN", "Interrupted attempt. Inspect it and use a new attempt ID to rerun.");
    }
  });
  const artifactHash = project.put(Buffer.from(out.svg, "utf8"));
  const { t, x, v, reference, residual } = out.samples;
  const unit = caseData.seedUnitError ? "mm" : "m";
  const axis = (semanticId: string, label: string, unit: string) => ({ semanticId, label, unit });
  const xAxis = axis("time", "t", "s"),
    yAxis = axis("displacement", "x", unit);
  const plot = scientificPlotSchema.parse({
    schema: "adept.plot.v1",
    title: "Displacement",
    xAxis,
    yAxis,
    series: [
      { id: "x", label: "x", x: t, y: x, role: "data" },
      ...(caseData.seedUnitError
        ? []
        : [
            { id: "reference", label: "Reference", x: t, y: reference, role: "reference" },
            { id: "residual", label: "Residual", x: t, y: residual, role: "residual" },
          ]),
    ],
  });
  const table = scientificTableSchema.parse({
    schema: "adept.table.v1",
    columns: [
      xAxis,
      yAxis,
      axis("velocity", "v", "m/s"),
      axis("reference", "Reference", "m"),
      axis("residual", "Residual", "m"),
    ].map(a => ({ ...a, id: a.semanticId, type: "number", nullable: false })),
    rows: t
      .map((time, i) => [time, x[i], v[i], reference[i], caseData.seedUnitError ? null : residual[i]])
      .map(row => (caseData.seedUnitError ? [...row.slice(0, 4), Number(row[1]) / 1000 - Number(row[3])] : row)),
  });
  const base = { artifactSchemaVersion: 2 as const, packaged: true as const };
  project.finishV2(input.attemptId + "/finish", {
    schema: 2,
    domain: "physics",
    bindingId: bId,
    primaryArtifactId: "period",
    attempt: {
      attemptId: input.attemptId,
      inputRevision: targetHash,
      source: sourceHash,
      environment: envHash,
    },
    sourceDigest: sourceHash,
    environmentDigest: envHash,
    inputDigests: { target: targetHash },
    execution: {
      engineId: "adept.science.oscillator",
      engineVersion: "2",
      entrypoint: "science_worker.py",
      sourceDigest: sourceHash,
      environmentDigest: envHash,
    },
    reproducibility: {
      criterion: "numerical",
      conditions: ["deterministic_local"],
      atol: 1e-9,
      rtol: 1e-9,
      seeds: {},
      knownNondeterminism: [],
      environmentDigest: envHash,
    },
    artifacts: [
      {
        ...base,
        artifactId: "period",
        semanticId: "oscillator.period",
        kind: "quantity",
        role: "primary",
        label: "T",
        unit: "s",
        value: out.period,
        mediaType: "application/json",
        digest: project.json({ value: out.period, unit: "s" }),
      },
      {
        ...base,
        artifactId: "trajectory",
        kind: "figure",
        label: "x(t)",
        mediaType: "image/svg+xml",
        digest: artifactHash,
        seriesDigest: project.json(plot),
        xAxis,
        yAxis,
        origin: "numeric",
      },
      {
        ...base,
        artifactId: "trajectory_samples",
        kind: "table",
        label: "Trajectory",
        mediaType: "application/json",
        format: "json",
        digest: project.json(table),
        columns: table.columns,
        rowCount: table.rows.length,
        previewRows: table.rows.slice(0, 5),
      },
    ],
    checks: out.checks.map((c, i) => ({
      ...c,
      artifactId: i ? "trajectory" : "period",
      checkId: input.attemptId + ":" + c.engine + ":" + i,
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
