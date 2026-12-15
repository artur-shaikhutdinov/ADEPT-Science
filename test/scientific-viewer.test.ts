import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Project } from "../packages/storage/src/index.ts";
import { ScienceWorkerClient, runOscillatorWorkflow } from "../packages/science/src/worker.ts";
import { researchRpc } from "../apps/server/src/manuscript.ts";
import {
  digest,
  scientificPlotSchema,
  scientificTableSchema,
  typedArtifactRefSchema,
  resultManifestV2Schema,
} from "../packages/contracts/src/index.ts";

test("B: typed refs, invalid series and typed table cells", () => {
  const base = { artifactSchemaVersion: 2, artifactId: "a", label: "x", digest: "a".repeat(64) };
  const columns = [{ id: "x", label: "x", type: "number", nullable: false }];
  for (const extra of [
    { kind: "quantity", value: 0, unit: "s" },
    { kind: "figure", mediaType: "image/png" },
    { kind: "table", columns, format: "json", rowCount: 1, previewRows: [[0]] },
    {
      kind: "proof",
      sourceDigest: base.digest,
      toolchain: "Lean",
      leanVersion: "4",
      theorem: "X",
      status: "verified",
      axioms: [],
      unapprovedAxioms: [],
      usesNativeDecide: false,
      sorryCount: 0,
    },
    {
      kind: "metrics",
      modelName: "A",
      backend: "numpy",
      device: "cpu",
      seed: 1,
      scalars: { accuracy: 1 },
      hyperparameters: {},
      splitDigest: base.digest,
    },
    { kind: "dataset_ref", packaged: false, externalUri: "file:///test", bytes: 100 },
    { kind: "custom", mediaType: "text/plain", display: "text" },
  ]) {
    typedArtifactRefSchema.parse({ ...base, ...extra });
    assert.throws(() => typedArtifactRefSchema.parse({ ...base, ...extra, artifactSchemaVersion: 1 }));
  }
  assert.throws(() => scientificTableSchema.parse({ schema: "adept.table.v1", columns, rows: [["bad"]] }));
  scientificTableSchema.parse({
    schema: "adept.table.v1",
    columns,
    rows: Array.from({ length: 10000 }, (_, i) => [i]),
  });
  const axis = { label: "t", semanticId: "time", unit: "s" };
  const grid = Array.from({ length: 100000 }, (_, i) => i / 1000);
  const plot = {
    schema: "adept.plot.v1",
    title: "test",
    xAxis: axis,
    yAxis: axis,
    series: [{ id: "x", label: "x", x: grid, y: grid }],
  };
  assert.deepEqual(scientificPlotSchema.parse(plot).series[0].x, grid);
  assert.throws(() =>
    scientificPlotSchema.parse({ ...plot, series: [{ id: "x", label: "x", x: [1], y: [1, 2] }] }),
  );
});
test("B: Pint conversions, affine uncertainty, incompatible units and zero", async () => {
  const pairs = [
    [1, "m", 150, "cm", 0.5],
    [2, "kg", 500, "g", -1.5],
    [2, "s", 2500, "ms", 0.5],
    [1000, "Pa", 1, "kPa", 0],
    [20, "degC", 293.15, "K", 0],
    [20, "degC", 77, "degF", 5],
    [10, "delta_degC", 18, "delta_degF", 0],
    [0, "m", 100, "cm", 1],
    [1, "m", 1, "s", null],
    [20, "degC", 10, "delta_degC", null],
  ];
  const { items } = await new ScienceWorkerClient().call<any>("quantity.compare", {
    pairs: pairs.map(([a, u, b, v]) => [
      { value: a, unit: u },
      { value: b, unit: v, uncertaintyGUM: 9 },
    ]),
  });
  for (const [i, r] of items.entries()) {
    if (i >= 8) assert.ok(r.reason);
    else assert.ok(Math.abs(r.delta - Number(pairs[i][4])) < 1e-9);
  }
  assert.equal(items[7].ratio, null);
  assert.equal(items[5].ratio, null);
  assert.ok(Math.abs(items[5].convertedGUM - 5) < 1e-9);
});
test("B: numerical arrays, manuscript lifecycle, export and restore", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-B-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  const root = path.join(dir, "project");
  let p = new Project(root);
  try {
    const run = (attemptId: string, stiffnessNm: number) =>
      runOscillatorWorkflow(p, { attemptId, stiffnessNm });
    const approve = (attempt: string) =>
      p.commit({
        requestId: "accept-" + attempt,
        type: "Accepted",
        data: { attempt, expectedTarget: p.target, expectedAccepted: p.accepted },
      });
    const rpc = (method: string, args = {}, id = method) =>
      researchRpc(p, "manuscript." + method, args, id) as any;
    const f = { fragmentId: "duration" };
    const first = await run("A", 4);
    const m = first.manifest;
    assert.equal(m.artifacts.length, 3);
    assert.throws(() => resultManifestV2Schema.parse({ ...m, primaryArtifactId: "missing" }));
    assert.throws(() => resultManifestV2Schema.parse({ ...m, artifacts: [...m.artifacts, m.artifacts[0]] }));
    const req = { attemptId: "A", artifactId: "trajectory", part: "series" };
    const a = await p.artifact({ ...req, encoding: "utf8" });
    const plot = scientificPlotSchema.parse(JSON.parse(a.data));
    const table = scientificTableSchema.parse(first.artifactPayloads.trajectory_samples);
    assert.equal(table.rows.length, 801);
    assert.deepEqual(
      table.rows.map(r => r[1]),
      plot.series[0].y,
    );
    const prefix = await p.artifact({ ...req, length: 11 });
    const suffix = await p.artifact({ ...req, offset: 11 });
    assert.equal(digest(Buffer.concat([prefix, suffix].map(b => Buffer.from(b.data, "base64")))), a.digest);
    await assert.rejects(p.artifact({ ...req, length: 9000000 }), /8 MiB/);
    await assert.rejects(p.artifact({ ...req, artifactId: "other" }), /Unknown/);
    approve("A");
    const bind = { ...f, attemptId: "A", artifactId: "period", template: "T = {{result}}" };
    assert.deepEqual(rpc("bind", bind), rpc("bind", bind));
    const other = { fragmentId: "earlier" };
    rpc("bind", { ...bind, ...other }, "bind-earlier");
    await run("B", 9);
    assert.equal(rpc("get", f).status, "stale");
    assert.equal(rpc("export.preview").allowed, false);
    const draft = path.join(dir, "draft");
    rpc("export", { mode: "draft", dest: draft });
    assert.match(fs.readFileSync(path.join(draft, "manuscript.md"), "utf8"), /DRAFT/);
    approve("B");
    assert.equal(rpc("get", f).status, "update_available");
    const proposal = rpc("proposeUpdate", { ...f, expectedRevision: 1 });
    const graphNode = (nodeId: string) => researchRpc(p, "graph.epistemic.get", { nodeId }) as any;
    assert.equal(graphNode(proposal.nodeId).freshness, "stale");
    rpc("proposeUpdate", { ...other, expectedRevision: 1 }, "offer");
    const kept = rpc("keepPrevious", { ...other, expectedRevision: 2 });
    assert.equal(graphNode(kept.nodeId).freshness, "stale");
    assert.equal(rpc("get", other).status, "update_available");
    const historical = rpc("markHistorical", { ...other, expectedRevision: 3 });
    assert.equal(graphNode(historical.nodeId).freshness, "current");
    assert.equal(rpc("get", other).status, "historical");
    assert.match(proposal.data.diff.after, /2\.094/);
    assert.throws(() => rpc("acceptUpdate", { ...f, expectedRevision: 1 }), /Revision/);
    p.close();
    p = new Project(root);
    rpc("acceptUpdate", { ...f, expectedRevision: 2 });
    for (const artifactId of ["trajectory", "trajectory_samples"])
      rpc("bind", { fragmentId: artifactId, attemptId: "B", artifactId }, artifactId);
    assert.equal(graphNode(proposal.nodeId).freshness, "stale");
    assert.equal(rpc("export.preview").allowed, true);
    const dest = path.join(dir, "out");
    rpc("export", { dest });
    assert.throws(() => rpc("export", { dest }), /directory/);
    const prov = JSON.parse(fs.readFileSync(path.join(dest, "provenance.json"), "utf8"));
    assert.equal(prov.fragments.length, 4);
    assert.equal(prov.fragments[0].history.length, 3);
    assert.equal(prov.fragments[1].status, "historical");
    for (const [file, h] of Object.entries(prov.hashes))
      assert.equal(digest(fs.readFileSync(path.join(dest, file))), h);
    const archive = path.join(dir, "a.json");
    p.archive(archive);
    const copy = path.join(dir, "copy");
    Project.restore(archive, copy);
    const restored = new Project(copy);
    try {
      assert.ok(restored.verify().ok);
      assert.deepEqual(researchRpc(restored, "manuscript.list", {}), rpc("list"));
    } finally {
      restored.close();
    }
    const file = path.join(root, ".adept", "objects", "sha256", a.digest.slice(0, 2), a.digest);
    fs.appendFileSync(file, "!");
    await assert.rejects(p.artifact({ ...req, length: 1 }), /corrupt/);
    assert.throws(() => p.verify(), /Corrupt/);
  } finally {
    p.close();
  }
});
