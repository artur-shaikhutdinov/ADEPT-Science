import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "../packages/storage/src/index.ts";

test("canonical research graph supports multi-binding stale propagation, unit-error blocking, and objection disposition [US-071][US-084]", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v04-graph-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

  const p = new Project(root);
  try {
    const src = p.put(Buffer.from("# oscillator solver\n"));
    const env = p.json({ python: "3.15", pint: "0.26.2" });
    const k4 = p.json({ massKg: 1, stiffnessNm: 4 });
    const k9 = p.json({ massKg: 1, stiffnessNm: 9 });
    const svg4 = p.put(Buffer.from("<svg>k4</svg>"));
    const svg9 = p.put(Buffer.from("<svg>k9</svg>"));
    const svgBad = p.put(Buffer.from("<svg>bad-units</svg>"));

    // Custom binding (not hardcoded oscillator.period!)
    const customBinding = "report.figure1.period";
    p.commit({
      requestId: "b-t1",
      type: "BindingTargetChanged",
      data: { bindingId: customBinding, target: k4, label: "Figure 1 Oscillator Period" },
    });
    p.commit({
      requestId: "r1-start",
      type: "RunRequested",
      data: { attempt: "R1", bindingId: customBinding, target: k4, source: src, environment: env },
    });
    p.finishV2("r1-finish", {
      schema: 2,
      attempt: { attemptId: "R1", inputRevision: k4, source: src, environment: env },
      bindingId: customBinding,
      sourceDigest: src,
      environmentDigest: env,
      inputDigests: {},
      primaryArtifactId: "T",
      artifacts: [
        {
          artifactSchemaVersion: 2,
          artifactId: "T",
          kind: "quantity",
          label: "T",
          unit: "s",
          value: Math.PI,
          digest: svg4,
        },
      ],
      execution: {
        engineId: "adept.script.node",
        engineVersion: process.version,
        entrypoint: "fixture.mjs",
        sourceDigest: src,
        environmentDigest: env,
      },
      reproducibility: {
        criterion: "numerical",
        atol: 1e-9,
        rtol: 1e-9,
        conditions: ["deterministic_local"],
        environmentDigest: env,
        seeds: {},
        knownNondeterminism: [],
      },
      checks: [{ name: "CAS residual", criterion: "0", observed: 0, passed: true }],
    });

    // Accept R1 on customBinding
    const rec1 = p.reviewBinding({
      projectId: p.projectId,
      requestId: "accept-r1",
      bindingId: customBinding,
      candidate: "R1",
      decision: "Accepted",
      expectedAccepted: null,
      expectedTarget: k4,
    });
    assert.equal(rec1.bindingId, customBinding);
    assert.equal(p.bindings.get(customBinding)?.accepted, "R1");

    // Change target to k=9 -> R1 stays published, becomes stale!
    p.commit({
      requestId: "b-t2",
      type: "BindingTargetChanged",
      data: { bindingId: customBinding, target: k9 },
    });

    // Candidate with failed Pint SI unit verification -> blocked from normal acceptance!
    p.commit({
      requestId: "bad-start",
      type: "RunRequested",
      data: { attempt: "unit-error", bindingId: customBinding, target: k9, source: src, environment: env },
    });
    p.finishV2("bad-finish", {
      schema: 2,
      attempt: { attemptId: "unit-error", inputRevision: k9, source: src, environment: env },
      bindingId: customBinding,
      sourceDigest: src,
      environmentDigest: env,
      inputDigests: {},
      primaryArtifactId: "T",
      artifacts: [
        {
          artifactSchemaVersion: 2,
          artifactId: "T",
          kind: "quantity",
          label: "T",
          unit: "s",
          value: (2 * Math.PI) / 3,
          digest: svgBad,
        },
      ],
      execution: {
        engineId: "adept.script.node",
        engineVersion: process.version,
        entrypoint: "fixture.mjs",
        sourceDigest: src,
        environmentDigest: env,
      },
      reproducibility: {
        criterion: "numerical",
        atol: 1e-9,
        rtol: 1e-9,
        conditions: ["deterministic_local"],
        environmentDigest: env,
        seeds: {},
        knownNondeterminism: [],
      },
      checks: [{ name: "CAS residual", criterion: "0", observed: 0, passed: true }],
    });
    p.recordVerification("bad-units-check", {
      checkId: "unit-error:units",
      targetAttempt: "unit-error",
      bindingId: customBinding,
      name: "Pint SI units",
      engine: "units",
      criterion: "displacement in [m]",
      observed: 0.999,
      passed: false,
      blocking: true,
      sourceDigest: src,
      envDigest: env,
    });
    assert.throws(
      () =>
        p.reviewBinding({
          projectId: p.projectId,
          requestId: "accept-bad",
          bindingId: customBinding,
          candidate: "unit-error",
          decision: "Accepted",
          expectedAccepted: "R1",
          expectedTarget: k9,
        }),
      (e: any) =>
        e.failure?.code === "CANDIDATE_INELIGIBLE" &&
        Array.isArray(e.failure?.details?.reasons) &&
        e.failure.details.reasons.includes("failed_checks"),
    );

    // Valid candidate R2 for k=9
    p.commit({
      requestId: "r2-start",
      type: "RunRequested",
      data: { attempt: "R2", bindingId: customBinding, target: k9, source: src, environment: env },
    });
    p.finishV2("r2-finish", {
      schema: 2,
      attempt: { attemptId: "R2", inputRevision: k9, source: src, environment: env },
      bindingId: customBinding,
      sourceDigest: src,
      environmentDigest: env,
      inputDigests: {},
      primaryArtifactId: "T",
      artifacts: [
        {
          artifactSchemaVersion: 2,
          artifactId: "T",
          kind: "quantity",
          label: "T",
          unit: "s",
          value: (2 * Math.PI) / 3,
          digest: svg9,
        },
      ],
      execution: {
        engineId: "adept.script.node",
        engineVersion: process.version,
        entrypoint: "fixture.mjs",
        sourceDigest: src,
        environmentDigest: env,
      },
      reproducibility: {
        criterion: "numerical",
        atol: 1e-9,
        rtol: 1e-9,
        conditions: ["deterministic_local"],
        environmentDigest: env,
        seeds: {},
        knownNondeterminism: [],
      },
      checks: [{ name: "CAS residual", criterion: "0", observed: 0, passed: true }],
    });

    // Record adversarial review with a blocking objection -> blocks normal acceptance!
    p.recordAdversarialReview("rev-r2", {
      reviewId: "adv-1",
      attempt: "R2",
      bindingId: customBinding,
      reviewerProfileId: "kimi",
      verdict: "request-changes",
      summary: "Verify tolerance sensitivity for k=9 N/m",
      evidenceDigests: [svg9],
      objections: [
        {
          objectionId: "obj-1",
          severity: "blocking",
          category: "numerical",
          summary: "Confirm SciPy rtol=1e-10 convergence at k=9 N/m",
        },
      ],
    });

    assert.ok(p.pendingInboxItems().some(i => i.kind === "objection" && i.payload.objectionId === "obj-1"));
    assert.throws(
      () =>
        p.reviewBinding({
          projectId: p.projectId,
          requestId: "accept-r2-blocked",
          bindingId: customBinding,
          candidate: "R2",
          decision: "Accepted",
          expectedAccepted: "R1",
          expectedTarget: k9,
        }),
      (e: any) =>
        e.failure?.code === "CANDIDATE_INELIGIBLE" && e.failure.details.reasons.includes("open_blocking_objections"),
    );

    // Side-by-side comparison R1 (stale, accepted) vs R2 (current, pending)
    const cmp = p.compare("R1", "R2");
    assert.equal(cmp.left.published, true);
    assert.equal(cmp.left.freshness, "stale");
    assert.equal(cmp.right.published, false);
    assert.equal(cmp.right.freshness, "current");
    assert.equal(cmp.primaryRatio, null);
    assert.equal(cmp.primaryDelta, null);
    assert.equal(cmp.primaryComparison?.reason, "open_blocking_objections");
    assert.equal(p.compare("R2", "R1").primaryComparison?.reason, "open_blocking_objections");
    assert.deepEqual(cmp.inputDiff, [{ key: "stiffnessNm", left: 4, right: 9 }]);

    // Resolve blocking objection -> R2 becomes eligible and can be accepted!
    p.decideObjection("decide-obj-1", {
      objectionId: "obj-1",
      reviewId: "adv-1",
      status: "addressed",
      reason: "Confirmed rtol=1e-10 error < 1e-9 m",
      resolvedByAttempt: "R2",
    });
    const resolved = p.compare("R1", "R2");
    assert.ok(Math.abs((resolved.primaryRatio ?? 0) - 2 / 3) < 1e-12);
    // Conflicting second decision on same objection -> REVIEW_CONFLICT
    assert.throws(
      () =>
        p.decideObjection("decide-obj-1-conflict", {
          objectionId: "obj-1",
          reviewId: "adv-1",
          status: "waived",
          reason: "Duplicate",
        }),
      (e: any) => e.failure?.code === "REVIEW_CONFLICT",
    );

    const rec2 = p.reviewBinding({
      projectId: p.projectId,
      requestId: "accept-r2",
      bindingId: customBinding,
      candidate: "R2",
      decision: "Accepted",
      expectedAccepted: "R1",
      expectedTarget: k9,
    });
    assert.equal(rec2.candidate, "R2");
    assert.equal(p.bindings.get(customBinding)?.accepted, "R2");

    // Lineage from binding and from SVG artifact digest takes <= 2 hops
    const linFromBinding = p.lineage(`binding:${customBinding}`);
    assert.equal(linFromBinding.attemptId, "R2");
    assert.equal(linFromBinding.artifactDigest, svg9);
    assert.ok(linFromBinding.hops <= 2);

    const linFromArtifact = p.lineage(svg9);
    assert.equal(linFromArtifact.attemptId, "R2");
    assert.equal(linFromArtifact.published, true);
    assert.ok(linFromArtifact.hops <= 2);

    // Custom canonical graph nodes & edges
    p.commit({
      requestId: "hyp-1",
      type: "GraphNodeUpserted",
      data: { id: "hypothesis:h1", kind: "hypothesis", label: "Period scales as k^(-1/2)", data: {} },
    });
    p.commit({
      requestId: "edge-1",
      type: "GraphEdgeAdded",
      data: { kind: "supports", from: "attempt:R2", to: "hypothesis:h1" },
    });
    const snap = p.graphSnapshot();
    assert.ok(snap.nodes.some(n => n.id === "hypothesis:h1"));
    assert.ok(snap.edges.some(e => e.kind === "supports" && e.from === "attempt:R2" && e.to === "hypothesis:h1"));
  } finally {
    p.close();
  }
});
