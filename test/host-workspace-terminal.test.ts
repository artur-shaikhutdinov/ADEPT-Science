import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient, HostServer } from "../apps/server/src/index.ts";

test("HostServer workspace.*, terminal.*, and static dist/web serving work end-to-end", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v05-host-"));
  const hostDir = path.join(base, "host");
  const projectDir = path.join(base, "project");
  const webDir = path.join(base, "web");
  fs.mkdirSync(projectDir, { recursive: true });
  fs.mkdirSync(webDir, { recursive: true });
  fs.writeFileSync(path.join(webDir, "index.html"), "<!doctype html><h1>ADEPT_WEB_OK</h1>");

  // Initialize a small git repo to test workspace.git.status and workspace.diff.turn
  spawnSync("git", ["init", projectDir], { windowsHide: true });
  spawnSync("git", ["-C", projectDir, "config", "user.name", "ADEPT Test"], { windowsHide: true });
  spawnSync("git", ["-C", projectDir, "config", "user.email", "test@adept.science"], { windowsHide: true });
  fs.writeFileSync(path.join(projectDir, "model.py"), "k = 4\n");
  spawnSync("git", ["-C", projectDir, "add", "model.py"], { windowsHide: true });
  spawnSync("git", ["-C", projectDir, "commit", "-m", "init"], { windowsHide: true });
  fs.writeFileSync(path.join(projectDir, "model.py"), "k = 9\n");

  const server = new HostServer(hostDir, {}, { staticWebDir: webDir });
  const info = await server.listen();
  t.after(async () => {
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 60 });
  });

  // 1. Static HTTP serving from loopback
  const html = await fetch(info.httpUrl + "/").then(r => r.text());
  assert.match(html, /ADEPT_WEB_OK/);
  const escaped = await fetch(info.httpUrl + "/../secret.txt");
  assert.equal(escaped.status, 404);

  // 2. Workspace RPCs over WebSocket v1
  const { client } = await HostClient.connect({ hostDir, transport: "ws", clientKind: "web" });
  t.after(() => client.close());
  const opened = await client.request("host.projects.open", { root: projectDir });
  // Pre-existing git repos open untrusted (#53); trust this fixture so status/diff run even if OS git sandbox is unavailable.
  await client.request("host.projects.trust.set", { projectId: opened.projectId, trusted: true });

  const files = await client.request("workspace.files.list", {}, { projectId: opened.projectId });
  assert.ok(files.files.some((f: any) => f.path === "model.py"));

  const fileContent = await client.request(
    "workspace.files.read",
    { path: "model.py" },
    { projectId: opened.projectId },
  );
  assert.equal(fileContent.content, "k = 9\n");

  await assert.rejects(
    client.request("workspace.files.read", { path: "../../etc/passwd" }, { projectId: opened.projectId }),
    /escapes project root/,
  );

  // 2b. Symlink / junction escape guard (realpathSync)
  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-outside-"));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(outsideDir, "secret.txt"), "TOP_SECRET_OUTSIDE");
  const linkPath = path.join(projectDir, "escape-link");
  let linkCreated = false;
  try {
    fs.symlinkSync(outsideDir, linkPath, process.platform === "win32" ? "junction" : "dir");
    linkCreated = true;
  } catch {}
  if (linkCreated) {
    await assert.rejects(
      client.request("workspace.files.read", { path: "escape-link/secret.txt" }, { projectId: opened.projectId }),
      /escapes project root/i,
    );
  }

  const gitSt = await client.request("workspace.git.status", {}, { projectId: opened.projectId });
  assert.equal(gitSt.isGitRepo, true);
  assert.ok(gitSt.entries.some((e: any) => e.path === "model.py"));

  const diff = await client.request("workspace.diff.turn", {}, { projectId: opened.projectId });
  assert.match(diff.diff, /-k = 4/);
  assert.match(diff.diff, /\+k = 9/);
  const diffOf = async (path: string | null) =>
    (await client.request("workspace.diff.turn", { path }, { projectId: opened.projectId })).diff;
  assert.equal(await diffOf("model.py"), diff.diff);
  assert.equal(await diffOf(null), diff.diff);
  assert.equal(await diffOf(""), diff.diff);
  assert.equal(await diffOf("other.py"), "", "only the file that was asked for");
  await assert.rejects(diffOf("../model.py"), /escapes project root/);

  // What an older host has written about its terminals belongs to the user.
  const streamsDir = path.join(projectDir, ".adept", "streams");
  fs.writeFileSync(path.join(streamsDir, "term-old.log"), "old output");

  // 3. Interactive real PTY terminal.* push streaming, resize, UTF-8 Cyrillic, and replay-guard metadata
  const term = await client.request("terminal.open", { cols: 90, rows: 24 }, { projectId: opened.projectId });
  assert.equal(term.backend, "node-pty");
  assert.equal(term.cols, 90);
  assert.equal(term.rows, 24);
  assert.ok(term.ptyGeneration >= 1);

  const resized = await client.request(
    "terminal.resize",
    { terminalId: term.terminalId, cols: 120, rows: 36 },
    { projectId: opened.projectId },
  );
  assert.equal(resized.resized, true);
  assert.equal(resized.cols, 120);
  assert.equal(resized.rows, 36);

  let output = "";
  const seenSeqs = new Set<number>();
  const sub = await client.request(
    "terminal.subscribe",
    { terminalId: term.terminalId },
    { projectId: opened.projectId },
  );
  assert.equal(sub.isReplay, true);
  assert.equal(sub.ptyGeneration, term.ptyGeneration);
  client.onStream(sub.streamId, ev => {
    const seq = Number((ev.payload as any)?.seq ?? 0);
    if (seq > 0) {
      assert.equal(seenSeqs.has(seq), false, `Duplicate terminal seq ${seq} received`);
      seenSeqs.add(seq);
    }
    output += String((ev.payload as any)?.data ?? "");
  });
  await client.request(
    "terminal.input",
    { terminalId: term.terminalId, data: "echo ADEPT_TERM_OK Привет\n" },
    { projectId: opened.projectId },
  );
  for (let i = 0; i < 200 && (!output.includes("ADEPT_TERM_OK") || !output.includes("Привет")); i++) {
    await pause(50);
  }
  assert.match(output, /ADEPT_TERM_OK/);
  assert.match(output, /Привет/);
  // The output is in the scrollback for the next subscriber, and in no file.
  const again = await client.request(
    "terminal.subscribe",
    { terminalId: term.terminalId },
    { projectId: opened.projectId },
  );
  assert.match(again.buffer, /ADEPT_TERM_OK/);
  const closed = await client.request(
    "terminal.close",
    { terminalId: term.terminalId },
    { projectId: opened.projectId },
  );
  assert.equal(closed.closed, true);
  await server.openProject(projectDir).streams.close();
  assert.deepEqual(fs.readdirSync(streamsDir), ["term-old.log"]);
  assert.equal(fs.readFileSync(path.join(streamsDir, "term-old.log"), "utf8"), "old output");
});
