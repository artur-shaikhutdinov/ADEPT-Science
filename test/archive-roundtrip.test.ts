// @story US-083
// A01 + A03: Legacy JSON schema 2 & directory transfer compatibility + full rich scientific project
// round-trip (data, CAL1 calibration, manuscripts with 2 revisions & draft, library PDF, accepted &
// rejected attempts, epistemic graph, threads, streams, notebook, Lean check, and all 7 artifact
// kinds), cold reopen normalized comparison, and semantic re-export equivalence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dataRpc, moveSnapshot, rerunCalibration } from "../apps/server/src/data.ts";
import { importPdf } from "../apps/server/src/libraryFiles.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import { paperAssets } from "../apps/server/src/paperAssets.ts";
import { ThreadStore } from "../apps/server/src/threads.ts";
import { canonical, digest, failureOf, type ResultManifestV2 } from "../packages/contracts/src/index.ts";
import {
  detectArchiveFormat,
  exportArchive,
  inspectArchive,
  Project,
  restoreArchive,
  verifyArchive,
} from "../packages/storage/src/index.ts";
import { pdfFixture } from "./pdf-fixture.ts";

function makeTempDir(t: test.TestContext, prefix = "adept-a01-a03-"): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

test("A01: legacy JSON schema 2, directory transfer compat, magic-byte detection without ZIP->JSON fallback, and manuscript-export compat", async t => {
  const dir = makeTempDir(t, "adept-a01-");
  const root = path.join(dir, "legacy-proj");
  const p = new Project(root);
  try {
    const csvFile = path.join(dir, "data.csv");
    fs.writeFileSync(csvFile, "x,y,sigma\n0,1.0,0.01\n1,3.0,0.01\n2,5.0,0.01\n3,7.0,0.01\n");
    const call = (name: string, args: Record<string, unknown> = {}) => dataRpc(p, name, args, undefined, true);
    const token = await call("dataset.import.begin", { file: csvFile });
    const options = { format: "csv", header: true };
    const columns = ["x", "y", "sigma"].map(id => ({ id, label: id, type: "number", nullable: false }));
    const ds = await call("dataset.import.commit", { ...token, columns, options, packaged: true });

    // 1. Legacy JSON schema 2 export + format detection + inspect + verify + restore
    const jsonArchive = path.join(dir, "legacy.json");
    p.archive(jsonArchive);
    assert.equal(await detectArchiveFormat(jsonArchive), "legacy-json");
    const jsonInspect = await inspectArchive(jsonArchive);
    assert.equal(jsonInspect.format, "legacy-json");
    assert.equal(jsonInspect.verified, false);
    assert.equal(jsonInspect.legacy?.schema, 2);
    assert.equal(jsonInspect.legacy?.projectId, p.projectId);

    const jsonVerify = await verifyArchive(jsonArchive);
    assert.equal(jsonVerify.ok, true);
    assert.equal(jsonVerify.format, "legacy-json");
    assert.equal(jsonVerify.sequence, p.events.length);

    const jsonRestored = path.join(dir, "restored-json");
    await restoreArchive(jsonArchive, jsonRestored);
    const pJson = new Project(jsonRestored);
    try {
      assert.deepEqual(pJson.events, p.events);
      assert.equal(pJson.verify().sequence, p.events.length);
    } finally {
      pJson.close();
    }

    // 2. Corrupted ZIP (starts with PK\x03\x04) MUST NOT silently fall back to JSON parser
    const corruptZip = path.join(dir, "corrupt.adept");
    fs.writeFileSync(corruptZip, Buffer.from("PK\x03\x04not-a-valid-zip-archive"));
    assert.equal(await detectArchiveFormat(corruptZip), "adept-zip");
    await assert.rejects(
      () => verifyArchive(corruptZip),
      err => {
        assert.equal(failureOf(err).code, "CORRUPT_STORE");
        assert.doesNotMatch(String(err), /Unexpected token/i, "Must not fall back to JSON.parse after ZIP error");
        return true;
      },
    );

    // 3. Directory transfer compat (repeats project-directory-transfer scenario via moveSnapshot & restoreArchive)
    const dirSnap = path.join(dir, "dir-snapshot");
    await moveSnapshot(p.dir, dirSnap, p);
    assert.equal(await detectArchiveFormat(dirSnap), "directory");
    const dirRestored = path.join(dir, "dir-restored");
    await restoreArchive(dirSnap, dirRestored);
    const pDir = new Project(dirRestored);
    try {
      assert.equal(pDir.verify().sequence, p.events.length);
      assert.equal(pDir.projectId, p.projectId);
    } finally {
      pDir.close();
    }
    // Tampering directory snapshot triggers checksum rejection
    fs.appendFileSync(path.join(dirSnap, "project.json"), "!");
    await assert.rejects(() => restoreArchive(dirSnap, path.join(dir, "dir-tampered")), /checksum|CORRUPT/i);

    // 4. Calibration + manuscript-export paperAssets compat across .adept round-trip
    const source = { datasetId: ds.datasetId, revision: 1, digest: ds.digest };
    const cal = await call("science.calibration.run", { source, x: "x", y: "y", sigma: "sigma", model: "linear" });
    const calAttempt = cal.attemptId as string;
    const calManifest = p.results.get(calAttempt)!;
    const tableArt = calManifest.artifacts.find(a => a.kind === "table")!;
    const texBefore = paperAssets(
      p,
      [
        {
          attemptId: calAttempt,
          artifactDigest: tableArt.digest,
          artifactId: tableArt.artifactId,
          value: "CalData",
        } as never,
      ],
      false,
    );

    const adeptFile = path.join(dir, "cal-compat.adept");
    await exportArchive(p, adeptFile);
    const adeptRestored = path.join(dir, "cal-restored");
    await restoreArchive(adeptFile, adeptRestored);
    const pCal = new Project(adeptRestored);
    try {
      const texAfter = paperAssets(
        pCal,
        [
          {
            attemptId: calAttempt,
            artifactDigest: tableArt.digest,
            artifactId: tableArt.artifactId,
            value: "CalData",
          } as never,
        ],
        false,
      );
      assert.equal(texAfter, texBefore, "manuscript-export LaTeX assets must match identically after .adept restore");
    } finally {
      pCal.close();
    }
  } finally {
    p.close();
  }
});

test("A03: rich scientific project round-trip (CAL1, manuscripts 2 rev, library PDF, accepted+rejected, graph, threads, streams, 7 artifact kinds, cold reopen, re-export)", async t => {
  const dir = makeTempDir(t, "adept-a03-rich-");
  const root = path.join(dir, "rich-project");
  const p = new Project(root);

  try {
    const call = (name: string, args: Record<string, unknown> = {}) => dataRpc(p, name, args, undefined, true);

    // 1. Packaged dataset + CAL1 calibration
    const csvFile = path.join(dir, "sensor.csv");
    fs.writeFileSync(csvFile, "x,y,sigma\n1,3.01,0.02\n2,5.02,0.02\n3,6.99,0.02\n4,9.01,0.02\n5,11.0,0.02\n");
    const tok = await call("dataset.import.begin", { file: csvFile });
    const opts = { format: "csv", header: true };
    const columns = ["x", "y", "sigma"].map(id => ({ id, label: id, type: "number", nullable: false }));
    const ds = await call("dataset.import.commit", {
      ...tok,
      columns,
      options: opts,
      packaged: true,
      datasetId: "sensor-cal",
    });
    const sourceRef = { datasetId: ds.datasetId, revision: 1, digest: ds.digest };
    const calRun = await call("science.calibration.run", {
      source: sourceRef,
      x: "x",
      y: "y",
      sigma: "sigma",
      model: "linear",
    });
    assert.ok((await rerunCalibration(p, calRun.attemptId, "repeat")).passed);

    // 2. Two attempts (R1 accepted, R2 rejected) with all 7 typed artifact kinds in ResultManifestV2!
    const targetDigest = p.json({ massKg: 1.0, stiffnessNm: 9.0 });
    const srcDigest = p.put(Buffer.from("print('oscillator')\n"));
    const envDigest = p.json({ python: "3.14", sympy: "1.14" });
    p.commit({
      requestId: "target-1",
      type: "BindingTargetChanged",
      data: { bindingId: "oscillator.period", target: targetDigest, label: "Oscillator Period" },
    });

    const qtyPayload = p.json({ value: 2.094395, unit: "s" });
    const budgetDigest = p.json({ method: "GUM", components: [{ name: "k", u: 0.001 }] });
    const svgPayload = p.put(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>'));
    const seriesDigest = p.json({
      schema: "adept.plot.v1",
      title: "Wave",
      xAxis: { label: "t", unit: "s", semanticId: "time" },
      yAxis: { label: "x", unit: "m", semanticId: "pos" },
      series: [{ id: "s1", label: "x(t)", x: [0, 1], y: [1, 0] }],
    });
    const tableCsvDigest = p.put(Buffer.from("t,x\n0,1\n1,0\n"));
    const leanSrcDigest = p.put(Buffer.from("theorem trivial_ok : 1 + 1 = 2 := rfl\n"));
    const leanRepDigest = p.json({ status: "verified", sorryCount: 0 });
    const metricsPayload = p.json({ loss: 0.01 });
    const splitDigest = p.json({ train: [0, 1], test: [2] });
    const curvesDigest = p.json({ epochs: [1, 2], loss: [0.1, 0.01] });
    const customPayload = p.put(Buffer.from("# Derivation Notes\n$$T = 2\\pi\\sqrt{m/k}$$\n"));
    const schemaDigest = p.json({ columns: ["x", "y", "sigma"] });

    const makeRunAndResult = (attemptId: string, reqPrefix: string, qtyVal: number) => {
      p.commit({
        requestId: `${reqPrefix}-run`,
        type: "RunRequested",
        data: {
          attempt: attemptId,
          bindingId: "oscillator.period",
          target: targetDigest,
          source: srcDigest,
          environment: envDigest,
        },
      });
      const manifest: ResultManifestV2 = {
        schema: 2,
        attempt: { attemptId, inputRevision: targetDigest, source: srcDigest, environment: envDigest },
        bindingId: "oscillator.period",
        domain: "physics",
        sourceDigest: srcDigest,
        environmentDigest: envDigest,
        inputDigests: { target: targetDigest, dataset: ds.digest },
        primaryArtifactId: "period",
        artifacts: [
          {
            artifactSchemaVersion: 2,
            artifactId: "period",
            kind: "quantity",
            label: "Period T",
            role: "primary",
            bindingId: "oscillator.period",
            digest: qtyPayload,
            mediaType: "application/json",
            packaged: true,
            value: qtyVal,
            unit: "s",
            uncertaintyBudgetDigest: budgetDigest,
            uncertaintyGUM: 0.002,
          },
          {
            artifactSchemaVersion: 2,
            artifactId: "fig-wave",
            kind: "figure",
            label: "Waveform",
            role: "supporting",
            digest: svgPayload,
            mediaType: "image/svg+xml",
            packaged: true,
            origin: "numeric",
            seriesDigest,
            generatorSourceDigest: srcDigest,
            xAxis: { label: "t", unit: "s", semanticId: "time" },
            yAxis: { label: "x", unit: "m", semanticId: "pos" },
          },
          {
            artifactSchemaVersion: 2,
            artifactId: "tbl-samples",
            kind: "table",
            label: "Samples",
            role: "supporting",
            digest: tableCsvDigest,
            mediaType: "text/csv",
            packaged: true,
            format: "csv",
            columns: [
              { id: "t", label: "t", type: "number", nullable: false },
              { id: "x", label: "x", type: "number", nullable: false },
            ],
            rowCount: 2,
            previewRows: [
              [0, 1],
              [1, 0],
            ],
          },
          {
            artifactSchemaVersion: 2,
            artifactId: "proof-id",
            kind: "proof",
            label: "Algebraic identity",
            role: "supporting",
            digest: leanRepDigest,
            mediaType: "application/json",
            packaged: true,
            theorem: "trivial_ok",
            toolchain: "leanprover/lean4:v4.37.1",
            leanVersion: "4.37.1",
            sourceDigest: leanSrcDigest,
            reportDigest: leanRepDigest,
            status: "verified",
            sorryCount: 0,
            axioms: [],
            unapprovedAxioms: [],
            usesNativeDecide: false,
          },
          {
            artifactSchemaVersion: 2,
            artifactId: "fit-metrics",
            kind: "metrics",
            label: "Fit Metrics",
            role: "supporting",
            digest: metricsPayload,
            mediaType: "application/json",
            packaged: true,
            modelName: "harmonic-v1",
            backend: "scipy",
            device: "cpu",
            seed: 42,
            scalars: { rmse: 0.01 },
            hyperparameters: { tol: 1e-6 },
            splitDigest,
            curvesDigest,
          },
          {
            artifactSchemaVersion: 2,
            artifactId: "ds-sensor",
            kind: "dataset_ref",
            label: "Sensor Dataset",
            role: "input",
            digest: ds.digest,
            bytes: fs.statSync(csvFile).size,
            packaged: true,
            dataset: { datasetId: ds.datasetId, revision: 1, schemaDigest },
          },
          {
            artifactSchemaVersion: 2,
            artifactId: "notes-md",
            kind: "custom",
            label: "Derivation Notes",
            role: "supporting",
            digest: customPayload,
            mediaType: "text/markdown",
            packaged: true,
            display: "markdown",
          },
        ],
        checks: [
          {
            checkId: `chk-${attemptId}`,
            artifactId: "period",
            name: "dimensional-consistency",
            engine: "pint",
            criterion: "s == s",
            observed: 0,
            expected: 0,
            passed: true,
          },
        ],
        execution: {
          engineId: "adept.script.python",
          engineVersion: "3.14",
          entrypoint: "oscillator.py",
          sourceDigest: srcDigest,
          environmentDigest: envDigest,
        },
        reproducibility: {
          criterion: "numerical",
          conditions: ["deterministic_local"],
          atol: 1e-6,
          rtol: 1e-6,
          seeds: { sim: 42 },
          knownNondeterminism: [],
          environmentDigest: envDigest,
        },
      };
      p.finishV2(`${reqPrefix}-res`, manifest);
    };

    makeRunAndResult("R1", "r1", 2.094395);
    makeRunAndResult("R2", "r2", 2.5);

    // Accept R1, Reject R2
    p.commit({
      requestId: "dec-r1",
      type: "Accepted",
      data: { bindingId: "oscillator.period", attempt: "R1", expectedAccepted: null, expectedTarget: targetDigest },
    });
    p.commit({
      requestId: "dec-r2",
      type: "Rejected",
      data: {
        bindingId: "oscillator.period",
        attempt: "R2",
        expectedAccepted: "R1",
        expectedTarget: targetDigest,
        reason: "Out of tolerance vs analytical period",
      },
    });

    // 3. Epistemic graph node
    p.recordEpistemicNode("ep-1", {
      nodeId: "hyp:stiffness",
      kind: "hypothesis",
      label: "Linear stiffness holds for small amplitude",
      status: "supported",
      data: { statement: "Small-amplitude harmonic model reproduces measured period within 0.2%." },
      edges: [],
    });

    // 4. Notebook event (Lean proof is already in R1's proof artifact)
    const nbBytes = Buffer.from(
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [{ id: "c1", cell_type: "code", metadata: {}, source: "2 + 2", execution_count: 1, outputs: [] }],
      }),
    );
    const nbDigest = p.put(nbBytes);
    p.commit({
      requestId: "nb-1",
      type: "NotebookSaved",
      data: {
        notebookId: randomUUID(),
        name: "oscillator.ipynb",
        digest: nbDigest,
        size: nbBytes.length,
        cells: 1,
        previous: null,
        revision: 1,
      },
    });

    // 5. Manuscripts (2 revisions + provenance binding) + citation + library PDF attachment via real paperRpc
    paperRpc(
      p,
      "manuscript.document.create",
      {
        manuscriptId: "paper-1",
        expectedRevision: 0,
        document: { title: "Oscillator Paper", text: "Draft v1" },
      },
      "ms-1",
    );
    const ms1 = paperRpc(p, "manuscript.document.get", { manuscriptId: "paper-1" }) as {
      revision: number;
      baseDigest: string;
    };
    paperRpc(
      p,
      "manuscript.bind",
      {
        manuscriptId: "paper-1",
        expectedRevision: ms1.revision,
        baseDigest: ms1.baseDigest,
        binding: { key: "period", attemptId: "R1", artifactId: "period" },
      },
      "ms-2",
    );
    paperRpc(
      p,
      "citation.create",
      {
        citationId: "kuhn1962",
        expectedRevision: 0,
        source: { title: "Structure of Scientific Revolutions", citeKey: "kuhn1962", year: "1962" },
      },
      "cit-1",
    );
    const pdfFile = path.join(dir, "kuhn1962.pdf");
    fs.writeFileSync(pdfFile, pdfFixture());
    await importPdf(p, fs.createReadStream(pdfFile), { citationId: "kuhn1962", expectedRevision: 1 }, "att-1");

    // 6. Threads (.adept/threads.json) & Streams (.adept/streams/...)
    const threads = new ThreadStore(p.projectId, p.dir);
    const th = threads.create({ title: "Oscillator Analysis", triage: "pinned" });
    threads.update(th.threadId, {
      items: [
        { id: "m1", kind: "user", title: "Researcher", body: "Check period R1 vs R2" },
        { id: "m2", kind: "assistant", title: "Agent", body: "R1 matches 2pi/3; R2 rejected." },
      ],
    });
    const streamDir = path.join(p.dir, "streams", "session-1");
    fs.mkdirSync(streamDir, { recursive: true });
    fs.writeFileSync(path.join(streamDir, "turn-1.ndjson"), '{"event":"delta","text":"T = 2.094 s"}\n');

    // 7. Workspace files
    fs.writeFileSync(path.join(root, "oscillator.py"), "import math\nT = 2 * math.pi / 3\n");
    fs.mkdirSync(path.join(root, "proofs"), { recursive: true });
    fs.writeFileSync(path.join(root, "proofs", "oscillator.lean"), "theorem trivial_ok : 1 + 1 = 2 := rfl\n");

    // Capture normalized baseline state BEFORE export
    const baselineVerify = p.verify();
    const baselineHashes = [...p.reachableHashes()].sort();
    const baselineEvents = structuredClone(p.events);
    const baselineSummary = p.summary();
    const baselineGraph = p.graphSnapshot();
    const baselineR1Evidence = p.evidence("R1");
    const baselineThreads = threads.list(true);
    const baselineStreamContent = fs.readFileSync(path.join(streamDir, "turn-1.ndjson"), "utf8");
    const shaFile = (fp: string) => createHash("sha256").update(fs.readFileSync(fp)).digest("hex");
    const baselinePySha = shaFile(path.join(root, "oscillator.py"));
    const baselineLeanSha = shaFile(path.join(root, "proofs", "oscillator.lean"));

    // Export -> Inspect -> Verify -> Restore
    const archive1 = path.join(dir, "rich-v1.adept");
    const exportReport = await exportArchive(p, archive1);
    assert.equal(exportReport.projectId, p.projectId);
    assert.equal(exportReport.sequence, p.events.length);

    const inspected = await inspectArchive(archive1);
    assert.equal(inspected.verified, false);
    assert.equal(inspected.manifest?.sequence, p.events.length);

    const verified = await verifyArchive(archive1);
    assert.equal(verified.ok, true);
    assert.equal(verified.sequence, p.events.length);
    assert.equal(verified.objectsVerified, baselineHashes.length);

    const restoredDir = path.join(dir, "rich-restored");
    const restoreReport = await restoreArchive(archive1, restoredDir);
    assert.equal(restoreReport.projectId, p.projectId);
    assert.equal(restoreReport.sequence, p.events.length);
    assert.equal(restoreReport.trusted, false);
    assert.equal(restoreReport.leanReverifyRequired, true, "Restored Lean proofs must require local re-verification");

    // Delete derived caches before cold reopen to prove 100% clean replay from journal + CAS
    for (const cache of ["index.sqlite", "index.sqlite-wal", "index.sqlite-shm", "snapshot-head.json"]) {
      fs.rmSync(path.join(restoredDir, ".adept", cache), { force: true });
    }

    const cold = new Project(restoredDir);
    try {
      const coldVerify = cold.verify();
      assert.equal(cold.projectId, p.projectId);
      assert.equal(coldVerify.sequence, baselineVerify.sequence);
      assert.equal(coldVerify.objectsVerified, baselineVerify.objectsVerified);
      assert.deepEqual([...cold.reachableHashes()].sort(), baselineHashes);

      // Verify every single CAS object byte-for-byte via SHA-256
      for (const h of baselineHashes) {
        assert.equal(digest(cold.bytes(h)), h, `CAS digest mismatch for ${h}`);
      }

      // Verify exact journal events, summary, graph, evidence, 7 artifact kinds
      assert.deepEqual(cold.events, baselineEvents);
      assert.deepEqual(cold.summary(), baselineSummary);
      assert.deepEqual(canonical(cold.graphSnapshot()), canonical(baselineGraph));
      assert.deepEqual(cold.evidence("R1"), baselineR1Evidence);
      const r1Kinds = cold.results
        .get("R1")!
        .artifacts.map(a => a.kind)
        .sort();
      assert.deepEqual(r1Kinds, ["custom", "dataset_ref", "figure", "metrics", "proof", "quantity", "table"]);
      assert.equal(cold.decisions.get("R1"), "Accepted");
      assert.equal(cold.decisions.get("R2"), "Rejected");

      // Verify threads, streams, and workspace files
      const restoredThreads = new ThreadStore(cold.projectId, cold.dir);
      assert.deepEqual(restoredThreads.list(true), baselineThreads);
      assert.equal(
        fs.readFileSync(path.join(cold.dir, "streams", "session-1", "turn-1.ndjson"), "utf8"),
        baselineStreamContent,
      );
      assert.equal(shaFile(path.join(restoredDir, "oscillator.py")), baselinePySha);
      assert.equal(shaFile(path.join(restoredDir, "proofs", "oscillator.lean")), baselineLeanSha);

      // Re-export from cold-restored project and verify semantic equivalence
      const archive2 = path.join(dir, "rich-reexported.adept");
      await exportArchive(cold, archive2);
      const v2 = await verifyArchive(archive2);
      assert.equal(v2.ok, true);
      assert.equal(v2.projectId, verified.projectId);
      assert.equal(v2.sequence, verified.sequence);
      assert.equal(v2.objectsVerified, verified.objectsVerified);
    } finally {
      cold.close();
    }
  } finally {
    p.close();
  }
});
