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
  type ResultManifestV2,
} from "../packages/contracts/src/index.ts";
import { createProjectState, propagateStaleFrom } from "../packages/domain/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import { HostServer, HostClient } from "../apps/server/src/index.ts";

function makeTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("V-06.1 ResultManifest v2 validation, normalization, and generalized reviewCommand [US-080][US-085]", () => {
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
            artifactSchemaVersion: 2,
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
            artifactSchemaVersion: 2,
            artifactId: "ext-raw",
            kind: "dataset_ref",
            label: "External raw sensor dump",
            role: "input",
            packaged: false,
            externalUri: "file:///mnt/lab/raw.parquet",
            bytes: 1234,
            digest: "d".repeat(64),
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
        execution: {
          engineId: "adept.script.node",
          engineVersion: process.version,
          entrypoint: "fixture.mjs",
          sourceDigest: sourceHash,
          environmentDigest: envHash,
        },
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
      assert.equal(ev.manifest.bindingId, "metrology.resistance");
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
    st.nodes.set("n:a", {
      id: "n:a",
      kind: "derivation",
      label: "A",
      freshness: "current",
      createdSeq: 1,
      updatedSeq: 1,
      data: {},
    });
    st.nodes.set("n:b", {
      id: "n:b",
      kind: "derivation",
      label: "B",
      freshness: "current",
      createdSeq: 1,
      updatedSeq: 1,
      data: {},
    });
    st.edges.set("e1", { id: "e1", kind: "dependsOn", from: "n:b", to: "n:a", createdSeq: 1 });
    st.edges.set("e2", { id: "e2", kind: "dependsOn", from: "n:a", to: "n:b", createdSeq: 1 });
    const marked = propagateStaleFrom(st, "n:a", 2, "cycle test");
    assert.deepEqual(marked, ["n:b"]);
    assert.equal(st.nodes.get("n:b")?.freshness, "stale");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("V-06.1 project.rerunVerify verifies reproducible attempts and rejects non-reproducible ones [US-085]", async () => {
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
        const envHash = p.json({ runtime: "node", version: process.version });
        const goodSrc = Buffer.from(
          "import fs from 'node:fs';\nconst inp = JSON.parse(fs.readFileSync(process.env.ADEPT_INPUT_JSON, 'utf8'));\nconsole.log(JSON.stringify({ value: inp.a * inp.b }));\n",
          "utf8",
        );
        const goodSrcHash = p.put(goodSrc);
        const goodArtHash = p.put(Buffer.from('{"value":12}\n', "utf8"));

        p.commit({
          requestId: "t/1",
          type: "BindingTargetChanged",
          data: { bindingId: "demo.product", target: inputHash },
        });
        p.commit({
          requestId: "g/start",
          type: "RunRequested",
          data: {
            attempt: "GOOD1",
            bindingId: "demo.product",
            target: inputHash,
            source: goodSrcHash,
            environment: envHash,
          },
        });
        p.finishV2("g/finish", {
          schema: 2,
          attempt: {
            attemptId: "GOOD1",
            inputRevision: inputHash,
            source: goodSrcHash,
            environment: envHash,
          },
          bindingId: "demo.product",
          sourceDigest: goodSrcHash,
          environmentDigest: envHash,
          inputDigests: { target: inputHash },
          primaryArtifactId: "val",
          artifacts: [
            {
              artifactSchemaVersion: 2,
              artifactId: "val",
              kind: "quantity",
              unit: "1",
              label: "a*b",
              role: "primary",
              digest: goodArtHash,
              packaged: true,
              value: 12,
            },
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
          execution: {
            engineId: "adept.script.node",
            engineVersion: process.version,
            entrypoint: "entrypoint.mjs",
            sourceDigest: goodSrcHash,
            environmentDigest: envHash,
          },
        });

        // Bitwise attempt: exact stdout digest match
        const bitPayload = Buffer.from('{"value":12}\n', "utf8");
        const bitArtHash = p.put(bitPayload);
        assert.equal(bitArtHash, digest(bitPayload));
        p.commit({
          requestId: "bit/start",
          type: "RunRequested",
          data: {
            attempt: "BIT1",
            bindingId: "demo.product",
            target: inputHash,
            source: goodSrcHash,
            environment: envHash,
          },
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
            {
              artifactSchemaVersion: 2,
              artifactId: "val",
              kind: "quantity",
              unit: "1",
              label: "a*b",
              role: "primary",
              digest: bitArtHash,
              packaged: true,
              value: 12,
            },
          ],
          checks: [{ name: "product", criterion: "bitwise", observed: 12, passed: true }],
          reproducibility: {
            criterion: "bitwise",
            conditions: ["deterministic_local"],
            seeds: {},
            knownNondeterminism: [],
            environmentDigest: envHash,
          },
          execution: {
            engineId: "adept.script.node",
            engineVersion: process.version,
            entrypoint: "entrypoint.mjs",
            sourceDigest: goodSrcHash,
            environmentDigest: envHash,
          },
        });

        // Statistical equivalence attempt: runs 4 times with tiny deterministic offset <= margin (true Student-t TOST)
        const statSrc = Buffer.from(
          "const idx = Number(process.env.ADEPT_RERUN_INDEX || '0');\nconsole.log(JSON.stringify({ value: 10.0 + (idx % 2 === 0 ? 0.005 : -0.005) }));\n",
          "utf8",
        );
        const statSrcHash = p.put(statSrc);
        const statArtHash = p.put(Buffer.from('{"value":10.0}\n', "utf8"));
        p.commit({
          requestId: "stat/start",
          type: "RunRequested",
          data: {
            attempt: "STAT1",
            bindingId: "demo.product",
            target: inputHash,
            source: statSrcHash,
            environment: envHash,
          },
        });
        p.finishV2("stat/finish", {
          schema: 2,
          attempt: {
            attemptId: "STAT1",
            inputRevision: inputHash,
            source: statSrcHash,
            environment: envHash,
          },
          bindingId: "demo.product",
          sourceDigest: statSrcHash,
          environmentDigest: envHash,
          inputDigests: { target: inputHash },
          primaryArtifactId: "val",
          artifacts: [
            {
              artifactSchemaVersion: 2,
              artifactId: "val",
              kind: "quantity",
              unit: "1",
              label: "mc_est",
              role: "primary",
              digest: statArtHash,
              packaged: true,
              value: 10.0,
            },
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
          execution: {
            engineId: "adept.script.node",
            engineVersion: process.version,
            entrypoint: "entrypoint.mjs",
            sourceDigest: statSrcHash,
            environmentDigest: envHash,
          },
        });

        // Attempt claiming value 999 while script outputs 12 -> must fail with REPRODUCIBILITY_FAILED
        p.commit({
          requestId: "b/start",
          type: "RunRequested",
          data: {
            attempt: "BAD1",
            bindingId: "demo.product",
            target: inputHash,
            source: goodSrcHash,
            environment: envHash,
          },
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
            {
              artifactSchemaVersion: 2,
              artifactId: "val",
              kind: "quantity",
              unit: "1",
              label: "a*b",
              role: "primary",
              digest: goodArtHash,
              packaged: true,
              value: 999,
            },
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
          execution: {
            engineId: "adept.script.node",
            engineVersion: process.version,
            entrypoint: "entrypoint.mjs",
            sourceDigest: goodSrcHash,
            environmentDigest: envHash,
          },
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
        () => client.request("project.rerunVerify", { attemptId: "BAD1" }, { projectId: reopened.projectId }),
        (err: any) =>
          err?.failure?.code === "REPRODUCIBILITY_FAILED" ||
          /REPRODUCIBILITY_FAILED|Numerical reproduction failed/.test(String(err?.message)),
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

test("V-06.1 JCGM 100/101 Metrology Engine: correlated GUM vs MC, near-zero guard, calibration fit, and AST unit audit [US-061]", async () => {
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
  assert.ok(fit.r2 !== null && fit.r2 > 0.99);
  assert.equal(fit.residuals.length, 5);
  assert.ok(fit.svg.includes("<svg"));
  assert.ok(fit.svg.includes("R2="));
  for (const u of Object.values(fit.uncertainties)) {
    assert.ok(typeof u === "number" && Number.isFinite(u));
  }

  // Constant-y calibration fits have undefined R² (null), omit R2= in SVG, and sanitize non-finite covariance/uncertainties (#208, #212)
  const flatWeighted = await worker.calibrationFit({
    x: [1, 2, 3, 4],
    y: [5, 5, 5, 5],
    sigmaY: [0.1, 0.1, 0.1, 0.1],
    model: "linear",
  });
  assert.equal(flatWeighted.r2, null);
  assert.ok(!flatWeighted.svg.includes("R2="));

  const constantCases = [
    { x: [1, 2, 3, 4, 5], y: [5, 5, 5, 5, 5] },
    { x: [1, 2, 3, 4, 5, 6, 7], y: [2.2, 2.2, 2.2, 2.2, 2.2, 2.2, 2.2] },
    { x: [1, 2, 3], y: [0.1, 0.1, 0.1] },
    { x: [1, 2, 3, 4, 5, 6], y: [0.1, 0.1, 0.1, 0.1, 0.1, 0.1] },
    { x: [1, 2, 3, 4, 5], y: [9.81, 9.81, 9.81, 9.81, 9.81] },
  ];
  for (const c of constantCases) {
    const res = await worker.calibrationFit({ x: c.x, y: c.y, model: "linear" });
    assert.equal(res.r2, null, `expected r2 === null for y=${JSON.stringify(c.y)}`);
    assert.ok(!res.svg.includes("R2="), `expected SVG to omit R2= for y=${JSON.stringify(c.y)}`);
    for (const u of Object.values(res.uncertainties)) {
      assert.ok(u === null || (typeof u === "number" && Number.isFinite(u)));
    }
    for (const row of res.covarianceMatrix) {
      for (const cell of row) {
        assert.ok(cell === null || (typeof cell === "number" && Number.isFinite(cell)));
      }
    }
  }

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
  assert.deepEqual([auditBad.passed, auditBad.status], [false, "failed"]);
  assert.ok(auditBad.errorCount >= 3);
  assert.ok(auditBad.warningCount >= 1);
  assert.ok(auditBad.findings.some(f => f.severity === "error" && f.code === "INCOMPATIBLE_UNIT_ADDITION"));
  assert.ok(auditBad.findings.some(f => f.severity === "error" && f.code === "DIMENSIONED_TRANSCENDENTAL_ARG"));
  assert.ok(auditBad.findings.some(f => f.severity === "error" && f.code === "OFFSET_TEMPERATURE_ARITHMETIC"));
  assert.ok(auditBad.findings.some(f => f.severity === "warning" && f.code === "BARE_PHYSICAL_CONSTANT"));

  const auditWarnOnly = await worker.auditUnits({
    source: "g = 9.81\n",
  });
  // No name here has a unit, so there is a warning and nothing that was checked.
  assert.deepEqual([auditWarnOnly.passed, auditWarnOnly.status], [false, "nothing_to_check"]);
  assert.equal(auditWarnOnly.errorCount, 0);
  assert.equal(auditWarnOnly.warningCount, 1);
});

test("V-06.1.1 P0-1: Metrology engine mixed-unit SI normalization (m/cm, kg/g, Pa/kPa, ms/s, degC/K)", async () => {
  const worker = new ScienceWorkerClient();

  // 1. z = x + y with x = 1 ± 0.01 m, y = 100 ± 1 cm (BOTH without outputUnit and with outputUnit="m" / "cm")
  const mCmBase = await worker.propagateUncertainty({
    formula: "x + y",
    inputs: [
      { name: "x", value: 1.0, uncertainty: 0.01, unit: "m" },
      { name: "y", value: 100.0, uncertainty: 1.0, unit: "cm" },
    ],
    monteCarloSamples: 30000,
    seed: 101,
  });
  const expectedUnc = Math.sqrt(0.01 ** 2 + 0.01 ** 2);
  assert.ok(Math.abs(mCmBase.value - 2.0) < 1e-9, `Expected 2.0 m, got ${mCmBase.value}`);
  assert.equal(mCmBase.unit, "meter");
  assert.ok(
    Math.abs(mCmBase.uncertaintyGUM - expectedUnc) < 1e-6,
    `Expected GUM ${expectedUnc}, got ${mCmBase.uncertaintyGUM}`,
  );
  assert.ok(Math.abs(mCmBase.mcMean - 2.0) < 0.005, `Expected MC mean ~2.0, got ${mCmBase.mcMean}`);
  assert.ok(
    Math.abs(mCmBase.uncertaintyMC - expectedUnc) < 0.002,
    `Expected MC std ~${expectedUnc}, got ${mCmBase.uncertaintyMC}`,
  );
  assert.equal(mCmBase.gumMcConsistent, true);

  const mCmOutCm = await worker.propagateUncertainty({
    formula: "x + y",
    inputs: [
      { name: "x", value: 1.0, uncertainty: 0.01, unit: "m" },
      { name: "y", value: 100.0, uncertainty: 1.0, unit: "cm" },
    ],
    outputUnit: "cm",
    monteCarloSamples: 30000,
    seed: 101,
  });
  assert.ok(Math.abs(mCmOutCm.value - 200.0) < 1e-9);
  assert.ok(Math.abs(mCmOutCm.uncertaintyGUM - expectedUnc * 100) < 1e-4);
  assert.ok(Math.abs(mCmOutCm.mcMean - 200.0) < 0.5);
  assert.ok(Math.abs(mCmOutCm.uncertaintyMC - expectedUnc * 100) < 0.2);

  // 2. kg + g
  const kgG = await worker.propagateUncertainty({
    formula: "m1 + m2",
    inputs: [
      { name: "m1", value: 1.5, uncertainty: 0.02, unit: "kg" },
      { name: "m2", value: 500.0, uncertainty: 10.0, unit: "g" },
    ],
    outputUnit: "kg",
    monteCarloSamples: 20000,
    seed: 102,
  });
  assert.ok(Math.abs(kgG.value - 2.0) < 1e-9);
  assert.ok(Math.abs(kgG.uncertaintyGUM - Math.sqrt(0.02 ** 2 + 0.01 ** 2)) < 1e-6);
  assert.equal(kgG.gumMcConsistent, true);

  // 3. Pa + kPa
  const paKpa = await worker.propagateUncertainty({
    formula: "p1 + p2",
    inputs: [
      { name: "p1", value: 500.0, uncertainty: 5.0, unit: "Pa" },
      { name: "p2", value: 1.5, uncertainty: 0.01, unit: "kPa" },
    ],
    outputUnit: "kPa",
    monteCarloSamples: 20000,
    seed: 103,
  });
  assert.ok(Math.abs(paKpa.value - 2.0) < 1e-9);
  assert.ok(Math.abs(paKpa.uncertaintyGUM - Math.sqrt(0.005 ** 2 + 0.01 ** 2)) < 1e-6);
  assert.equal(paKpa.gumMcConsistent, true);

  // 4. ms + s
  const msS = await worker.propagateUncertainty({
    formula: "t1 + t2",
    inputs: [
      { name: "t1", value: 250.0, uncertainty: 5.0, unit: "ms" },
      { name: "t2", value: 0.75, uncertainty: 0.01, unit: "s" },
    ],
    outputUnit: "s",
    monteCarloSamples: 20000,
    seed: 104,
  });
  assert.ok(Math.abs(msS.value - 1.0) < 1e-9);
  assert.ok(Math.abs(msS.uncertaintyGUM - Math.sqrt(0.005 ** 2 + 0.01 ** 2)) < 1e-6);
  assert.equal(msS.gumMcConsistent, true);

  // 5. degC and K: T2 (300 ± 0.2 K) - T1 (20 ± 0.1 degC = 293.15 K) = 6.85 ± sqrt(0.04 + 0.01) K
  const tempDiff = await worker.propagateUncertainty({
    formula: "t2 - t1",
    inputs: [
      { name: "t1", value: 20.0, uncertainty: 0.1, unit: "degC" },
      { name: "t2", value: 300.0, uncertainty: 0.2, unit: "K" },
    ],
    outputUnit: "K",
    monteCarloSamples: 20000,
    seed: 105,
  });
  assert.ok(Math.abs(tempDiff.value - 6.85) < 1e-9);
  assert.ok(Math.abs(tempDiff.uncertaintyGUM - Math.sqrt(0.1 ** 2 + 0.2 ** 2)) < 1e-6);
  assert.equal(tempDiff.gumMcConsistent, true);
});

test("V-06.1.1 P0-2, P0-3, P1-1, P1-2, P1-3: statistical integrity, sandboxed rerun, explicit engine, inputDigests CAS & forged digest/env checks", async () => {
  const hostDir = makeTempDir("adept-v0611-host-");
  const projDir = makeTempDir("adept-v0611-proj-");
  process.env.ADEPT_TEST_RERUN_SECRET = "top-secret-never-leak-42";
  const host = new HostServer(hostDir);
  await host.listen();
  try {
    // P0-2 schema check: unknown statistical method & runs > 200 must fail Zod validation
    const badMethodParse = resultManifestV2Schema.safeParse({
      schema: 2,
      attempt: {
        attemptId: "X",
        inputRevision: "a".repeat(64),
        source: "b".repeat(64),
        environment: "c".repeat(64),
      },
      bindingId: "demo.x",
      sourceDigest: "b".repeat(64),
      environmentDigest: "c".repeat(64),
      inputDigests: { target: "a".repeat(64) },
      primaryArtifactId: "v",
      artifacts: [
        {
          artifactSchemaVersion: 2,
          digest: "a".repeat(64),
          artifactId: "v",
          kind: "quantity",
          unit: "1",
          label: "v",
          value: 1,
        },
      ],
      checks: [],
      execution: {
        engineId: "adept.script.node",
        engineVersion: process.version,
        entrypoint: "fixture.mjs",
        sourceDigest: "b".repeat(64),
        environmentDigest: "c".repeat(64),
      },
      reproducibility: {
        criterion: "statistical",
        conditions: ["seeded_stochastic"],
        statistical: { method: "not-a-real-method", equivalenceMargin: 0.1, confidenceLevel: 0.95, runs: 4 },
        seeds: {},
        knownNondeterminism: [],
        environmentDigest: "c".repeat(64),
      },
    });
    assert.equal(badMethodParse.success, false, "Unknown statistical method must be rejected by schema");

    const p = new Project(projDir);
    try {
      const envHash = p.json({ runtime: "node", version: process.version });
      const wrongEnvHash = p.json({ runtime: "node", version: "v18.0.0-mismatched" });
      const stiffnessInputHash = p.json({ stiffnessNm: 9, massKg: 1 });
      const dummyArtHash = p.put(Buffer.from('{"value":90}\n', "utf8"));

      // P1-2: Missing inputDigests entry must be rejected BEFORE commit with structured CORRUPT_STORE
      const missingDigest = "f".repeat(64);
      const srcDummyHash = p.put(Buffer.from("console.log(JSON.stringify({ value: 1 }));\n", "utf8"));
      p.commit({
        requestId: "t/p12",
        type: "BindingTargetChanged",
        data: { bindingId: "demo.p12", target: stiffnessInputHash },
      });
      p.commit({
        requestId: "p12/start",
        type: "RunRequested",
        data: {
          attempt: "MISS_INP",
          bindingId: "demo.p12",
          target: stiffnessInputHash,
          source: srcDummyHash,
          environment: envHash,
        },
      });
      assert.throws(
        () =>
          p.finishV2("p12/finish", {
            schema: 2,
            attempt: {
              attemptId: "MISS_INP",
              inputRevision: stiffnessInputHash,
              source: srcDummyHash,
              environment: envHash,
            },
            bindingId: "demo.p12",
            sourceDigest: srcDummyHash,
            environmentDigest: envHash,
            inputDigests: { target: stiffnessInputHash, missingExtra: missingDigest },
            primaryArtifactId: "val",
            artifacts: [
              {
                artifactSchemaVersion: 2,
                artifactId: "val",
                kind: "quantity",
                unit: "1",
                label: "v",
                digest: dummyArtHash,
                packaged: true,
                value: 1,
              },
            ],
            checks: [],
            execution: {
              engineId: "adept.script.node",
              engineVersion: process.version,
              entrypoint: "fixture.mjs",
              sourceDigest: srcDummyHash,
              environmentDigest: envHash,
            },
            reproducibility: {
              criterion: "numerical",
              conditions: ["deterministic_local"],
              seeds: {},
              knownNondeterminism: [],
              environmentDigest: envHash,
            },
          }),
        (err: any) => err?.failure?.code === "CORRUPT_STORE",
      );

      // P1-1 + P0-3: Input contains stiffnessNm=9, explicit engineId="adept.script.node" -> MUST run script in OS sandbox (not solveOscillator!), AND secret env var MUST NOT leak!
      const engSrc = Buffer.from(
        "import fs from 'node:fs';\nconst inp = JSON.parse(fs.readFileSync(process.env.ADEPT_INPUT_JSON, 'utf8'));\nconst leaked = Boolean(process.env.ADEPT_TEST_RERUN_SECRET);\nconsole.log(JSON.stringify({ value: leaked ? -1 : inp.stiffnessNm * 10 }));\n",
        "utf8",
      );
      const engSrcHash = p.put(engSrc);
      p.commit({
        requestId: "eng/start",
        type: "RunRequested",
        data: {
          attempt: "ENG_STIFF",
          bindingId: "demo.p12",
          target: stiffnessInputHash,
          source: engSrcHash,
          environment: envHash,
        },
      });
      p.finishV2("eng/finish", {
        schema: 2,
        attempt: {
          attemptId: "ENG_STIFF",
          inputRevision: stiffnessInputHash,
          source: engSrcHash,
          environment: envHash,
        },
        bindingId: "demo.p12",
        sourceDigest: engSrcHash,
        environmentDigest: envHash,
        inputDigests: { target: stiffnessInputHash },
        primaryArtifactId: "val",
        artifacts: [
          {
            artifactSchemaVersion: 2,
            artifactId: "val",
            kind: "quantity",
            unit: "1",
            label: "beam",
            digest: dummyArtHash,
            packaged: true,
            value: 90,
          },
        ],
        checks: [{ name: "beam", criterion: "90", observed: 90, passed: true }],
        reproducibility: {
          criterion: "numerical",
          conditions: ["deterministic_local"],
          atol: 1e-6,
          rtol: 1e-6,
          seeds: {},
          knownNondeterminism: [],
          environmentDigest: envHash,
        },
        execution: {
          engineId: "adept.script.node",
          engineVersion: process.version,
          entrypoint: "entrypoint.mjs",
          sourceDigest: engSrcHash,
          environmentDigest: envHash,
        },
      });

      // P0-2: Partial / null statistical runs (4 requested, 2 valid + 2 null) MUST FAIL CLOSED
      const partialSrc = Buffer.from(
        "const idx = Number(process.env.ADEPT_RERUN_INDEX || '0');\nif (idx === 3) { console.error('solver diverged'); process.exit(3); }\nconsole.log(JSON.stringify({ value: idx < 2 ? 10.0 : null }));\n",
        "utf8",
      );
      const partialSrcHash = p.put(partialSrc);
      p.commit({
        requestId: "part/start",
        type: "RunRequested",
        data: {
          attempt: "STAT_PARTIAL",
          bindingId: "demo.p12",
          target: stiffnessInputHash,
          source: partialSrcHash,
          environment: envHash,
        },
      });
      p.finishV2("part/finish", {
        schema: 2,
        attempt: {
          attemptId: "STAT_PARTIAL",
          inputRevision: stiffnessInputHash,
          source: partialSrcHash,
          environment: envHash,
        },
        bindingId: "demo.p12",
        sourceDigest: partialSrcHash,
        environmentDigest: envHash,
        inputDigests: { target: stiffnessInputHash },
        primaryArtifactId: "val",
        artifacts: [
          {
            artifactSchemaVersion: 2,
            artifactId: "val",
            kind: "quantity",
            unit: "1",
            label: "s",
            digest: dummyArtHash,
            packaged: true,
            value: 10.0,
          },
        ],
        checks: [],
        reproducibility: {
          criterion: "statistical",
          conditions: ["seeded_stochastic"],
          statistical: { method: "tost_mean", equivalenceMargin: 0.1, confidenceLevel: 0.95, runs: 4 },
          seeds: {},
          knownNondeterminism: [],
          environmentDigest: envHash,
        },
        execution: {
          engineId: "adept.script.node",
          engineVersion: process.version,
          entrypoint: "entrypoint.mjs",
          sourceDigest: partialSrcHash,
          environmentDigest: envHash,
        },
      });

      // P1-3a: Forged digest in stdout JSON MUST NOT fool bitwise verification
      const forgedSrc = Buffer.from(
        `console.log(JSON.stringify({ value: 90, digest: "${dummyArtHash}", extra: "different-bytes" }));\n`,
        "utf8",
      );
      const forgedSrcHash = p.put(forgedSrc);
      p.commit({
        requestId: "forg/start",
        type: "RunRequested",
        data: {
          attempt: "FORGED_DIGEST",
          bindingId: "demo.p12",
          target: stiffnessInputHash,
          source: forgedSrcHash,
          environment: envHash,
        },
      });
      p.finishV2("forg/finish", {
        schema: 2,
        attempt: {
          attemptId: "FORGED_DIGEST",
          inputRevision: stiffnessInputHash,
          source: forgedSrcHash,
          environment: envHash,
        },
        bindingId: "demo.p12",
        sourceDigest: forgedSrcHash,
        environmentDigest: envHash,
        inputDigests: { target: stiffnessInputHash },
        primaryArtifactId: "val",
        artifacts: [
          {
            artifactSchemaVersion: 2,
            artifactId: "val",
            kind: "quantity",
            unit: "1",
            label: "f",
            digest: dummyArtHash,
            packaged: true,
            value: 90,
          },
        ],
        checks: [],
        reproducibility: {
          criterion: "bitwise",
          conditions: ["deterministic_local"],
          seeds: {},
          knownNondeterminism: [],
          environmentDigest: envHash,
        },
        execution: {
          engineId: "adept.script.node",
          engineVersion: process.version,
          entrypoint: "entrypoint.mjs",
          sourceDigest: forgedSrcHash,
          environmentDigest: envHash,
        },
      });

      // P1-3b: Mismatched environmentDigest MUST fail bitwise verification with environmentMatched=false
      const exactSrc = Buffer.from("console.log(JSON.stringify({ value: 90 }));\n", "utf8");
      const exactSrcHash = p.put(exactSrc);
      const exactArtHash = p.put(Buffer.from('{"value":90}\n', "utf8"));
      p.commit({
        requestId: "envm/start",
        type: "RunRequested",
        data: {
          attempt: "ENV_MISMATCH",
          bindingId: "demo.p12",
          target: stiffnessInputHash,
          source: exactSrcHash,
          environment: wrongEnvHash,
        },
      });
      p.finishV2("envm/finish", {
        schema: 2,
        attempt: {
          attemptId: "ENV_MISMATCH",
          inputRevision: stiffnessInputHash,
          source: exactSrcHash,
          environment: wrongEnvHash,
        },
        bindingId: "demo.p12",
        sourceDigest: exactSrcHash,
        environmentDigest: wrongEnvHash,
        inputDigests: { target: stiffnessInputHash },
        primaryArtifactId: "val",
        artifacts: [
          {
            artifactSchemaVersion: 2,
            artifactId: "val",
            kind: "quantity",
            unit: "1",
            label: "e",
            digest: exactArtHash,
            packaged: true,
            value: 90,
          },
        ],
        checks: [],
        reproducibility: {
          criterion: "bitwise",
          conditions: ["deterministic_local"],
          seeds: {},
          knownNondeterminism: [],
          environmentDigest: wrongEnvHash,
        },
        execution: {
          engineId: "adept.script.node",
          engineVersion: "v18.0.0",
          entrypoint: "entrypoint.mjs",
          sourceDigest: exactSrcHash,
          environmentDigest: wrongEnvHash,
        },
      });
    } finally {
      p.close();
    }

    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    try {
      const opened = await client.request("host.projects.open", { root: projDir });

      // P1-1 + P0-3 check: returns 90 (not oscillator period, not -1 leaked secret!) & ran inside OS sandbox
      const engRec = await client.request(
        "project.rerunVerify",
        { attemptId: "ENG_STIFF" },
        { projectId: opened.projectId },
      );
      assert.equal(engRec.passed, true);
      assert.equal(engRec.observedValue, 90);
      assert.equal(engRec.environmentMatched, true);
      assert.ok(
        engRec.sandboxDriver && engRec.sandboxDriver !== "none",
        `Expected OS sandbox driver, got ${engRec.sandboxDriver}`,
      );

      // P0-2 check: 2 valid + 1 null + 1 crashed MUST FAIL with REPRODUCIBILITY_FAILED, accurate counts and the reasons
      await assert.rejects(
        () => client.request("project.rerunVerify", { attemptId: "STAT_PARTIAL" }, { projectId: opened.projectId }),
        (err: any) =>
          err?.failure?.code === "REPRODUCIBILITY_FAILED" &&
          err?.failure?.details?.runsRequested === 4 &&
          err?.failure?.details?.runsValid === 2 &&
          err?.failure?.details?.runsFailed === 2 &&
          /reason: invalid output or failed checks; Exited with code 3: solver diverged/.test(err?.failure?.message),
      );

      // P1-3a check: forged digest in stdout JSON MUST FAIL bitwise
      await assert.rejects(
        () => client.request("project.rerunVerify", { attemptId: "FORGED_DIGEST" }, { projectId: opened.projectId }),
        (err: any) => err?.failure?.code === "REPRODUCIBILITY_FAILED",
      );

      // P1-3b check: mismatched environmentDigest MUST FAIL bitwise with environmentMatched=false
      await assert.rejects(
        () => client.request("project.rerunVerify", { attemptId: "ENV_MISMATCH" }, { projectId: opened.projectId }),
        (err: any) =>
          err?.failure?.code === "REPRODUCIBILITY_FAILED" && err?.failure?.details?.environmentMatched === false,
      );
    } finally {
      client.close();
    }
  } finally {
    delete process.env.ADEPT_TEST_RERUN_SECRET;
    await host.close();
    fs.rmSync(hostDir, { recursive: true, force: true });
    fs.rmSync(projDir, { recursive: true, force: true });
  }
});

test("V-06.1.2 P0-1: Contradictory provenance digests are rejected at finishV2 and Project.restore", () => {
  const dir = makeTempDir("adept-v0612-prov-");
  try {
    const p = new Project(dir);
    try {
      const inpHash = p.json({ x: 1 });
      const src1 = p.put(Buffer.from("console.log(1)\n", "utf8"));
      const src2 = p.put(Buffer.from("console.log(2)\n", "utf8"));
      const env1 = p.json({ runtime: "node", version: process.version });
      const env2 = p.json({ runtime: "node", version: "v18.0.0-other" });
      const artHash = p.put(Buffer.from("1\n", "utf8"));

      p.commit({ requestId: "t/1", type: "BindingTargetChanged", data: { bindingId: "demo.prov", target: inpHash } });
      p.commit({
        requestId: "a1/start",
        type: "RunRequested",
        data: { attempt: "A1", bindingId: "demo.prov", target: inpHash, source: src1, environment: env2 },
      });

      // Experiment 1: reproducibility.environmentDigest points to current env1 while attempt/manifest use env2 -> MUST FAIL
      assert.throws(
        () =>
          p.finishV2("a1/finish-bad-env", {
            schema: 2,
            attempt: { attemptId: "A1", inputRevision: inpHash, source: src1, environment: env2 },
            bindingId: "demo.prov",
            sourceDigest: src1,
            environmentDigest: env2,
            inputDigests: { target: inpHash },
            primaryArtifactId: "val",
            artifacts: [
              {
                artifactSchemaVersion: 2,
                artifactId: "val",
                kind: "quantity",
                unit: "1",
                label: "v",
                digest: artHash,
                packaged: true,
                value: 1,
              },
            ],
            checks: [],
            reproducibility: {
              criterion: "numerical",
              conditions: ["deterministic_local"],
              seeds: {},
              knownNondeterminism: [],
              environmentDigest: env1, // contradictory!
            },
            execution: {
              engineId: "adept.script.node",
              engineVersion: "v18.0.0",
              entrypoint: "entrypoint.mjs",
              sourceDigest: src1,
              environmentDigest: env2,
            },
          }),
        (err: any) => err?.failure?.code === "INVALID_REQUEST",
      );

      // Experiment 2: execution.sourceDigest points to different source src2 -> MUST FAIL
      assert.throws(
        () =>
          p.finishV2("a1/finish-bad-src", {
            schema: 2,
            attempt: { attemptId: "A1", inputRevision: inpHash, source: src1, environment: env2 },
            bindingId: "demo.prov",
            sourceDigest: src1,
            environmentDigest: env2,
            inputDigests: { target: inpHash },
            primaryArtifactId: "val",
            artifacts: [
              {
                artifactSchemaVersion: 2,
                artifactId: "val",
                kind: "quantity",
                unit: "1",
                label: "v",
                digest: artHash,
                packaged: true,
                value: 1,
              },
            ],
            checks: [],
            reproducibility: {
              criterion: "numerical",
              conditions: ["deterministic_local"],
              seeds: {},
              knownNondeterminism: [],
              environmentDigest: env2,
            },
            execution: {
              engineId: "adept.script.node",
              engineVersion: "v18.0.0",
              entrypoint: "entrypoint.mjs",
              sourceDigest: src2, // contradictory!
              environmentDigest: env2,
            },
          }),
        (err: any) => err?.failure?.code === "INVALID_REQUEST",
      );

      // Confirm neither contradictory attempt was committed to the journal
      assert.equal(p.results.has("A1"), false);

      // Commit a valid V2 result, archive, tamper archive manifest with contradictory digest -> Project.restore MUST REJECT
      p.finishV2("a1/finish-ok", {
        schema: 2,
        attempt: { attemptId: "A1", inputRevision: inpHash, source: src1, environment: env2 },
        bindingId: "demo.prov",
        sourceDigest: src1,
        environmentDigest: env2,
        inputDigests: { target: inpHash },
        primaryArtifactId: "val",
        artifacts: [
          {
            artifactSchemaVersion: 2,
            artifactId: "val",
            kind: "quantity",
            unit: "1",
            label: "v",
            digest: artHash,
            packaged: true,
            value: 1,
          },
        ],
        checks: [],
        reproducibility: {
          criterion: "numerical",
          conditions: ["deterministic_local"],
          seeds: {},
          knownNondeterminism: [],
          environmentDigest: env2,
        },
        execution: {
          engineId: "adept.script.node",
          engineVersion: "v18.0.0",
          entrypoint: "entrypoint.mjs",
          sourceDigest: src1,
          environmentDigest: env2,
        },
      });
      const archivePath = path.join(dir, "valid.archive.json");
      p.archive(archivePath);

      // Tamper the archived manifest JSON to introduce contradictory execution.sourceDigest
      const arch = JSON.parse(fs.readFileSync(archivePath, "utf8"));
      const commitEv = arch.events.find((e: any) => e.type === "ResultCommitted");
      const origManifest = JSON.parse(Buffer.from(arch.objects[commitEv.data.manifest], "base64").toString("utf8"));
      origManifest.execution.sourceDigest = src2;
      const tamperedBuf = Buffer.from(JSON.stringify(origManifest), "utf8");
      const tamperedHash = digest(tamperedBuf);
      arch.objects[tamperedHash] = tamperedBuf.toString("base64");
      arch.objects[src2] = Buffer.from("console.log(2)\n", "utf8").toString("base64");
      commitEv.data.manifest = tamperedHash;
      const tamperedArchive = path.join(dir, "tampered.archive.json");
      fs.writeFileSync(tamperedArchive, JSON.stringify(arch), "utf8");

      assert.throws(() => Project.restore(tamperedArchive, path.join(dir, "restored-tampered")));
    } finally {
      p.close();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("V-06.1.2 P1-1: Metrology preserves absolute vs interval temperature semantics", async () => {
  const worker = new ScienceWorkerClient();

  // 1. 20 °C + 9 Δ°F -> °F = 77 °F (absolute)
  const absPlusDelta = await worker.propagateUncertainty({
    formula: "t + dt",
    inputs: [
      { name: "t", value: 20.0, uncertainty: 0.1, unit: "degC" },
      { name: "dt", value: 9.0, uncertainty: 0.18, unit: "delta_degF" },
    ],
    outputUnit: "degF",
    monteCarloSamples: 10000,
    seed: 201,
  });
  assert.ok(Math.abs(absPlusDelta.value - 77.0) < 1e-6);
  assert.equal(absPlusDelta.temperatureSemantics, "absolute");

  // 2. 68 °F - 10 °C -> Δ°C = 10 delta_degC (interval)
  const diffToDelta = await worker.propagateUncertainty({
    formula: "t1 - t2",
    inputs: [
      { name: "t1", value: 68.0, uncertainty: 0.18, unit: "degF" },
      { name: "t2", value: 10.0, uncertainty: 0.1, unit: "degC" },
    ],
    outputUnit: "delta_degC",
    monteCarloSamples: 10000,
    seed: 202,
  });
  assert.ok(Math.abs(diffToDelta.value - 10.0) < 1e-6);
  assert.equal(diffToDelta.temperatureSemantics, "interval");

  // 3. 68 °F - 10 °C -> °C MUST FAIL and suggest delta_degC
  await assert.rejects(
    () =>
      worker.propagateUncertainty({
        formula: "t1 - t2",
        inputs: [
          { name: "t1", value: 68.0, uncertainty: 0.18, unit: "degF" },
          { name: "t2", value: 10.0, uncertainty: 0.1, unit: "degC" },
        ],
        outputUnit: "degC",
        monteCarloSamples: 5000,
        seed: 203,
      }),
    /delta_degC/,
  );

  // 4. 20 °C + 10 °C -> °C MUST FAIL (ambiguous sum of two absolute temperatures)
  await assert.rejects(
    () =>
      worker.propagateUncertainty({
        formula: "t1 + t2",
        inputs: [
          { name: "t1", value: 20.0, uncertainty: 0.1, unit: "degC" },
          { name: "t2", value: 10.0, uncertainty: 0.1, unit: "degC" },
        ],
        outputUnit: "degC",
        monteCarloSamples: 5000,
        seed: 204,
      }),
    /Ambiguous combination of absolute temperatures/,
  );

  // 5. Affine midpoint (20 °C + 40 °C) / 2 -> °C = 30 °C (absolute)
  const midpoint = await worker.propagateUncertainty({
    formula: "(t1 + t2) / 2",
    inputs: [
      { name: "t1", value: 20.0, uncertainty: 0.2, unit: "degC" },
      { name: "t2", value: 40.0, uncertainty: 0.2, unit: "degC" },
    ],
    outputUnit: "degC",
    monteCarloSamples: 10000,
    seed: 205,
  });
  assert.ok(Math.abs(midpoint.value - 30.0) < 1e-6);
  assert.equal(midpoint.temperatureSemantics, "absolute");
});
