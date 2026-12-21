import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { desktop, hostCall, removeTestDir } from "./desktop-fixture.ts";
import { ensureHost, readHostConnectionInfo } from "../apps/server/src/index.ts";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-stand-"));
const host = path.join(dir, "host");
await ensureHost(host);
let failed = true;
try {
  const sample = await hostCall(host, "host.sample.open", { kind: "gallery" });
  const id = sample.projectId;
  const rpc = (m, p = {}) => hostCall(host, m, p, id);
  const { items } = await rpc("graph.artifacts.list");
  assert.equal(new Set(items.map(a => a.kind)).size, 7);
  const at = name => items.find(a => a.attemptId === name);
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
  await assert.rejects(
    rpc("graph.compare.v2", {
      refs: [at("GUM1"), { ...at("GUM1"), label: "different display label" }],
    }),
    /distinct resources/,
  );
  const mixed = { seriesId: "x", x: "time", y: "x", confirmAxes: true };
  const figure = items.find(a => a.attemptId === "FIG1" && a.kind === "figure");
  for (const refs of [
    [figure, at("TABLE1")],
    [at("TABLE1"), figure],
  ]) {
    const result = await rpc("graph.compare.v2", { refs, query: mixed });
    assert.equal(result.table.counts.matched, 2);
    assert.equal(result.table.counts.removed, 1);
    assert.equal(result.table.counts.added, 1);
    assert.equal(result.table.rows[0].delta, refs[0] === figure ? 2 : -2);
    await rpc("comparison.release", { token: result.table.token });
  }
  await assert.rejects(
    rpc("graph.compare.v2", {
      refs: [figure, at("TABLE1")],
      query: { ...mixed, confirmAxes: false },
    }),
  );
  console.log("PASS bidirectional exact figure/table comparison");
  const other = await hostCall(host, "host.sample.open", {
    kind: "oscillator",
  });
  const remote = (await hostCall(host, "graph.artifacts.list", { attemptId: "R2" }, other.projectId)).items.find(
    x => x.kind === "quantity",
  );
  const pair = [remote, items.find(a => a.attemptId === "FIG1" && a.kind === "quantity")];
  const cross = await rpc("graph.compare.v2", { refs: pair });
  assert(Math.abs(cross.quantity.delta - (2 - (2 * Math.PI) / 3)) < 1e-8);
  await assert.rejects(
    rpc("graph.compare.v2", {
      refs: [remote, { ...pair[1], digest: "0".repeat(64) }],
    }),
  );
  assert.equal((await hostCall(host, "host.sample.open", { kind: "gallery" })).projectId, id);
  console.log("PASS cross-project and digest");
  const info = readHostConnectionInfo(host)!;
  const win = await desktop(path.join(dir, "profile"), sample.root, dir, {
    hostDir: host,
    wsUrl: info.wsUrl,
    token: info.token,
  });
  try {
    await win.state(s => s.cards >= 16, "gallery");
    for (const lang of ["ru", "en"]) {
      await win.run("click", "lang-" + lang);
      const { tutorials, wave } = await win.state(
        s => s.tutorials?.[1]?.title === (lang === "ru" ? "Исследовательский стенд" : "Scientific Workbench"),
        "distinct tutorials " + lang,
      );
      assert(wave);
      assert.deepEqual(
        tutorials.map(t => t.action),
        ["btn-open-sample-project", "open-gallery", "open-manuscript"],
      );
      assert(tutorials.every(t => t.overflow <= 1 && t.textWidth >= t.width - 40));
    }
    await win.run("click", "open-center-LEAN1");
    await win.state(s => s.desk?.includes("identity"), "direct proof");
    await win.run("click", "desk-back");
    await win.state(s => !s.desk && s.cards >= 16, "back to inspector");
    await win.run("click", "desk-forward");
    await win.state(s => s.desk?.includes("identity"), "forward to proof");
    await win.run("click", "desk-chat");
    await win.state(s => !s.desk && s.cards >= 16, "back to chat");
    const single = await win.run("read");
    assert(single.strip.headers != null && single.strip.headers <= 1, JSON.stringify(single.strip));
    assert(single.strip.cross <= 0.5 && !single.strip.arrows, JSON.stringify(single.strip));
    console.log("PASS RU/EN tutorial layout and shared history");
    await win.run("setZoom", 2);
    // Crossing the breakpoint closes the overlay in a React effect after resize.
    if (single.viewportWidth >= 1000) {
      await win.state(s => s.viewportWidth < 1000 && !s.cards, "narrow overlay closed");
      await win.run("click", "toggle-right-rail");
    }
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
      await win.state(s => s.compact?.includes(name), name);
      await win.run("click", "center-open");
      await win.state(s => s.desk?.includes(expected), name + " center");
      await win.run("click", "desk-chat");
      await win.state(s => !s.desk && s.cards >= 16, name + " restore inspector");
      console.log("PASS", name);
    }
    const crowded = await win.state(s => s.strip?.arrows, "overflow controls");
    assert.equal(crowded.strip.scrollbar, "none");
    for (const [direction, edge] of [
      ["left", "start"],
      ["right", "end"],
      ["left", "start"],
    ]) {
      let view = await win.run("read");
      for (let page = 0; page < 10 && !view.strip[edge]; page++) {
        await win.run("click", "scroll-tabs-" + direction);
        await new Promise(resolve => setTimeout(resolve, 500));
        view = await win.run("read");
      }
      assert(view.strip[edge] && view.chatActive, JSON.stringify(view.strip));
      assert.deepEqual(view.strip.history, crowded.strip.history);
      assert.equal(view.strip.offset > 1, edge === "end");
    }
    console.log("PASS fixed history and tab scrolling");
    await win.run("click", "evidence-btn-GUM1");
    await win.state(s => s.compact?.includes("GUM1"), "GUM1 selected");
    await win.run("click", "center-compare");
    await win.state(s => s.desk?.includes("Δ = B"), "comparison");
    await win.state(s => s.availableB?.includes("GUM2"), "second catalog");
    await win.run("selectArtifact", { id: "pick-B", label: "GUM2" });
    const observed = await win.state(s => s.deskError || s.desk?.includes("B in units of A"), "comparison result");
    assert.ok(!observed.deskError, observed.deskError);
    console.log("PASS comparison UI");
    await win.run("selectArtifact", { id: "pick-A", label: "FIG1" });
    await win.run("selectArtifact", { id: "pick-B", label: "TABLE1" });
    await win.state(s => s.seriesColumns, "series columns");
    await win.run("seriesColumns", ["x", "time", "x"]);
    await win.run("click", "compare-series");
    await win.state(s => s.matchedRows === "2", "series result");
    console.log("PASS mixed GUI");
    const tabs = await win.run("read");
    assert.equal(tabs.tabCount, tabs.closeCount);
    await win.run("click", "close-artifact");
    await win.state(s => s.tabCount === tabs.tabCount - 1 && s.matchedRows === "2", "background close");
    await win.run("click", "close-comparison");
    await win.state(s => s.tabCount === tabs.tabCount - 2 && !!s.desk && !s.chatActive, "active close");
    await win.run("click", "desk-chat");
    for (let n = tabs.tabCount - 3; n >= 0; n--) {
      await win.run("click", "close-artifact");
      await win.state(s => s.closeCount === n && s.chatActive, "close without leaving chat");
    }
    await win.state(s => !s.strip?.arrows, "overflow controls removed");
    console.log("PASS active and background tabs, permanent chat");
    // UX-01 (#80): opening a tutorial shows its own stage and blocks only the other tutorial Open buttons.
    await win.run("setZoom", 1);
    await win.state(s => s.tutorials?.length === 3 && s.tutorials.every(t => t.disabled === false), "tutorials ready");
    await win.run("click", "open-manuscript");
    const opening = await win.state(
      s => s.tutorials?.[2]?.busy && s.tutorials[2].stage === "Preparing the project",
      "manuscript opening",
    );
    assert.deepEqual(
      opening.tutorials.map(t => [t.busy, t.disabled]),
      [
        [false, true],
        [false, true],
        [true, true],
      ],
    );
    assert(opening.tutorials.slice(0, 2).every(t => t.stage === null));
    assert.equal(opening.sampleAnnounce, "Preparing the project");
    assert(opening.projectTools.length >= 2 && opening.projectTools.every(b => !b.disabled), JSON.stringify(opening));
    const opened = await win.state(s => !s.tutorials?.some(t => t.busy) && !s.sampleAnnounce, "manuscript opened");
    assert.equal(opened.alert, null);
    assert(
      opened.tutorials.every(t => t.disabled === false && t.stage === null),
      JSON.stringify(opened.tutorials),
    );
    console.log("PASS tutorial progress on its own card");
  } finally {
    await win.close();
  }
  failed = false;
} finally {
  await hostCall(host, "host.shutdown");
  removeTestDir(dir, failed);
}
