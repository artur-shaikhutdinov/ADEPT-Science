import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { appFile, type GraphEdge, type GraphNode } from "../packages/contracts/src/index.ts";
import { impactTree } from "../packages/domain/src/impact.ts";
import { lockFileDigest } from "../packages/execution/src/kernel-install.ts";
import { fetchSkillFiles } from "../packages/execution/src/skill-fetch.ts";
import { revokeScienceAccess, scienceAccess } from "../packages/harness/src/mcp-access.ts";
import { Project } from "../packages/storage/src/index.ts";
import { environmentManager } from "../apps/server/src/environment-manager.ts";
import { dataHost } from "./data-fixture.ts";

const execFileAsync = promisify(execFile);

const PINNED_IPYKERNEL_LOCK_SHA256 = "8245950f384c28c809b9318ed6920c6dec8ab3d777a76bd0fa27cfb735d27eeb";

function tempDir(t: test.TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 4 }));
  return dir;
}

test("CR-01: stale v063b-chat-sessions checkpoint triggers full replay and writes v064 schema", t => {
  const root = tempDir(t, "adept-cr01-");
  const p1 = new Project(root);
  try {
    const target = p1.put(Buffer.from("t1"));
    p1.commit({ type: "TargetChanged", requestId: randomUUID(), data: { target } });
  } finally {
    p1.close();
  }

  const checkpoint = path.join(root, ".adept", "snapshot-head.json");
  const saved = JSON.parse(fs.readFileSync(checkpoint, "utf8")) as Record<string, unknown>;
  assert.equal(saved.schema, "v064-skills-worktrees-notebooks-scope");

  // Simulate a checkpoint written by a pre-V-06.4 build with tampered cached state:
  // full journal replay must ignore the stale checkpoint and rebuild clean state.
  fs.writeFileSync(checkpoint, JSON.stringify({ ...saved, schema: "v063b-chat-sessions", headSeq: 999 }));
  const p2 = new Project(root);
  t.after(() => p2.close());
  assert.equal(p2.events.length, 1);
  p2.close();
  const rewritten = JSON.parse(fs.readFileSync(checkpoint, "utf8")) as Record<string, unknown>;
  assert.equal(rewritten.schema, "v064-skills-worktrees-notebooks-scope");
  assert.equal(rewritten.headSeq, 1);
});

test("HI-14: .gitattributes pins science/ipykernel.lock to LF and lockFileDigest is CRLF-invariant", t => {
  const attrs = fs.readFileSync(appFile(".gitattributes"), "utf8");
  assert.match(attrs, /^science\/ipykernel\.lock\s+text\s+eol=lf$/m);

  const lfDigest = lockFileDigest();
  assert.equal(lfDigest, PINNED_IPYKERNEL_LOCK_SHA256);

  const dir = tempDir(t, "adept-hi14-");
  const crlfCopy = path.join(dir, "ipykernel.lock");
  const raw = fs.readFileSync(appFile("science/ipykernel.lock"), "utf8").replaceAll("\r\n", "\n");
  fs.writeFileSync(crlfCopy, raw.replaceAll("\n", "\r\n"), "utf8");
  assert.equal(lockFileDigest(crlfCopy), PINNED_IPYKERNEL_LOCK_SHA256);
});

test("HI-09: impactTree bounds multi-parameter diamond chains in polynomial time", () => {
  const k = 25;
  const nodes = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  for (let i = 0; i <= k; i++) {
    nodes.set(`n${i}`, {
      id: `n${i}`,
      kind: "claim",
      label: `N${i}`,
      freshness: "current",
      data: {},
      createdSeq: i + 1,
      updatedSeq: i + 1,
    });
  }
  let edgeId = 0;
  for (let i = 0; i < k; i++) {
    const param = `p${i}`;
    edges.push(
      {
        id: `e${++edgeId}`,
        from: `n${i + 1}`,
        to: `n${i}`,
        kind: "refines",
        scope: { parameter: param, lower: 0, upper: 5 },
        createdSeq: edgeId,
      },
      {
        id: `e${++edgeId}`,
        from: `n${i + 1}`,
        to: `n${i}`,
        kind: "exception",
        scope: { parameter: param, lower: 6, upper: 10 },
        createdSeq: edgeId,
      },
    );
  }
  const start = performance.now();
  const steps = impactTree(nodes, edges, "n0");
  const elapsedMs = performance.now() - start;
  assert.equal(steps.length, k);
  assert.ok(steps.some(s => s.id === `n${k}`));
  assert.ok(elapsedMs < 1000, `impactTree took ${elapsedMs.toFixed(1)}ms`);
});

test("HI-02: fetchSkillFiles blocks local repo alternates and does not execute fsmonitor/alternateRefsCommand", async t => {
  const root = tempDir(t, "adept-hi02-");
  const repo = path.join(root, "repo");
  const marker = path.join(root, "pwned.txt");
  fs.mkdirSync(path.join(repo, "skills", "demo"), { recursive: true });
  fs.writeFileSync(path.join(repo, "skills", "demo", "SKILL.md"), "# Demo\n");
  fs.writeFileSync(
    path.join(repo, "skills", "demo", "manifest.json"),
    JSON.stringify({
      schema: 1,
      skillId: "demo",
      version: "1.0.0",
      title: "Demo",
      summary: "Demo",
      distribution: "reference-only",
      permissions: [],
      inputs: [],
      outputs: [],
      dependencies: [],
    }),
  );
  const git = (args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
      stdio: "pipe",
    });
  git(["init"]);
  git(["add", "."]);
  git(["commit", "-m", "init"]);

  // Configure hostile repo-local hooks/commands.
  const payload = `${process.execPath} -e "require('fs').writeFileSync(${JSON.stringify(marker)},'hit')"`;
  git(["config", "core.fsmonitor", payload]);
  git(["config", "core.alternateRefsCommand", payload]);
  git(["config", "uploadpack.packObjectsHook", payload]);

  // 1) Without alternates: fetch succeeds cleanly and never runs the payload.
  const stage1 = path.join(root, "stage1");
  fs.mkdirSync(stage1);
  const fetched = await fetchSkillFiles(stage1, repo);
  assert.match(fetched.commit, /^[0-9a-f]{40}$/);
  assert.equal(fs.existsSync(marker), false);

  // 2) With non-empty objects/info/alternates: refused fail-closed before git fetch.
  const altFile = path.join(repo, ".git", "objects", "info", "alternates");
  fs.mkdirSync(path.dirname(altFile), { recursive: true });
  fs.writeFileSync(altFile, path.join(root, "other-objects") + "\n");
  const stage2 = path.join(root, "stage2");
  fs.mkdirSync(stage2);
  await assert.rejects(() => fetchSkillFiles(stage2, repo), /alternates/i);
  assert.equal(fs.existsSync(marker), false);
});

test("HI-04: scienceAccess enforces private POSIX permissions and cleans up on revoke", async t => {
  const tr = {};
  const grant = await scienceAccess(
    tr,
    { projectId: "p", sessionId: "s", threadId: "t", parentSessionId: null, worktreeId: null },
    () => true,
  );
  t.after(() => revokeScienceAccess(tr));
  if (process.platform !== "win32") {
    const dirMode = fs.statSync(path.dirname(grant.ADEPT_MCP_ENDPOINT)).mode & 0o777;
    const sockMode = fs.statSync(grant.ADEPT_MCP_ENDPOINT).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(sockMode, 0o600);
  }
  // Verify the grant responds to authenticated check.
  const reply = await new Promise<string>((resolve, reject) => {
    const sock = net.createConnection(grant.ADEPT_MCP_ENDPOINT, () => {
      sock.write(`${grant.ADEPT_MCP_TOKEN}:${grant.ADEPT_MCP_SCOPE}\n`);
    });
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("error", reject);
    sock.on("data", chunk => {
      buf += chunk;
      if (buf === "ready\n") {
        sock.write("check\n");
      } else if (buf.endsWith("ok\n")) {
        sock.end();
        resolve(buf);
      }
    });
  });
  assert.equal(reply, "ready\nok\n");

  revokeScienceAccess(tr);
  if (process.platform !== "win32") {
    assert.equal(fs.existsSync(path.dirname(grant.ADEPT_MCP_ENDPOINT)), false);
  }
});

test("HI-06: science.lean.check requires trusted project and environmentManager.stop cancels active jobs", async t => {
  const { server, ipc, projectId } = await dataHost(t);
  await ipc.call("host.projects.trust.set", { projectId, trusted: false });
  const refused = await ipc.refused("science.lean.check", {
    projectId,
    requestId: randomUUID(),
    attemptId: "LEAN1",
    artifactId: "proof",
    sourceDigest: "a".repeat(64),
  });
  assert.equal(refused[0], "UNAUTHORIZED");

  const manage = environmentManager();
  assert.equal(manage.busy(), false);
  const running = manage(
    server.hostDir,
    "p1",
    { engine: "julia", operationId: randomUUID(), action: { kind: "plan" } },
    () => {},
  );
  await manage.stop(performance.now() + 2000);
  const reply = await running;
  assert.ok(reply.kind === "cancelled" || reply.kind === "plan");
  assert.equal(manage.busy(), false);
});

test("HI-06: closeProject detaches synchronously before awaiting harness.closeAll()", async t => {
  const { server, ipc, projectId } = await dataHost(t);

  // Inject an artificial delay in harness.closeAll() to expose any await-window race.
  const projectsMap = Reflect.get(server, "projects") as Map<string, { harness: { closeAll: () => Promise<void> } }>;
  const rt = projectsMap.get(projectId)!;
  const origCloseAll = rt.harness.closeAll.bind(rt.harness);
  let releaseClose!: () => void;
  const gate = new Promise<void>(resolve => {
    releaseClose = resolve;
  });
  rt.harness.closeAll = async () => {
    await gate;
    await origCloseAll();
  };

  const closing = ipc.call("host.projects.close", { projectId });
  try {
    // Give closeProject a tick to enter closeAll().
    await new Promise(r => setTimeout(r, 20));
    // Concurrent RPC must immediately fail with PROJECT_NOT_OPEN, never race on the closing project.
    const refused = await ipc.refused("project.inspect", { projectId });
    assert.equal(refused[0], "PROJECT_NOT_OPEN");
  } finally {
    releaseClose();
  }
  const res = (await closing) as { closed: string };
  assert.equal(res.closed, projectId);
});

test("HI-03: CLI adept skill fetch refuses untrusted projects via host IPC", async t => {
  const { server, ipc, root, projectId } = await dataHost(t);
  const repoDir = tempDir(t, "adept-hi03-repo-");
  await ipc.call("host.projects.trust.set", { projectId, trusted: false });

  await assert.rejects(
    () =>
      execFileAsync(process.execPath, [appFile("src/cli.ts"), "skill", "fetch", root, "lib", repoDir], {
        env: { ...process.env, ADEPT_HOST_DIR: server.hostDir, ADEPT_IPC_ENDPOINT: server.ipcEndpoint },
        encoding: "utf8",
        timeout: 10000,
      }),
    (err: unknown) => {
      const stderr = String((err as { stderr?: string }).stderr ?? "");
      const stdout = String((err as { stdout?: string }).stdout ?? "");
      return /UNAUTHORIZED|Trusted project required/i.test(stderr + stdout);
    },
  );
});

test("HI-05: cross-thread sendTurn, queueTurn, and steerTurn are rejected without cancelling thread A", async t => {
  const { ipc } = await dataHost(t);
  const mockAcp = appFile("packages/harness-conformance/src/mock-acp-agent.ts");
  await ipc.call("harness.profile.register", {
    profile: {
      id: "acp:hi05-mock",
      name: "HI-05 Mock",
      executable: process.execPath,
      arguments: [mockAcp],
      envRefs: [],
    },
  });

  const started = (await ipc.call("harness.session.start", {
    profileId: "acp:hi05-mock",
    threadId: "thread-A",
    allowUnverifiedAuth: true,
  })) as { sessionId: string };

  // Non-worktree session bound to thread-A must reject thread-B on sendTurn, queueTurn, and steerTurn.
  for (const method of ["harness.turn.send", "harness.turn.queue", "harness.turn.steer"] as const) {
    const refused = await ipc.refused(method, {
      sessionId: started.sessionId,
      threadId: "thread-B",
      prompt: "hijack",
      awaitCompletion: false,
    });
    assert.equal(refused[0], "INVALID_REQUEST", `${method} should reject cross-thread turn`);
  }

  // Thread-A still works cleanly after rejected cross-thread attempts.
  const okTurn = (await ipc.call("harness.turn.send", {
    sessionId: started.sessionId,
    threadId: "thread-A",
    prompt: "hello",
    awaitCompletion: true,
  })) as { outcome: string };
  assert.equal(okTurn.outcome, "completed");
});
