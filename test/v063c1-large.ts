import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { ensureHost, readHostConnectionInfo } from "../apps/server/src/index.ts";
import { desktop, hostCall } from "./desktop-fixture.ts";
import { setTimeout as pause } from "node:timers/promises";
import assert from "node:assert/strict";
import { Project } from "../packages/storage/src/index.ts";
import { moveSnapshot, rerunCalibration, dataRpc } from "../apps/server/src/data.ts";
const size = Number(process.argv[2]),
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-large-"));
fs.mkdirSync(tmp, { recursive: true });
const hostDir = path.join(tmp, "host"),
  root = path.join(hostDir, "samples", "oscillator");
process.env.ADEPT_TEST_CSV = path.join(tmp, "qa-" + size + ".csv");
const label = path.basename(process.env.ADEPT_TEST_CSV);
assert.ok([1, 5].includes(size));
console.log("Temporary benchmark", tmp);
try {
  const file = process.env.ADEPT_TEST_CSV,
    count = size * 1048576;
  let fd = fs.openSync(file, "wx");
  try {
    let seed = 6303;
    fs.writeSync(fd, "X,Y,S,Note\n");
    for (let i = 0; i < count; i += 1024) {
      let chunk = "";
      for (let j = i; j < i + 1024; j++) {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        const x = j / 1048576;
        chunk +=
          [x, 1 + 2 * x + (seed / 4294967296) * 0.001, 0.001, "sensor-" + j + "-"]
            .join(",")
            .padEnd(j === 0 ? 1012 : 1023, "X") + "\n";
      }
      fs.writeSync(fd, chunk);
    }
  } finally {
    fs.closeSync(fd);
  }
  assert.equal(fs.statSync(file).size, size * 1024 ** 3);

  let win: Awaited<ReturnType<typeof desktop>> | undefined,
    baseline = 0,
    peak = 0;
  async function start() {
    await ensureHost(hostDir);
    await hostCall(hostDir, "host.sample.open");
    const info = readHostConnectionInfo(hostDir);
    win = await desktop(path.join(tmp, "profile"), root, tmp, {
      hostDir,
      wsUrl: info.wsUrl,
      token: info.token,
    });
    await win!.state(s => s.cards >= 4, "sample");
    baseline = (await win!.run("rendererMemory")).kib;
  }
  async function stop() {
    await win?.close();
    win = undefined;
    await hostCall(hostDir, "host.shutdown");
    await pause(1500);
  }
  const wait = async (name: any, pred: any) => {
    const t = Date.now();
    let q;
    for (let i = 0; i < 540; i++) {
      q = await win!.run("read");
      if (i % 5 === 0 || pred(q)) peak = Math.max(peak, (await win!.run("rendererMemory")).kib - baseline);
      if (pred(q)) {
        console.log(name, Date.now() - t, q.rowStart, q.cards);
        return q;
      }
      if (q.sciText?.includes("Operation running")) throw Error("Overlapping action " + name);
      if (i % 30 === 15) console.log("waiting", name, q.sciText?.slice(-110));
      await pause(500);
    }
    throw Error("Timeout " + name + q.scienceShort);
  };
  const click = async (label: any) => {
    await win!.run("sci", label);
    await pause(350);
  };
  await start();
  try {
    let s = await win!.run("read");
    if (!s.datasets?.includes(label)) {
      for (const k of ["＋ Import", "Choose file", "Next", "Next", "Import"]) await click(k);
      await wait("index", (s: any) => Number(s.rowStart) > 0);
      await stop();
      await start();
    }
    await wait("list", (s: any) => s.datasets?.includes(label));
    await win!.run("chooseQA", label);
    await wait("reopen", (s: any) => Number(s.rowStart) > 0);
    await win!.run("jumpQA", 0.75);
    await wait("virtual", (s: any) => Number(s.rowStart) > size * 500000);
    await click("Statistics");
    await wait("stats", (s: any) => s.qaStats);
    await click("Plot");
    await wait("plot", (s: any) => s.charts > 0);
    if ((await win!.run("read")).cards === 4) {
      await click("Run calibration");
      await click("Preview selection");
      await wait("preview", (s: any) => s.scienceShort?.includes("Run fit"));
      await click("Run fit");
      const startCancel = Date.now();
      await click("… Cancel");
      await wait("cancelled", (s: any) => !s.busySci);
      assert.ok(Date.now() - startCancel <= 2000);
      assert.equal((await win!.run("read")).cards, 4);
      await click("Run fit");
      await wait("fit", (s: any) => s.cards === 5);
    }
  } finally {
    await stop();
  }
  console.log("renderer peak delta KiB (sampled)", peak);
  const p = new Project(root);
  try {
    const id = [...p.results.keys()].find(k => k.startsWith("CAL-"))!;
    const result = p.results.get(id)!;
    const art: any = result.artifacts.find(a => a.artifactId === "observations");
    console.log("observations", art.rowCount, art.blocks?.length);
    assert.equal(art.rowCount, size * 1048576);
    assert.ok(art.blocks.length > 1);
    assert.ok((await rerunCalibration(p, id, "verify-c1-" + Date.now())).passed);
    console.log("rerun");
    const source = { attemptId: id, artifactId: art.artifactId, digest: art.digest };
    const last = await dataRpc(p, "table.query", { source, offset: art.rowCount - 1 });
    assert.equal(last.rows[0][1], art.rowCount);
    const dest = path.join(tmp, "out-" + Date.now() + ".csv");
    const resultCSV = await dataRpc(p, "data.export", { source, dest }, undefined, true);
    assert.equal(resultCSV.rows, art.rowCount);
    console.log("CSV", resultCSV.rows);
    const snap = path.join(tmp, "transfer-" + Date.now()),
      copy = snap + "-copy";
    const initial = process.memoryUsage.rss();
    let maxRss = initial;
    const interval = setInterval(() => {
      maxRss = Math.max(maxRss, process.memoryUsage.rss());
    }, 20);
    try {
      await moveSnapshot(p.dir, snap, p);
    } finally {
      clearInterval(interval);
    }
    console.log("directory export RSS delta bytes", maxRss - initial);
    await moveSnapshot(snap, copy);
    const restored = new Project(copy);
    try {
      assert.equal(restored.verify().sequence, p.verify().sequence);
      console.log("verified");
      const digest = art.blocks[0].digest;
      fs.appendFileSync(path.join(restored.dir, "objects", "sha256", digest.slice(0, 2), digest), "!");
      assert.throws(() => restored.verify());
      console.log("corrupt block detected");
    } finally {
      restored.close();
    }
  } finally {
    p.close();
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}
