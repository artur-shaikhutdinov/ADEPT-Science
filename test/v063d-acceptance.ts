import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { desktop, hostCall } from "./desktop-fixture.ts";
import {
  ensureHost,
  readHostConnectionInfo,
} from "../apps/server/src/index.ts";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-stand-"));
const host = path.join(dir, "host");
await ensureHost(host);
try {
  const sample = await hostCall(host, "host.sample.open", { kind: "gallery" });
  const id = sample.projectId;
  const rpc = (m, p = {}) => hostCall(host, m, p, id);
  const { items } = await rpc("graph.artifacts.list");
  assert.equal(new Set(items.map((a) => a.kind)).size, 7);
  const at = (name) => items.find((a) => a.attemptId === name);
  for (const [a, b, query] of [
    ["GUM1", "GUM2", null],
    ["TABLE1", "TABLE2", { keys: [["id", "id"]] }],
    ["TIME1", "TIME2", { time: ["time", "time"], seconds: 0.2 }],
  ]) {
    const r = await rpc("graph.compare.v2", { refs: [at(a), at(b)], query });
    if (a === "GUM1") assert.equal(r.quantity.delta, 0);
    if (a === "TABLE1") assert.equal(r.table.counts.changedRows, 1);
    if (a === "TIME1") assert.equal(r.table.counts.conflictA, 1);
    console.log("PASS", a, b);
  }
  await assert.rejects(rpc("graph.compare.v2", {
    refs: [at("GUM1"), { ...at("GUM1"), label: "different display label" }],
  }), /distinct resources/);
  const other = await hostCall(host, "host.sample.open", {
    kind: "oscillator",
  });
  const remote = (
    await hostCall(
      host,
      "graph.artifacts.list",
      { attemptId: "R2" },
      other.projectId,
    )
  ).items.find((x) => x.kind === "quantity");
  const pair = [
    remote,
    items.find((a) => a.attemptId === "FIG1" && a.kind === "quantity"),
  ];
  const cross = await rpc("graph.compare.v2", { refs: pair });
  assert(Math.abs(cross.quantity.delta - (2 - (2 * Math.PI) / 3)) < 1e-8);
  await assert.rejects(
    rpc("graph.compare.v2", {
      refs: [remote, { ...pair[1], digest: "0".repeat(64) }],
    }),
  );
  assert.equal(
    (await hostCall(host, "host.sample.open", { kind: "gallery" })).projectId,
    id,
  );
  console.log("PASS cross-project and digest");
  const info = readHostConnectionInfo(host)!;
  const win = await desktop(path.join(dir, "profile"), sample.root, dir, {
    hostDir: host,
    wsUrl: info.wsUrl,
    token: info.token,
  });
  try {
    await win.state((s) => s.cards >= 16, "gallery");
    const narrow = await win.run("setZoom", 2);
    if (!narrow.cards) await win.run("click", "toggle-right-rail");
    await win.state(s => s.cards >= 16, "narrow inspector");
    for (const [name, expected] of [
      ["GUM1", "GUM"],
      ["LEAN1", "identity"],
      ["ML1", "MLP"],
      ["CUSTOM3", "seed"],
      ["DATA1", "SHA-256"],
      ["TABLE1", "TABLE1"],
      ["FIG1", "FIG1"],
    ]) {
      await win.run("click", "evidence-btn-" + name);
      await win.state((s) => s.compact?.includes(name), name);
      await win.run("click", "center-open");
      await win.state((s) => s.desk?.includes(expected), name + " center");
      await win.run("click", "desk-chat");
      await win.state(s => !s.desk && s.cards >= 16, name + " restore inspector");
      console.log("PASS", name);
    }
    await win.run("click", "evidence-btn-GUM1");
    await win.state((s) => s.compact?.includes("GUM1"), "GUM1 selected");
    await win.run("click", "center-compare");
    await win.state((s) => s.desk?.includes("Δ = B"), "comparison");
    await win.state((s) => s.availableB?.includes("GUM2"), "second catalog");
    await win.run("selectArtifact", { id: "pick-B", label: "GUM2" });
    const observed = await win.state(
      (s) => s.deskError || s.desk?.includes("B in units of A"),
      "comparison result",
    );
    assert.ok(!observed.deskError, observed.deskError);
    console.log("PASS comparison UI");
    await win.run("click", "desk-chat");
  } finally {
    await win.close();
  }
} finally {
  await hostCall(host, "host.shutdown");
  fs.rmSync(dir, {
    force: true,
    recursive: true,
    maxRetries: 15,
    retryDelay: 200,
  });
}
