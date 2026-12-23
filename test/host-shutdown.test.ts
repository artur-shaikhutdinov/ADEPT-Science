// What a host leaves behind when it stops: in the process, in the project and in its lock.
import { mock, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { Zotero } from "../apps/server/src/zotero.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";
import { probeSandbox } from "../packages/execution/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void };

function tempDir(t: TestContext): string {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-host-shutdown-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  return base;
}

test("close() writes what the streams still hold and stops their notifications", async t => {
  const base = tempDir(t);
  const root = path.join(base, "proj");
  const server = new HostServer(path.join(base, "host"));
  await server.listen();
  const { streams } = server.openProject(root);
  let notified = 0;
  streams.subscribe("wire-s1", () => notified++);
  const line = "x".repeat(99) + "\n";
  for (let i = 0; i < 2000; i++) streams.append("wire-s1", line);

  await server.close();
  assert.equal(fs.statSync(path.join(root, ".adept", "streams", "wire-s1.log")).size, 2000 * line.length);
  const atClose = notified;
  await pause(200);
  assert.equal(notified, atClose, "no subscriber is called after close()");
});

test("close() releases the host lock when the Zotero store fails to close", async t => {
  const hostDir = path.join(tempDir(t), "host");
  const server = new HostServer(hostDir);
  const close = Zotero.prototype.close;
  const failing = mock.method(Zotero.prototype, "close", function (this: Zotero) {
    close.call(this);
    throw new Error("disk I/O error");
  });
  await server.close();
  assert.equal(failing.mock.callCount(), 1);
  failing.mock.restore();

  const next = new HostServer(hostDir);
  await next.close();
});

/** The timers that keep the process alive. */
const activeTimers = () => process.getActiveResourcesInfo().filter(name => name === "Timeout").length;

for (const method of ["harness.conformance.run", "harness.live.probe"]) {
  test(`${method} leaves no timer that keeps the process alive`, async t => {
    const before = activeTimers();
    const base = tempDir(t);
    const hostDir = path.join(base, "host");
    const server = new HostServer(hostDir);
    t.after(() => server.close());
    await server.listen();
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    t.after(() => client.close());
    const { projectId } = server.openProject(path.join(base, "proj"));
    await client.request("harness.profile.register", {
      profile: {
        id: "acp:mock",
        name: "Mock ACP",
        builtin: false,
        tier: "experimental",
        transport: "acp",
        executable: process.execPath,
        arguments: [MOCK_ACP_SCRIPT],
        envRefs: [],
      },
    });
    const answer = await client.request<{
      diagnostic: { conformancePassed?: boolean; liveVerified?: boolean };
    }>(method, { profileId: "acp:mock", timeoutMs: 60_000 }, { projectId });
    const { conformancePassed, liveVerified } = answer.diagnostic;
    assert.equal(method === "harness.live.probe" ? liveVerified : conformancePassed, true, JSON.stringify(answer));
    client.close();
    await server.close();
    // Closing an agent may take a few seconds; the timers under test run for 45 s and 60 s.
    for (let i = 0; i < 50 && activeTimers() > before; i++) await pause(200);
    assert.ok(activeTimers() <= before, `${activeTimers() - before} timers left`);
  });
}

const isActive = (err: ServiceError) => err.failure?.code === "ATTEMPT_ACTIVE";

/** Commits result `R0`, whose script ends when the test creates the file `go` next to its input file. */
function seedWaitingScript(root: string) {
  const project = new Project(root);
  const source = project.put(
    Buffer.from(`import fs from "node:fs";
import path from "node:path";
const go = path.join(path.dirname(process.env.ADEPT_INPUT_JSON), "go");
const timer = setInterval(() => {
  if (!fs.existsSync(go)) return;
  clearInterval(timer);
  console.log(3.14);
}, 20);
`),
  );
  const target = project.json({ k: 4 });
  const environment = project.json({ runtime: "node", version: process.version });
  project.commit({
    requestId: "R0/run",
    type: "RunRequested",
    data: { attempt: "R0", target, source, environment },
  });
  project.finishV2("R0/finish", {
    schema: 2,
    attempt: { attemptId: "R0", inputRevision: target, source, environment },
    bindingId: "oscillator.period",
    sourceDigest: source,
    environmentDigest: environment,
    inputDigests: {},
    primaryArtifactId: "T",
    artifacts: [
      {
        artifactSchemaVersion: 2,
        artifactId: "T",
        kind: "quantity",
        label: "T",
        unit: "s",
        value: 3.14,
        digest: project.put(Buffer.from("3.14")),
      },
    ],
    execution: {
      engineId: "adept.script.node",
      engineVersion: process.version,
      entrypoint: "wait.mjs",
      sourceDigest: source,
      environmentDigest: environment,
    },
    reproducibility: {
      criterion: "numerical",
      atol: 1e-9,
      rtol: 1e-9,
      conditions: ["deterministic_local"],
      environmentDigest: environment,
      seeds: {},
      knownNondeterminism: [],
    },
    checks: [{ name: "reference", criterion: "absolute error", observed: 0, passed: true }],
  });
  project.close();
}

/** The folder of the rerun in progress, or undefined: it is removed right before the result is saved. */
function rerunFolder(root: string): string | undefined {
  const dir = path.join(root, ".adept", "runtime", "rerun");
  const name = fs.existsSync(dir) ? fs.readdirSync(dir)[0] : undefined;
  return name && path.join(dir, name);
}

async function until(what: string, done: () => unknown) {
  for (let i = 0; i < 600; i++) {
    if (done()) return;
    await pause(50);
  }
  assert.fail("Timed out: " + what);
}

async function openHost(hostDir: string, root: string) {
  const server = new HostServer(hostDir);
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  const { projectId } = await client.request<{ projectId: string }>("host.projects.open", { root });
  return { server, client, projectId };
}

test("a host with a running rerun refuses to stop or to close the project", async t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const base = tempDir(t);
  const root = path.join(base, "proj");
  seedWaitingScript(root);
  const { server, client, projectId } = await openHost(path.join(base, "host"), root);
  const rerun = client.request<{ passed: boolean }>("project.rerunVerify", { attemptId: "R0" }, { projectId });
  // Kept for later, so that a failure before the end of the test is not an unhandled rejection.
  rerun.catch(() => {});
  try {
    await until("the script starts", () => rerunFolder(root));
    await assert.rejects(client.request("host.projects.close", { projectId }), isActive);
    await assert.rejects(client.request("host.shutdown"), isActive);
    fs.writeFileSync(path.join(rerunFolder(root)!, "in", "go"), "");
    assert.equal((await rerun).passed, true);

    // A failed request releases the project too.
    await assert.rejects(client.request("project.rerunVerify", { attemptId: "none" }, { projectId }));
    assert.deepEqual(await client.request("host.projects.close", { projectId }), { closed: projectId });
  } finally {
    client.close();
    await server.close();
  }
});

test("an oscillator run keeps its project open, whether it is named by ID or by root", async t => {
  const base = tempDir(t);
  const root = path.join(base, "proj");
  const { server, client, projectId } = await openHost(path.join(base, "host"), root);
  try {
    for (const [attemptId, id] of [
      ["A", projectId],
      ["B", root],
    ]) {
      // The host reads the requests of one connection in order, so the run has started when it sees the second one.
      const run = client.request("science.oscillator.run", { attemptId, stiffnessNm: 4 }, { projectId: id });
      run.catch(() => {});
      await assert.rejects(client.request("host.projects.close", { projectId }), isActive);
      await run;
    }
    await client.request("host.projects.close", { projectId });
  } finally {
    client.close();
    await server.close();
  }
});

test("a rerun that outlives its host does not damage the journal of the next host", async t => {
  if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
  const base = tempDir(t);
  const root = path.join(base, "proj");
  seedWaitingScript(root);
  const old = await openHost(path.join(base, "host"), root);
  old.client.request("project.rerunVerify", { attemptId: "R0" }, { projectId: old.projectId }).catch(() => {});
  await until("the script starts", () => rerunFolder(root));
  // host.shutdown refuses now; close() is what is left when a host stops in another way.
  old.client.close();
  await old.server.close();

  const next = await openHost(path.join(base, "host"), root);
  try {
    const review = (reviewId: string) =>
      next.client.request(
        "review.record",
        { reviewId, attempt: "R0", reviewerProfileId: "human", verdict: "approve", summary: "ok", objections: [] },
        { projectId: next.projectId },
      );
    await review("during");
    fs.writeFileSync(path.join(rerunFolder(root)!, "in", "go"), "");
    await until("the old rerun ends", () => !rerunFolder(root));
    await review("after");
  } finally {
    next.client.close();
    await next.server.close();
  }

  const project = new Project(root);
  const types = project.events.map(e => e.type);
  project.close();
  assert.deepEqual(types.slice(2), ["AdversarialReviewRecorded", "AdversarialReviewRecorded"]);
});
