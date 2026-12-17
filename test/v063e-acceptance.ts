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
  const lab = await hostCall(host, "host.sample.open", { kind: "manuscript" });
  assert.notEqual(lab.projectId, id);
  const doc = await hostCall(
    host,
    "manuscript.document.get",
    { manuscriptId: "oscillation" },
    lab.projectId,
  );
  assert.equal(doc.bindings.length, 3);
  assert.ok(doc.issues.some((x) => x.code === "UNREAD_SOURCE"));
  assert.equal(
    (await hostCall(host, "host.sample.open", { kind: "manuscript" }))
      .projectId,
    lab.projectId,
  );
  const rpc = (m, p = {}) => hostCall(host, m, p, id);
  const info = readHostConnectionInfo(host)!;
  const win = await desktop(path.join(dir, "profile"), sample.root, dir, {
    hostDir: host,
    wsUrl: info.wsUrl,
    token: info.token,
  });
  try {
    await win.state((s) => s.cards >= 16, "gallery");
    await win.run("click", "tab-manuscript");
    await win.state((s) => s.paperReady, "papers");
    await win.run("click", "paper-create");
    await win.state((s) => s.paperEditor, "editor");
    await win.run("click", "paper-save");
    await win.state((s) => s.paperEditor?.includes("rev 2"), "save");
    const list = await rpc("manuscript.document.list");
    assert.equal(list.length, 1);
    assert.equal(list[0].revision, 2);
    console.log("PASS editor open, save and host readback");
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
