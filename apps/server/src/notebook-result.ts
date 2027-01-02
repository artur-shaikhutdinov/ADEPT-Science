import {
  canonical,
  digest,
  inspectNotebook,
  resultManifestV2Schema,
  ServiceError,
  reproducibilityVerificationSchema,
} from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { notebookRows } from "../../../packages/execution/src/python-cells.ts";
import { compareCapture, notebookRun, startBatch, waitForBatch } from "./kernel.ts";
import { history } from "./notebooks.ts";

function invalid(message: string): never {
  throw new ServiceError("INVALID_REQUEST", message);
}

// Recompute the comparison rather than trusting a flag embedded in an imported snapshot.
function evidence(p: Project, versionId: string, runId: string) {
  const version = history(p).find(v => v.eventId === versionId);
  const run = notebookRun(p, versionId, runId);
  if (run.live || !version?.capturedRunId || !run.reportDigest || run.outcome !== "completed" || !run.profileDigest)
    invalid("A pinned, complete replay of a captured notebook is required");
  const cells = inspectNotebook(p.bytes(version.digest)).cells;
  const report = JSON.parse(p.bytes(run.reportDigest).toString("utf8"));
  const rows = notebookRows.parse(report.rows);
  const comparison = compareCapture(p, version.capturedRunId, cells, run, { ...report, rows });
  if (
    rows.some(
      (_, i) =>
        report.trace?.[i]?.revision !== digest(cells[run.positions[i]].source) ||
        report.trace[i].executionId !== runId + "/" + i,
    )
  )
    invalid("Invalid replay trace");
  const engine = run.engine ?? "python";
  const environment = {
    engine,
    profileDigest: run.profileDigest,
    executableDigest: report.executableDigest,
    adapterDigest: report.adapterDigest ?? null,
    environmentDigest: report.environmentDigest ?? null,
    sandbox: report.sandbox,
  };
  const output = rows.map(({ outputs, controls }) => ({ outputs, controls: controls ?? [] }));
  return { version, run, reportDigest: run.reportDigest, environment, output, comparison };
}
export function proposeNotebook(p: Project, versionId: string, runId: string, requestId: string, replaces?: string) {
  p.assertHealthy();
  const attemptId = "NB-" + runId;
  const existing = p.events.find(e => e.requestId === requestId);
  if (
    existing &&
    (existing.type !== "ResultCommitted" ||
      p.results.get(attemptId)?.metadata?.versionId !== versionId ||
      existing.data.manifest !== digest(canonical(p.results.get(attemptId))))
  )
    throw new ServiceError("REQUEST_ID_REUSED", "Different notebook result");
  const { version, environment, output, comparison, reportDigest } = evidence(p, versionId, runId);
  if (comparison.snapshotCheck !== "sameOutputs") invalid("Clean replay differs from snapshot");
  const predecessor = replaces ? p.results.get(replaces) : undefined;
  if (
    replaces &&
    (replaces === attemptId ||
      predecessor?.execution?.engineId !== "adept.notebook" ||
      !predecessor.bindingId.startsWith("notebook.") ||
      predecessor.metadata?.engine !== environment.engine)
  )
    invalid("Select an accepted notebook result from the same engine");
  const bindingId = predecessor?.bindingId ?? "notebook." + version.notebookId;
  const prior = p.results.get(attemptId);
  if (prior) {
    if (
      prior.sourceDigest !== version.digest ||
      prior.inputDigests.replay !== reportDigest ||
      prior.bindingId !== bindingId ||
      prior.metadata?.replaces !== replaces
    )
      invalid("Conflicting notebook result");
    return { attemptId, bindingId };
  }
  const sourceDigest = version.digest;
  const environmentDigest = p.json(environment);
  const target = p.json({ versionId, sourceDigest, environmentDigest, reference: version.capturedRunId });
  const manifest = resultManifestV2Schema.parse({
    schema: 2,
    domain: "general",
    bindingId,
    attempt: { attemptId, inputRevision: target, source: sourceDigest, environment: environmentDigest },
    sourceDigest,
    environmentDigest,
    inputDigests: { target, replay: reportDigest },
    execution: {
      engineId: "adept.notebook",
      engineVersion: "1",
      entrypoint: version.name,
      sourceDigest,
      environmentDigest,
    },
    reproducibility: {
      criterion: "bitwise",
      conditions: ["deterministic_local"],
      environmentDigest,
      seeds: {},
      knownNondeterminism: [],
    },
    metadata: {
      ...(replaces ? { replaces } : {}),
      versionId,
      runId,
      reference: version.capturedRunId,
      engine: environment.engine,
    },
    primaryArtifactId: "outputs",
    artifacts: [
      {
        artifactSchemaVersion: 2,
        packaged: true,
        kind: "custom",
        display: "json",
        artifactId: "outputs",
        label: version.snapshotName ?? version.name,
        mediaType: "application/json",
        digest: p.json(output),
      },
    ],
    checks: [
      {
        name: "Clean replay",
        criterion: "Exact output and control match for every code cell",
        passed: true,
        observed: output.length,
        engine: "notebook",
      },
    ],
  });
  // Stable subordinate requests also allow a retry after an interrupted commit.
  const binding = p.bindings.get(bindingId);
  if (
    predecessor &&
    (!binding ||
      binding.accepted !== replaces ||
      (binding.target !== predecessor.attempt.inputRevision &&
        !(
          binding.target === target &&
          p.events.some(
            e =>
              e.requestId === attemptId + "/target" &&
              e.type === "BindingTargetChanged" &&
              e.data.bindingId === bindingId &&
              e.data.target === target,
          )
        )))
  )
    throw new ServiceError("CONFIG_CONFLICT", "Accepted notebook result changed");
  if (!binding || (predecessor && binding.target !== target))
    p.commit({ type: "BindingTargetChanged", requestId: attemptId + "/target", data: { bindingId, target } });
  if (p.bindings.get(bindingId)?.target !== target)
    throw new ServiceError("CONFIG_CONFLICT", "Notebook target changed");
  if (!p.jobs.has(attemptId))
    p.commit({
      type: "RunRequested",
      requestId: attemptId + "/run",
      data: { attempt: attemptId, bindingId, target, source: sourceDigest, environment: environmentDigest },
    });
  p.finishV2(requestId, manifest);
  return { attemptId, bindingId };
}

export async function verifyNotebook(p: Project, host: string, attemptId: string, id: string) {
  p.assertHealthy();
  const prior = p.events.find(e => e.requestId === id);
  if (prior) {
    if (prior.type !== "ReproducibilityVerified" || prior.data.attemptId !== attemptId)
      throw new ServiceError("REQUEST_ID_REUSED", "Different verification");
    const parsed = reproducibilityVerificationSchema.parse(prior.data);
    if (!parsed.passed)
      throw new ServiceError("REPRODUCIBILITY_FAILED", parsed.details ?? "Notebook reproducibility failed", parsed);
    return parsed;
  }
  const m = p.results.get(attemptId);
  const v = m?.metadata?.versionId,
    original = m?.metadata?.runId;
  if (!m || typeof v !== "string" || typeof original !== "string" || attemptId !== "NB-" + original)
    invalid("Invalid notebook provenance");
  const reference = evidence(p, v, original);
  if (
    reference.version.digest !== m.sourceDigest ||
    reference.reportDigest !== m.inputDigests.replay ||
    reference.comparison.snapshotCheck !== "sameOutputs" ||
    digest(canonical(reference.output)) !== m.artifacts[0].digest ||
    digest(canonical(reference.environment)) !== m.environmentDigest
  )
    invalid("Notebook evidence changed");
  const { positions, profileDigest } = reference.run;
  const replay = startBatch(p, host, "verify-notebook/" + id, {
    versionId: v,
    positions,
    profileDigest,
    engine: reference.environment.engine,
  });
  await waitForBatch(p, replay.runId);
  const replayRun = notebookRun(p, v, replay.runId);
  if (replayRun.outcome !== "completed" || !replayRun.reportDigest) {
    const details =
      "Clean replay " +
      replay.runId +
      " did not complete (" +
      replayRun.outcome +
      (replayRun.fault ? ": " + replayRun.fault : "") +
      ")";
    const record = {
      verificationId: id,
      attemptId,
      criterion: "bitwise" as const,
      passed: false,
      environmentMatched: replayRun.profileDigest === reference.run.profileDigest,
      runsRequested: 1,
      runsExecuted: 1,
      runsValid: 0,
      runsFailed: 1,
      verifiedAt: new Date().toISOString(),
      details,
    };
    p.recordReproducibilityVerification(id, record);
    throw new ServiceError("REPRODUCIBILITY_FAILED", details, record);
  }
  const result = evidence(p, v, replay.runId);
  const environmentMatched = canonical(reference.environment) === canonical(result.environment);
  const passed =
    environmentMatched &&
    result.comparison.snapshotCheck === "sameOutputs" &&
    canonical(reference.output) === canonical(result.output);
  const details = passed
    ? "Clean replay " + replay.runId
    : "Clean replay " +
      replay.runId +
      " failed reproducibility (" +
      (!environmentMatched ? "environment mismatch" : result.comparison.snapshotCheck) +
      ")";
  const record = {
    verificationId: id,
    attemptId,
    criterion: "bitwise" as const,
    passed,
    environmentMatched,
    runsRequested: 1,
    runsExecuted: 1,
    runsValid: passed ? 1 : 0,
    runsFailed: passed ? 0 : 1,
    verifiedAt: new Date().toISOString(),
    details,
  };
  p.recordReproducibilityVerification(id, record);
  if (!record.passed) throw new ServiceError("REPRODUCIBILITY_FAILED", details, record);
  return record;
}
