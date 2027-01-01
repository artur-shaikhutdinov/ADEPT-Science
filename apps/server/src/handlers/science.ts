import { verifyNotebook } from "../notebook-result.ts";
import { checkProof, latestProof } from "../lean.ts";
// The science worker and the oscillator runs that it computes: `science.*`, and `project.rerunVerify`, which runs a result
// again. Not here: `science.calibration.run` (data.ts).
import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { runUnitSkill } from "../skills.ts";
import {
  assertManifestV2ProvenanceInvariants,
  canonical,
  digest,
  MAX_STATISTICAL_RERUN_RUNS,
  normalizeResultManifest,
  ServiceError,
  SUPPORTED_EXECUTION_ENGINES,
  SUPPORTED_STATISTICAL_METHODS,
  type ReproducibilityVerification,
} from "../../../../packages/contracts/src/index.ts";
import { runSandboxedScriptOnce, sandboxedRunError } from "../../../../packages/execution/src/index.ts";
import { field } from "../../../../packages/harness/src/json-field.ts";
import { runOscillatorWorkflow, type ScienceWorkerClient } from "../../../../packages/science/src/index.ts";
import { oscillatorInputs } from "../../../../packages/science/src/worker.ts";
import type { Project } from "../../../../packages/storage/src/index.ts";
import { rerunCalibration } from "../data.ts";
import type { ProjectHost, RpcHandlers } from "./shared.ts";

/** The whole worker client: `runOscillatorWorkflow` takes nothing less. */
export type ScienceHost = ProjectHost<"project" | "trusted"> & { science: ScienceWorkerClient; hostDir?: string };

const isOscillatorSeries = (id: string): id is "x" | "reference" | "residual" =>
  id === "x" || id === "reference" || id === "residual";

export function scienceHandlers(host: ScienceHost) {
  async function rerunVerifyAttempt(project: Project, attemptId: string, requestId?: string | null) {
    if (!project.results.has(attemptId))
      throw new ServiceError("ATTEMPT_NOT_FOUND", `No committed result for attempt '${attemptId}'`);
    const ev = project.evidence(attemptId);
    const norm = normalizeResultManifest(ev.manifest);
    if (ev.manifest.schema === 2) {
      try {
        assertManifestV2ProvenanceInvariants(ev.manifest);
      } catch (err) {
        throw new ServiceError(
          "REPRODUCIBILITY_FAILED",
          err instanceof Error ? err.message : "ResultManifest v2 provenance mismatch",
          err instanceof ServiceError ? err.failure.details : undefined,
        );
      }
      const actualSourceDigest = digest(Buffer.from(String(ev.source || ""), "utf8"));
      if (actualSourceDigest !== ev.manifest.sourceDigest) {
        throw new ServiceError(
          "REPRODUCIBILITY_FAILED",
          `Source digest mismatch during rerun-verify: expected ${ev.manifest.sourceDigest.slice(0, 12)}, got ${actualSourceDigest.slice(0, 12)}`,
        );
      }
    }
    const spec = norm.reproducibility;
    const engineId = ev.manifest.execution?.engineId;
    if (!spec || !engineId || !SUPPORTED_EXECUTION_ENGINES.includes(engineId) || spec.criterion === "unavailable")
      throw new ServiceError("INVALID_REQUEST", "No verified execution metadata for this run");
    if (
      engineId === "adept.science.oscillator" &&
      digest(fs.readFileSync(host.science.workerPath)) !== ev.manifest.sourceDigest
    )
      throw new ServiceError("REPRODUCIBILITY_FAILED", "Installed worker differs from the recorded source");
    // P0-2: Validate statistical spec strictly before executing (no silent clamping, no unknown methods)
    let runsRequested = 1;
    if (spec.criterion === "statistical") {
      if (!spec.statistical) {
        throw new ServiceError("INVALID_REQUEST", "Statistical reproducibility requires statistical specification");
      }
      if (!(SUPPORTED_STATISTICAL_METHODS as readonly string[]).includes(spec.statistical.method)) {
        throw new ServiceError(
          "INVALID_REQUEST",
          `Unsupported statistical equivalence method: '${spec.statistical.method}' (supported: ${SUPPORTED_STATISTICAL_METHODS.join(", ")})`,
        );
      }
      if (
        !Number.isInteger(spec.statistical.runs) ||
        spec.statistical.runs < 2 ||
        spec.statistical.runs > MAX_STATISTICAL_RERUN_RUNS
      ) {
        throw new ServiceError(
          "INVALID_REQUEST",
          `Statistical runs must be an integer between 2 and ${MAX_STATISTICAL_RERUN_RUNS} (requested: ${spec.statistical.runs})`,
        );
      }
      runsRequested = spec.statistical.runs;
    }

    // P1-3: Verify actual live environment digest against expected environmentDigest
    const expectedEnvironmentDigest = spec.environmentDigest || norm.environmentDigest;
    const currentEnv =
      engineId === "adept.script.node"
        ? { runtime: "node", version: process.version }
        : await host.science.environment();
    const observedEnvironmentDigest = digest(canonical(currentEnv));
    const environmentMatched = observedEnvironmentDigest === expectedEnvironmentDigest;

    const observedValues: number[] = [];
    const observedDigests: string[] = [];
    let runsExecuted = 0;
    let runsValid = 0;
    let runsFailed = 0;
    let sandboxDriver: string | undefined;
    /** Resource-scope outcomes of the reruns (SEC-06), added to the verification details. */
    const sandboxNotes = new Set<string>();
    /** Why reruns failed, added to the verification details. */
    const failureReasons = new Set<string>();
    const stagingRoot = path.join(project.dir, "runtime", "rerun");
    const entrypointName =
      ev.manifest.schema === 2 && ev.manifest.execution?.entrypoint
        ? path.basename(ev.manifest.execution.entrypoint)
        : undefined;
    const scalarRequired =
      spec.criterion === "statistical" || (spec.criterion === "numerical" && norm.primaryValue !== null);

    const executeOnce = async (
      runIndex: number,
    ): Promise<{ valid: boolean; value: number | null; outDigest: string; error?: string }> => {
      if (engineId === "adept.science.oscillator") {
        // The recorded input of the run; a field that is missing or not a number takes the oscillator default.
        const num = (key: string) => {
          const v = field(ev.input, key);
          return typeof v === "number" ? v : undefined;
        };
        const res = await host.science.solveOscillator({
          massKg: num("massKg") ?? num("mass_kg") ?? 1,
          stiffnessNm: num("stiffnessNm") ?? num("stiffness_n_per_m") ?? 4,
          displacementM: num("displacementM") ?? 1,
          velocityMs: num("velocityMs") ?? 0,
          toleranceM: num("toleranceM") ?? 1e-6,
          seedUnitError: Boolean(field(ev.input, "seedUnitError")),
        });
        sandboxDriver = "science-worker-isolated";
        return {
          valid:
            Number.isFinite(res.period) &&
            res.checks.every(c => c.passed) &&
            ev.manifest.artifacts.every(a => {
              if (a.kind !== "figure" || !a.seriesDigest) return true;
              // The adept.plot.v1 file that the oscillator run wrote.
              const plot = JSON.parse(project.bytes(a.seriesDigest).toString()) as {
                series: { id: string; x: number[]; y: number[] }[];
              };
              return plot.series.every(r => {
                if (!isOscillatorSeries(r.id)) return false;
                const expected = res.samples[r.id];
                return (
                  r.x.length === res.samples.t.length &&
                  r.y.length === r.x.length &&
                  r.x.every((t, i) => Math.abs(t - res.samples.t[i]) <= 1e-9 && Math.abs(r.y[i] - expected[i]) <= 1e-9)
                );
              });
            }),
          value: Number.isFinite(res.period) ? res.period : null,
          outDigest: digest(canonical({ value: res.period, unit: "s" })),
        };
      }

      // P0-3: Execute script strictly through V-02 OS sandbox driver with scrubbed env
      const runtime = engineId === "adept.script.node" ? "node" : "python";
      const runRes = await runSandboxedScriptOnce({
        runtime,
        source: String(ev.source || ""),
        inputJson: ev.input ?? {},
        stagingRoot,
        entrypointName,
        extraEnv: {
          ADEPT_RERUN_INDEX: String(runIndex),
          ADEPT_SEEDS_JSON: JSON.stringify(spec.seeds ?? {}),
        },
      });
      sandboxDriver = runRes.sandbox.driver;

      // P1-3: Independently compute SHA-256 over actual raw stdout bytes (NEVER trust script-reported digest)
      const outDigest = digest(runRes.stdout);
      // Kept for valid runs too: a clean exit after hitting the process cap may have degraded results.
      if (runRes.resourceNote) sandboxNotes.add(runRes.resourceNote);
      const error = sandboxedRunError(runRes);
      if (error) {
        // A sandbox helper that could not start the script says why on stderr, and so does a script that crashed.
        const lastLine = runRes.stderr.toString("utf8").trim().split(/\r?\n/).pop()?.slice(0, 200);
        return { valid: false, value: null, outDigest, error: lastLine ? `${error}: ${lastLine}` : error };
      }

      const trimmed = runRes.stdout.toString("utf8").trim();
      let parsedVal: number | null = null;
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "number" && Number.isFinite(parsed)) {
          parsedVal = parsed;
        } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (typeof parsed.value === "number" && Number.isFinite(parsed.value)) {
            parsedVal = parsed.value;
          }
        }
      } catch {
        const num = Number(trimmed);
        if (trimmed && Number.isFinite(num)) parsedVal = num;
      }

      const valid = scalarRequired ? parsedVal !== null : true;
      return { valid, value: parsedVal, outDigest };
    };

    for (let i = 0; i < runsRequested; i++) {
      runsExecuted++;
      try {
        const r = await executeOnce(i);
        observedDigests.push(r.outDigest);
        if (r.valid) {
          runsValid++;
          if (r.value !== null) observedValues.push(r.value);
        } else {
          runsFailed++;
          failureReasons.add(r.error ?? "invalid output or failed checks");
        }
      } catch (err) {
        runsFailed++;
        failureReasons.add(err instanceof Error ? err.message : String(err));
      }
    }

    const originalValue = norm.primaryValue;
    const originalDigest = norm.primaryArtifactDigest;
    const observedDigest = observedDigests[0];
    let observedValue: number | null = observedValues.length > 0 ? observedValues[0] : null;
    let maxAbsDiff: number | null = null;
    let maxRelDiff: number | null = null;
    let pValue: number | null | undefined;
    let ciLow: number | null | undefined;
    let ciHigh: number | null | undefined;
    let passed = false;
    let details = "";

    if (spec.criterion === "bitwise") {
      if (!environmentMatched) {
        passed = false;
        details = `Bitwise reproduction failed: environmentDigest mismatch (expected ${expectedEnvironmentDigest.slice(0, 12)}, observed ${observedEnvironmentDigest.slice(0, 12)})`;
      } else if (runsFailed > 0 || !observedDigest) {
        passed = false;
        details = `Bitwise reproduction failed: sandboxed rerun failed (${runsFailed}/${runsRequested} failed)`;
      } else {
        const digestMatch = observedDigest === originalDigest;
        const valueMatch = originalValue === null || observedValue === null ? true : observedValue === originalValue;
        passed = digestMatch && valueMatch;
        if (originalValue !== null && observedValue !== null) {
          maxAbsDiff = Math.abs(observedValue - originalValue);
          maxRelDiff = originalValue !== 0 ? maxAbsDiff / Math.abs(originalValue) : null;
        }
        details = passed
          ? `Bitwise reproduction matched digest ${observedDigest.slice(0, 12)} in sandbox (${sandboxDriver})`
          : `Bitwise mismatch: expected digest ${originalDigest.slice(0, 12)}, got ${observedDigest.slice(0, 12)}`;
      }
    } else if (spec.criterion === "numerical") {
      const atol = spec.atol ?? 1e-9;
      const rtol = spec.rtol ?? 1e-9;
      if (runsFailed > 0) {
        passed = false;
        details = `Numerical reproduction failed: rerun produced invalid or failed output (${runsFailed}/${runsRequested} failed)`;
      } else if (originalValue === null || observedValue === null) {
        passed = Boolean(observedDigest && observedDigest === originalDigest);
        details = passed
          ? "Numerical rerun matched artifact digest (non-scalar result)"
          : "Numerical rerun failed: missing scalar value and digest mismatch";
      } else {
        maxAbsDiff = Math.abs(observedValue - originalValue);
        maxRelDiff = originalValue !== 0 ? maxAbsDiff / Math.abs(originalValue) : null;
        const limit = atol + rtol * Math.abs(originalValue);
        passed = maxAbsDiff <= limit;
        details = passed
          ? `Numerical reproduction passed (|Δ|=${maxAbsDiff.toExponential(3)} <= ${limit.toExponential(3)}, sandbox=${sandboxDriver})`
          : `Numerical reproduction failed (|Δ|=${maxAbsDiff.toExponential(3)} > ${limit.toExponential(3)}; expected ${originalValue}, got ${observedValue})`;
      }
    } else {
      // P0-2: Authentic statistical equivalence via Student-t TOST or CI equivalence; fail closed on incomplete samples
      const stat = spec.statistical!;
      const allowPartial = Boolean(stat.allowPartialSamples);
      if (originalValue === null) {
        passed = false;
        details = "Statistical reproduction failed: original attempt has no numeric reference value";
      } else if ((!allowPartial && (runsFailed > 0 || runsValid < runsRequested)) || observedValues.length < 2) {
        passed = false;
        details = `Statistical reproduction failed: incomplete sample (${runsValid}/${runsRequested} valid, ${runsFailed} failed)`;
      } else {
        const eq = await host.science.verifyStatisticalEquivalence({
          method: stat.method,
          samples: observedValues,
          referenceValue: originalValue,
          equivalenceMargin: stat.equivalenceMargin,
          confidenceLevel: stat.confidenceLevel,
        });
        observedValue = eq.mean;
        maxAbsDiff = Math.abs(eq.mean - originalValue);
        maxRelDiff = originalValue !== 0 ? maxAbsDiff / Math.abs(originalValue) : null;
        pValue = eq.pValue;
        ciLow = eq.ciLow;
        ciHigh = eq.ciHigh;
        passed = eq.passed;
        const pInfo = eq.pValue !== null ? `, p=${eq.pValue.toExponential(3)}` : "";
        details = passed
          ? `Statistical equivalence passed (${eq.method}, n=${eq.n}/${runsRequested}, CI=[${eq.ciLow.toFixed(6)}, ${eq.ciHigh.toFixed(6)}]${pInfo})`
          : `Statistical equivalence failed (${eq.method}, n=${eq.n}/${runsRequested}, CI=[${eq.ciLow.toFixed(6)}, ${eq.ciHigh.toFixed(6)}]${pInfo}, margin=±${stat.equivalenceMargin})`;
      }
    }

    if (failureReasons.size) details += `; reason: ${[...failureReasons].join("; ")}`;
    if (sandboxNotes.size) details += `; sandbox: ${[...sandboxNotes].join("; ")}`;

    const verificationId = `repro-${attemptId}-${randomUUID().slice(0, 8)}`;
    const record: ReproducibilityVerification = {
      verificationId,
      attemptId,
      criterion: spec.criterion,
      passed,
      runsRequested,
      runsExecuted,
      runsValid,
      runsFailed,
      ...(spec.criterion === "statistical" && spec.statistical ? { method: spec.statistical.method } : {}),
      ...(pValue !== undefined ? { pValue } : {}),
      ...(ciLow !== undefined ? { ciLow } : {}),
      ...(ciHigh !== undefined ? { ciHigh } : {}),
      environmentMatched,
      expectedEnvironmentDigest,
      observedEnvironmentDigest,
      ...(sandboxDriver ? { sandboxDriver } : {}),
      observedValue,
      originalValue,
      maxAbsDiff,
      maxRelDiff,
      ...(observedDigest ? { observedDigest } : {}),
      originalDigest,
      details,
      verifiedAt: new Date().toISOString(),
    };
    project.recordReproducibilityVerification(requestId || `rerun-verify/${verificationId}`, record);

    if (!passed) {
      throw new ServiceError("REPRODUCIBILITY_FAILED", details, record);
    }
    return record;
  }

  return {
    mapped: {
      "science.env": () => host.science.environment(),
      "science.cas.verify": p =>
        p.mode === "oscillator"
          ? host.science.verifyOscillatorCas(p)
          : host.science.verifyIdentityCas({
              // The schema refuses this mode without its two sides.
              lhs: p.lhs!,
              rhs: p.rhs!,
              symbols: p.symbols ?? undefined,
              ...(p.assumptions ? { assumptions: p.assumptions } : {}),
            }),
      "science.units.check": p => host.science.checkUnits(p),
      "science.lean.check": ({ projectId, requestId, ...target }) => {
        const rt = host.requireProject(projectId);
        if (!rt.trusted) throw new ServiceError("UNAUTHORIZED", "Trusted project required");
        return checkProof(rt.project, host.hostDir, requestId, target);
      },
      "science.lean.latest": ({ projectId, ...target }) => latestProof(host.requireProject(projectId).project, target),
      "skill.runUnits": ({ projectId, requestId, ...params }) =>
        runUnitSkill(host.requireProject(projectId).project, requestId, params, p => host.science.checkUnits(p)),
      "science.oscillator.editStiffness": ({ projectId, requestId, expectedTarget, stiffnessNm }) => {
        const project = host.requireProject(projectId).project;
        if (!requestId)
          throw new ServiceError("INVALID_REQUEST", "Positive stiffness, target digest and request ID required");
        const prior = project.events.find(e => e.requestId === requestId);
        if (prior) {
          if (
            prior.type !== "TargetChanged" ||
            prior.data.previous !== expectedTarget ||
            prior.data.stiffnessNm !== stiffnessNm
          )
            throw new ServiceError("REQUEST_ID_REUSED", "Different oscillator edit");
          return { target: String(prior.data.target) };
        }
        if (project.target !== expectedTarget) throw new ServiceError("REVIEW_CONFLICT", "Oscillator inputs changed");
        const previous = JSON.parse(project.bytes(expectedTarget).toString());
        if (!Number.isFinite(previous.stiffnessNm))
          throw new ServiceError("INVALID_REQUEST", "Expected oscillator inputs");
        const target = project.json(oscillatorInputs({ ...previous, stiffnessNm }));
        project.commit({ requestId, type: "TargetChanged", data: { target, previous: expectedTarget, stiffnessNm } });
        return { target };
      },
      "science.oscillator.run": async ({
        projectId,
        bindingId,
        stiffnessNm,
        seedUnitError,
        updateTarget,
        ...inputs
      }) => {
        const rt = host.requireProject(projectId);
        return await runOscillatorWorkflow(
          rt.project,
          {
            ...inputs,
            ...(bindingId ? { bindingId } : {}),
            stiffnessNm: stiffnessNm ?? 4,
            seedUnitError: seedUnitError === true,
            updateTarget: updateTarget !== false,
          },
          host.science,
        );
      },
      "science.verify.record": ({ projectId, requestId, check }) => {
        const rt = host.requireProject(projectId);
        return rt.project.recordVerification(requestId || `verify/${check.checkId}`, check);
      },
      "science.metrology.propagate": p => host.science.propagateUncertainty(p),
      "science.metrology.fit": p => host.science.calibrationFit(p),
      "science.metrology.auditUnits": p => host.science.auditUnits(p),
      "project.rerunVerify": async ({ projectId, requestId, attemptId }) => {
        const rt = host.requireProject(projectId);
        if (rt.project.results.get(attemptId)?.execution?.engineId === "adept.notebook") {
          if (!rt.trusted || !host.hostDir) throw new ServiceError("UNAUTHORIZED", "Trusted project required");
          return verifyNotebook(rt.project, host.hostDir, attemptId, requestId || randomUUID());
        }
        if (rt.project.results.get(attemptId)?.execution?.engineId === "adept.science.calibration")
          return rerunCalibration(rt.project, attemptId, requestId || randomUUID());
        return await rerunVerifyAttempt(rt.project, attemptId, requestId);
      },
    } satisfies Partial<RpcHandlers>,
  };
}
