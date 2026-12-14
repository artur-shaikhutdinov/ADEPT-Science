import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
import {
  bindingReviewCommand,
  digest,
  normalizeResultManifest,
  resultManifestV2Schema,
  type ResultManifestV1,
  type ResultManifestV2,
} from "../packages/contracts/src/index.ts";
import {
  createProjectState,
  propagateStaleFrom,
} from "../packages/domain/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import { HostServer, HostClient } from "../apps/server/src/index.ts";

function makeTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("V-06.1 ResultManifest v2 validation, normalization, V1 backward compatibility, and generalized reviewCommand", () => {
  const dir = makeTempDir("adept-v06-manifest-");
  try {
    const p = new Project(dir);
    try {
      const targetHash = p.json({ V: 5.0, I: 0.5 });
      const sourceHash = p.put(Buffer.from("print('{\"value\": 10.0}')\n", "utf8"));
      const envHash = p.json({ python: "3.12" });
      const artifactHash = p.json({ value: 10.0, unit: "ohm" });

      p.commit({
        requestId: "b1/target",
        type: "BindingTargetChanged",
        data: { bindingId: "metrology.resistance", target: targetHash, label: "Resistance R" },
      });
      p.commit({
        requestId: "m1/start",
        type: "RunRequested",
        data: {
          attempt: "M1",
          bindingId: "metrology.resistance",
          target: targetHash,
          source: sourceHash,
          environment: envHash,
        },
      });

      const manifestV2: ResultManifestV2 = {
        schema: 2,
        attempt: {
          attemptId: "M1",
          inputRevision: targetHash,
          source: sourceHash,
          environment: envHash,
        },
        bindingId: "metrology.resistance",
        domain: "engineering",
        sourceDigest: sourceHash,
        environmentDigest: envHash,
        inputDigests: { target: targetHash },
        primaryArtifactId: "res-r",
        artifacts: [
          {
            artifactSchemaVersion: 1,
            artifactId: "res-r",
            kind: "quantity",
            label: "Resistance R",
            role: "primary",
            bindingId: "metrology.resistance",
            digest: artifactHash,
            mediaType: "application/json",
            packaged: true,
            value: 10.0,
            unit: "ohm",
            uncertaintyGUM: 0.12,
            uncertaintyMC: 0.121,
            coverageFactor: 2.0,
            coverageProbability: 0.95,
          },
          {
            artifactSchemaVersion: 1,
            artifactId: "ext-raw",
            kind: "dataset_ref",
            label: "External raw sensor dump",
            role: "input",
            packaged: false,
            externalUri: "file:///mnt/lab/raw.parquet",
            value: null,
            missingReason: "external_unmounted",
          },
        ],
        checks: [
          {
            checkId: "m1:gum-mc",
            artifactId: "res-r",
            name: "GUM vs MC consistency",
            engine: "metrology",
            criterion: "|mc - gum| <= 0.25*u_c",
            observed: 0.001,
            expected: 0,
            tolerance: 0.03,
            unit: "ohm",
            passed: true,
            blocking: true,
          },
        ],
        reproducibility: {
          criterion: "numerical",
          conditions: ["deterministic_local"],
          atol: 1e-6,
          rtol: 1e-6,
          seeds: { mc: 42 },
          knownNondeterminism: [],
          environmentDigest: envHash,
        },
      };

      assert.equal(resultManifestV2Schema.safeParse(manifestV2).success, true);
      p.finishV2("m1/finish", manifestV2);

      // Verify store integrity & evidence
      const verified = p.verify();
      assert.equal(verified.ok, true);
      const ev = p.evidence("M1") as any;
      assert.equal(ev.manifest.schema, 2);
      assert.equal(ev.manifestV2.bindingId, "metrology.resistance");
      assert.equal(ev.artifactPayloads["res-r"].value, 10.0);

      // Generalized bindingReviewCommand accepts non-oscillator bindingId
      const parsedReview = bindingReviewCommand({
        projectId: p.projectId,
        requestId: "rev-m1",
        bindingId: "metrology.resistance",
        candidate: "M1",
        decision: "Accepted",
        expectedAccepted: null,
        expectedTarget: targetHash,
      });
      assert.equal(parsedReview.bindingId, "metrology.resistance");

      // Reopen project from disk to verify V2 replay + snapshot
      const receipt = p.reviewBinding(parsedReview);
      assert.equal(receipt.decision, "Accepted");
      p.checkpoint();
    } finally {
      p.close();
    }

    const reopened = new Project(dir);
    try {
      const sum = reopened.summary();
      const m1 = sum.attempts.find(a => a.id === "M1") as any;
      assert.equal(m1.manifestSchema, 2);
      assert.equal(m1.primaryValue, 10.0);
      assert.equal(m1.primaryUnit, "ohm");
      assert.equal(m1.published, true);
    } finally {
      reopened.close();
    }

    // V1 normalization backward compatibility
    const v1: ResultManifestV1 = {
      schema: 1,
      attempt: {
        attemptId: "R1",
        inputRevision: "a".repeat(64),
        source: "b".repeat(64),
        environment: "c".repeat(64),
      },
      artifact: "d".repeat(64),
      period: Math.PI,
      checks: [{ name: "CAS residual", criterion: "0", observed: 0, passed: true }],
    };
    const norm1 = normalizeResultManifest(v1);
    assert.equal(norm1.schema, 1);
    assert.equal(norm1.primaryValue, Math.PI);
    assert.equal(norm1.primaryUnit, "s");
    assert.equal(norm1.period, Math.PI);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("V-06.1 Epistemic graph typed stale propagation, multi-evidence claims, cycles, and dead_end preservation", () => {
  const dir = makeTempDir("adept-v06-epistemic-");
  try {
    const p = new Project(dir);
    try {
      const d1 = p.put(Buffer.from("dataset-v1", "utf8"));
      const d2 = p.put(Buffer.from("dataset-v2", "utf8"));

      // Build epistemic graph:
      // dataset:raw -> (consumed) -> experiment:exp1 -> (produced) -> evidence:e1 -> (supports) -> claim:c1
      //                                                            -> (cites) <- citation:cit1
      //                                                            -> (binds_manuscript) <- manuscript:sec2
      // evidence:e2 (independent) -> (supports) -> claim:c1
      // evidence:e_indep (independent branch) --supersedes--> evidence:e1 (must NOT become stale)
      // dead_end:neg1 --derivedFrom--> dataset:raw (must stay dead_end, preserved forever)
      p.recordEpistemicNode("ep/1", {
        nodeId: "dataset:raw",
        kind: "dataset",
        label: "Raw calibration dataset",
        digest: d1,
        data: {},
        edges: [],
      });
      p.recordEpistemicNode("ep/2", {
        nodeId: "experiment:exp1",
        kind: "experiment",
        label: "Calibration fit 1",
        data: {},
        edges: [{ kind: "consumed", targetId: "dataset:raw", direction: "outgoing" }],
      });
      p.recordEpistemicNode("ep/3", {
        nodeId: "evidence:e1",
        kind: "evidence",
        label: "Primary calibration evidence",
        data: {},
        edges: [{ kind: "produced", targetId: "experiment:exp1", direction: "incoming" }],
      });
      p.recordEpistemicNode("ep/4", {
        nodeId: "evidence:e2",
        kind: "evidence",
        label: "Independent secondary evidence",
        data: {},
        edges: [],
      });
      p.recordEpistemicNode("ep/5", {
        nodeId: "claim:c1",
        kind: "claim",
        label: "Sensor is linear within 0.5%",
        data: {},
        edges: [
          { kind: "supports", targetId: "evidence:e1", direction: "incoming" },
          { kind: "supports", targetId: "evidence:e2", direction: "incoming" },
        ],
      });
      p.recordEpistemicNode("ep/6", {
        nodeId: "citation:cit1",
        kind: "citation",
        label: "Table 1 reference",
        data: {},
        edges: [{ kind: "cites", targetId: "evidence:e1", direction: "outgoing" }],
      });
      p.recordEpistemicNode("ep/7", {
        nodeId: "manuscript:sec2",
        kind: "manuscript_fragment",
        label: "Section 2.3 Results",
        data: {},
        edges: [{ kind: "binds_manuscript", targetId: "evidence:e1", direction: "outgoing" }],
      });
      p.recordEpistemicNode("ep/8", {
        nodeId: "evidence:e_indep",
        kind: "evidence",
        label: "Superseding independent branch",
        data: {},
        edges: [{ kind: "supersedes", targetId: "evidence:e1", direction: "outgoing" }],
      });
      p.recordEpistemicNode("ep/9", {
        nodeId: "dead_end:neg1",
        kind: "dead_end",
        label: "Null result: quadratic term insignificant",
        data: { reason: "p=0.78" },
        edges: [{ kind: "derivedFrom", targetId: "dataset:raw", direction: "outgoing" }],
      });

      // Update dataset:raw digest -> triggers stale propagation!
      p.recordEpistemicNode("ep/10", {
        nodeId: "dataset:raw",
        kind: "dataset",
        label: "Raw calibration dataset v2",
        digest: d2,
        data: { version: 2 },
        edges: [],
      });

      const snap1 = p.graphSnapshot();
      const byId = (id: string) => snap1.nodes.find(n => n.id === id);

      assert.equal(byId("experiment:exp1")?.freshness, "stale");
      assert.equal(byId("evidence:e1")?.freshness, "stale");
      assert.equal(byId("citation:cit1")?.freshness, "stale");
      assert.equal(byId("manuscript:sec2")?.freshness, "stale");
      // Multi-evidence claim still has active evidence:e2 -> must stay current!
      assert.equal(byId("claim:c1")?.freshness, "current");
      // Independent superseding branch must stay current!
      assert.equal(byId("evidence:e_indep")?.freshness, "current");
      // Dead end is preserved permanently and never marked stale/current!
      assert.equal(byId("dead_end:neg1")?.kind, "dead_end");
      assert.equal(byId("dead_end:neg1")?.status, "dead_end");

      // Check StaleExplanation edgePath on manuscript fragment
      const msExplain = p.staleExplanation("manuscript:sec2");
      assert.ok(msExplain);
      assert.equal(msExplain.rootCauseNodeId, "dataset:raw");
      assert.ok(msExplain.edgePath.length >= 3);

      // Now mark evidence:e2 stale -> claim:c1 loses its last active supporter and becomes stale!
      p.recordEpistemicNode("ep/11", {
        nodeId: "evidence:e2",
        kind: "evidence",
        label: "Independent secondary evidence",
        freshness: "stale",
        data: {},
        edges: [],
      });
      const snap2 = p.graphSnapshot();
      assert.equal(snap2.nodes.find(n => n.id === "claim:c1")?.freshness, "stale");
      assert.ok(p.staleExplanation("claim:c1"));
    } finally {
      p.close();
    }

    // Cycle safety unit test directly on pure domain state
    const st = createProjectState("00000000-0000-0000-0000-000000000001");
    st.nodes.set("n:a", { id: "n:a", kind: "derivation", label: "A", freshness: "current", createdSeq: 1, updatedSeq: 1, data: {} });
    st.nodes.set("n:b", { id: "n:b", kind: "derivation", label: "B", freshness: "current", createdSeq: 1, updatedSeq: 1, data: {} });
    st.edges.set("e1", { id: "e1", kind: "dependsOn", from: "n:b", to: "n:a", createdSeq: 1 });
    st.edges.set("e2", { id: "e2", kind: "dependsOn", from: "n:a", to: "n:b", createdSeq: 1 });
    const marked = propagateStaleFrom(st, "n:a", 2, "cycle test");
    assert.deepEqual(marked, ["n:b"]);
    assert.equal(st.nodes.get("n:b")?.freshness, "stale");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("V-06.1 project.rerunVerify verifies reproducible attempts and rejects non-reproducible ones", async () => {
  const hostDir = makeTempDir("adept-v06-host-");
  const projDir = makeTempDir("adept-v06-rerun-");
  const host = new HostServer(hostDir);
  await host.listen();
  try {
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    try {
      const opened = await client.request("host.projects.open", { root: projDir });
      // Commit a deterministic V2 script attempt and a mismatched V2 script attempt via storage
      await client.request("host.projects.close", { projectId: opened.projectId });

      const p = new Project(projDir);
      try {
        const inputHash = p.json({ a: 3, b: 4 });
        const envHash = p.json({ runtime: "node" });
        const goodSrc = Buffer.from(
          "import fs from 'node:fs';\nconst inp = JSON.parse(fs.readFileSync(process.env.ADEPT_INPUT_JSON, 'utf8'));\nconsole.log(JSON.stringify({ value: inp.a * inp.b }));\n",
          "utf8",
        );
        const goodSrcHash = p.put(goodSrc);
        const goodArtHash = p.put(Buffer.from('{"value":12}\n', "utf8"));

        p.commit({ requestId: "t/1", type: "BindingTargetChanged", data: { bindingId: "demo.product", target: inputHash } });
        p.commit({
          requestId: "g/start",
          type: "RunRequested",
          data: { attempt: "GOOD1", bindingId: "demo.product", target: inputHash, source: goodSrcHash, environment: envHash },
        });
        p.finishV2("g/finish", {
          schema: 2,
          attempt: { attemptId: "GOOD1", inputRevision: inputHash, source: goodSrcHash, environment: envHash },
          bindingId: "demo.product",
          sourceDigest: goodSrcHash,
          environmentDigest: envHash,
          inputDigests: { target: inputHash },
          primaryArtifactId: "val",
          artifacts: [
            { artifactSchemaVersion: 1, artifactId: "val", kind: "quantity", label: "a*b", role: "primary", digest: goodArtHash, packaged: true, value: 12 },
          ],
          checks: [{ name: "product", criterion: "a*b==12", observed: 12, passed: true }],
          reproducibility: {
            criterion: "numerical",
            conditions: ["deterministic_local"],
            atol: 1e-9,
            rtol: 1e-9,
            seeds: {},
            knownNondeterminism: [],
            environmentDigest: envHash,
          },
          metadata: { runtime: "node" },
        });

        // Bitwise attempt: exact stdout digest match
        const bitPayload = Buffer.from('{"value":12}\n', "utf8");
        const bitArtHash = p.put(bitPayload);
        assert.equal(bitArtHash, digest(bitPayload));
        p.commit({
          requestId: "bit/start",
          type: "RunRequested",
          data: { attempt: "BIT1", bindingId: "demo.product", target: inputHash, source: goodSrcHash, environment: envHash },
        });
        p.finishV2("bit/finish", {
          schema: 2,
          attempt: { attemptId: "BIT1", inputRevision: inputHash, source: goodSrcHash, environment: envHash },
          bindingId: "demo.product",
          sourceDigest: goodSrcHash,
          environmentDigest: envHash,
          inputDigests: { target: inputHash },
          primaryArtifactId: "val",
          artifacts: [
            { artifactSchemaVersion: 1, artifactId: "val", kind: "quantity", label: "a*b", role: "primary", digest: bitArtHash, packaged: true, value: 12 },
          ],
          checks: [{ name: "product", criterion: "bitwise", observed: 12, passed: true }],
          reproducibility: {
            criterion: "bitwise",
            conditions: ["deterministic_local"],
            seeds: {},
            knownNondeterminism: [],
            environmentDigest: envHash,
          },
          metadata: { runtime: "node" },
        });

        // Statistical equivalence attempt: runs 4 times with tiny deterministic offset <= margin
        const statSrc = Buffer.from(
          "const idx = Number(process.env.ADEPT_RERUN_INDEX || '0');\nconsole.log(JSON.stringify({ value: 10.0 + (idx % 2 === 0 ? 0.01 : -0.01) }));\n",
          "utf8",
        );
        const statSrcHash = p.put(statSrc);
        const statArtHash = p.put(Buffer.from('{"value":10.0}\n', "utf8"));
        p.commit({
          requestId: "stat/start",
          type: "RunRequested",
          data: { attempt: "STAT1", bindingId: "demo.product", target: inputHash, source: statSrcHash, environment: envHash },
        });
        p.finishV2("stat/finish", {
          schema: 2,
          attempt: { attemptId: "STAT1", inputRevision: inputHash, source: statSrcHash, environment: envHash },
          bindingId: "demo.product",
          sourceDigest: statSrcHash,
          environmentDigest: envHash,
          inputDigests: { target: inputHash },
          primaryArtifactId: "val",
          artifacts: [
            { artifactSchemaVersion: 1, artifactId: "val", kind: "quantity", label: "mc_est", role: "primary", digest: statArtHash, packaged: true, value: 10.0 },
          ],
          checks: [{ name: "stat", criterion: "equiv", observed: 10.0, passed: true }],
          reproducibility: {
            criterion: "statistical",
            conditions: ["seeded_stochastic"],
            statistical: { method: "tost_mean", equivalenceMargin: 0.1, confidenceLevel: 0.95, runs: 4 },
            seeds: { rng: 42 },
            knownNondeterminism: ["stochastic_sampling"],
            environmentDigest: envHash,
          },
          metadata: { runtime: "node" },
        });

        // Attempt claiming value 999 while script outputs 12 -> must fail with REPRODUCIBILITY_FAILED
        p.commit({
          requestId: "b/start",
          type: "RunRequested",
          data: { attempt: "BAD1", bindingId: "demo.product", target: inputHash, source: goodSrcHash, environment: envHash },
        });
        p.finishV2("b/finish", {
          schema: 2,
          attempt: { attemptId: "BAD1", inputRevision: inputHash, source: goodSrcHash, environment: envHash },
          bindingId: "demo.product",
          sourceDigest: goodSrcHash,
          environmentDigest: envHash,
          inputDigests: { target: inputHash },
          primaryArtifactId: "val",
          artifacts: [
            { artifactSchemaVersion: 1, artifactId: "val", kind: "quantity", label: "a*b", role: "primary", digest: goodArtHash, packaged: true, value: 999 },
          ],
          checks: [{ name: "product", criterion: "a*b==999", observed: 999, passed: true }],
          reproducibility: {
            criterion: "numerical",
            conditions: ["deterministic_local"],
            atol: 1e-6,
            rtol: 1e-6,
            seeds: {},
            knownNondeterminism: [],
            environmentDigest: envHash,
          },
          metadata: { runtime: "node" },
        });
      } finally {
        p.close();
      }

      const reopened = await client.request("host.projects.open", { root: projDir });
      const okRec = await client.request(
        "project.rerunVerify",
        { attemptId: "GOOD1" },
        { projectId: reopened.projectId },
      );
      assert.equal(okRec.passed, true);
      assert.equal(okRec.observedValue, 12);

      const bitRec = await client.request(
        "project.rerunVerify",
        { attemptId: "BIT1" },
        { projectId: reopened.projectId },
      );
      assert.equal(bitRec.passed, true);
      assert.equal(bitRec.criterion, "bitwise");

      const statRec = await client.request(
        "project.rerunVerify",
        { attemptId: "STAT1" },
        { projectId: reopened.projectId },
      );
      assert.equal(statRec.passed, true);
      assert.equal(statRec.criterion, "statistical");
      assert.equal(statRec.runsExecuted, 4);

      // Verify CLI `adept rerun-verify <projDir> GOOD1` against the running host (async so event loop stays free!)
      const { stdout: cliOut } = await execFileAsync(
        process.execPath,
        [path.resolve("src/cli.ts"), "rerun-verify", projDir, "GOOD1"],
        {
          encoding: "utf8",
          env: { ...process.env, ADEPT_HOST_DIR: hostDir },
        },
      );
      const cliParsed = JSON.parse(cliOut);
      assert.equal(cliParsed.passed, true);
      assert.equal(cliParsed.attemptId, "GOOD1");

      await assert.rejects(
        () =>
          client.request(
            "project.rerunVerify",
            { attemptId: "BAD1" },
            { projectId: reopened.projectId },
          ),
        (err: any) => err?.failure?.code === "REPRODUCIBILITY_FAILED" || /REPRODUCIBILITY_FAILED|Numerical reproduction failed/.test(String(err?.message)),
      );
    } finally {
      client.close();
    }
  } finally {
    await host.close();
    fs.rmSync(hostDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("V-06.1 JCGM 100/101 Metrology Engine: correlated GUM vs MC, near-zero guard, calibration fit, and AST unit audit", async () => {
  const worker = new ScienceWorkerClient();

  // 1. Correlated R = V / I with r(V, I) = +0.6 (positive correlation reduces ratio uncertainty!)
  const uncorr = await worker.propagateUncertainty({
    formula: "V / I",
    inputs: [
      { name: "V", value: 10.0, uncertainty: 0.2, unit: "volt", type: "A", dof: 9, distribution: "normal" },
      { name: "I", value: 2.0, uncertainty: 0.05, unit: "ampere", type: "B", dof: null, distribution: "normal" },
    ],
    outputUnit: "ohm",
    coverageProbability: 0.95,
    monteCarloSamples: 25000,
    seed: 123,
  });
  const corr = await worker.propagateUncertainty({
    formula: "V / I",
    inputs: [
      { name: "V", value: 10.0, uncertainty: 0.2, unit: "volt", type: "A", dof: 9, distribution: "normal" },
      { name: "I", value: 2.0, uncertainty: 0.05, unit: "ampere", type: "B", dof: null, distribution: "normal" },
    ],
    correlations: [{ left: "V", right: "I", r: 0.6 }],
    outputUnit: "ohm",
    coverageProbability: 0.95,
    monteCarloSamples: 25000,
    seed: 123,
  });

  assert.ok(Math.abs(corr.value - 5.0) < 1e-9);
  assert.equal(corr.unit, "ohm");
  assert.ok(corr.uncertaintyGUM < uncorr.uncertaintyGUM, "Positive correlation must reduce V/I uncertainty");
  assert.equal(corr.gumMcConsistent, true);
  assert.equal(corr.convergence.converged, true);
  assert.ok(corr.effectiveDof !== null && corr.effectiveDof > 9);
  assert.ok(corr.coverageFactor > 1.96);

  // 2. Near-zero guard: x - y with nominal 0 must set nearZero=true and relDiffPct=null
  const nearZero = await worker.propagateUncertainty({
    formula: "x - y",
    inputs: [
      { name: "x", value: 10.0, uncertainty: 0.1 },
      { name: "y", value: 10.0, uncertainty: 0.1 },
    ],
    monteCarloSamples: 10000,
    seed: 7,
  });
  assert.equal(nearZero.nearZero, true);
  assert.equal(nearZero.relDiffPct, null);
  assert.equal(nearZero.gumMcConsistent, true);

  // 3. Nonlinear asymmetric MC interval: x**2 with large relative uncertainty
  const nonlin = await worker.propagateUncertainty({
    formula: "x**2",
    inputs: [{ name: "x", value: 1.0, uncertainty: 0.6, distribution: "normal" }],
    monteCarloSamples: 25000,
    seed: 99,
  });
  assert.equal(nonlin.asymmetric, true);
  assert.equal(nonlin.convergence.converged, true);

  // 4. Weighted calibration fit
  const fit = await worker.calibrationFit({
    x: [1, 2, 3, 4, 5],
    y: [2.05, 3.98, 6.02, 7.95, 10.03],
    sigmaY: [0.05, 0.05, 0.05, 0.05, 0.05],
    model: "linear",
  });
  assert.ok(Math.abs(fit.parameters.slope - 2.0) < 0.05);
  assert.ok(fit.reducedChi2 !== null && fit.reducedChi2 < 5.0);
  assert.equal(fit.residuals.length, 5);
  assert.ok(fit.svg.includes("<svg"));

  // 5. AST unit audit: distinguishes error vs warning
  const auditBad = await worker.auditUnits({
    source: [
      "import math",
      "g = 9.81",
      "length_m = 2.0",
      "time_s = 3.0",
      "temp_c = 25.0",
      "bad_sum = length_m + time_s",
      "bad_exp = math.exp(length_m)",
      "bad_temp = temp_c * 2",
    ].join("\n"),
  });
  assert.equal(auditBad.passed, false);
  assert.ok(auditBad.errorCount >= 3);
  assert.ok(auditBad.warningCount >= 1);
  assert.ok(auditBad.findings.some(f => f.severity === "error" && f.code === "INCOMPATIBLE_UNIT_ADDITION"));
  assert.ok(auditBad.findings.some(f => f.severity === "error" && f.code === "DIMENSIONED_TRANSCENDENTAL_ARG"));
  assert.ok(auditBad.findings.some(f => f.severity === "error" && f.code === "OFFSET_TEMPERATURE_ARITHMETIC"));
  assert.ok(auditBad.findings.some(f => f.severity === "warning" && f.code === "BARE_PHYSICAL_CONSTANT"));

  const auditWarnOnly = await worker.auditUnits({
    source: "g = 9.81\n",
  });
  assert.equal(auditWarnOnly.passed, true);
  assert.equal(auditWarnOnly.errorCount, 0);
  assert.equal(auditWarnOnly.warningCount, 1);
});
