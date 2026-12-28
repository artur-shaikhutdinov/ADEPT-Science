import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import {
  PROTOCOL_VERSION,
  bindingId,
  digest,
  type HarnessProfile,
  type InboxItem,
  type RpcEvtFrame,
} from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

/** Raw WebSocket upgrade; `origin: undefined` sends no Origin header, `host` overrides the Host header. */
function httpUpgradeStatus(wsUrl: string, origin: string | undefined, host?: string): Promise<number> {
  const url = new URL(wsUrl);
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": randomBytes(16).toString("base64"),
    };
    if (origin !== undefined) headers.Origin = origin;
    if (host !== undefined) headers.Host = host;
    const req = http.request({
      hostname: url.hostname,
      port: Number(url.port),
      path: url.pathname,
      method: "GET",
      headers,
    });
    req.on("response", res => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("upgrade", (_res, sock) => {
      sock.destroy();
      resolve(101);
    });
    req.on("error", reject);
    req.end();
  });
}

function waitForCondition(fn: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (fn()) return resolve();
      if (Date.now() - start > timeoutMs) return reject(new Error("Timed out waiting for condition"));
      setTimeout(tick, 20);
    };
    tick();
  });
}

test("HostServer manages multiple projects concurrently over IPC and WebSocket with push events and inbox", async () => {
  const tmp = makeTempDir("adept-host-proto-");
  const hostDir = path.join(tmp, "host");
  const projA = path.join(tmp, "proj-a");
  const projB = path.join(tmp, "proj-b");
  fs.mkdirSync(projA, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });

  const server = new HostServer(hostDir, {}, { allowTestDirective: true });
  await server.listen();

  let ipcClient: HostClient | null = null;
  let wsClient: HostClient | null = null;
  try {
    // 1. Security: reject external Origin on WebSocket upgrade with 403.
    const evilStatus = await httpUpgradeStatus(server.wsUrl, "https://evil.example");
    assert.equal(evilStatus, 403, "External Origin must be rejected with HTTP 403");
    // Exact Origin/Host allow-list (#49).
    const port = server.wsPort;
    assert.equal(await httpUpgradeStatus(server.wsUrl, `http://127.0.0.1:${port}`), 101, "own origin");
    assert.equal(await httpUpgradeStatus(server.wsUrl, `http://localhost:${port}`), 101, "own origin via localhost");
    assert.equal(await httpUpgradeStatus(server.wsUrl, "adept://app"), 101, "desktop origin");
    assert.equal(await httpUpgradeStatus(server.wsUrl, undefined), 101, "no Origin: local non-browser client");
    assert.equal(
      await httpUpgradeStatus(server.wsUrl, `http://127.0.0.1:${port === 65535 ? 1 : port + 1}`),
      403,
      "other loopback port",
    );
    assert.equal(await httpUpgradeStatus(server.wsUrl, "null"), 403, "null origin");
    assert.equal(await httpUpgradeStatus(server.wsUrl, "adept://x"), 403, "other adept:// host");
    assert.equal(await httpUpgradeStatus(server.wsUrl, "file://"), 403, "file:// (the desktop uses adept://app)");
    assert.equal(await httpUpgradeStatus(server.wsUrl, undefined, `evil.example:${port}`), 403, "bad Host");
    assert.equal(
      await httpUpgradeStatus(server.wsUrl, `http://127.0.0.1:${port}`, `evil.example:${port}`),
      403,
      "bad Host with an allowed Origin",
    );

    // 2. Security: reject bad token on host.hello with UNAUTHORIZED.
    await assert.rejects(
      HostClient.connect({ hostDir, transport: "ws", tokenOverride: "wrong-token" }),
      (err: any) => err.failure?.code === "UNAUTHORIZED",
    );

    // 3. Connect two clients simultaneously: one over NDJSON IPC, one over loopback WebSocket.
    const ipcConn = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "cli-test" });
    const wsConn = await HostClient.connect({ hostDir, transport: "ws", clientKind: "web-test" });
    ipcClient = ipcConn.client;
    wsClient = wsConn.client;

    assert.equal(ipcConn.hello.protocolVersion, PROTOCOL_VERSION);
    assert.equal(wsConn.hello.protocolVersion, PROTOCOL_VERSION);
    assert.ok(wsConn.hello.features.includes("ws"));
    assert.ok(wsConn.hello.features.includes("push"));
    assert.ok(wsConn.hello.features.includes("inbox"));

    // 4. Reject unsupported protocol version.
    await assert.rejects(
      wsClient.requestByName("host.hello", { protocolVersion: 999, token: server.token }),
      (err: any) => err.failure?.code === "PROTOCOL_UNSUPPORTED",
    );

    // 5. Open two independent projects in one host process.
    const openA = await ipcClient.request("host.projects.open", { root: projA });
    const openB = await wsClient.request("host.projects.open", { root: projB });
    assert.notEqual(openA.projectId, openB.projectId);

    const listed = await wsClient.request("host.projects.list");
    assert.equal(listed.projects.length, 2);

    // 6. Verify per-project exclusive writer lease blocks competing direct writer on Project A.
    assert.throws(() => new Project(projA), /database is (locked|busy)/i);

    // 7. Subscribe to Project A journal over WebSocket and cross-project inbox over IPC.
    const pushedEvents: RpcEvtFrame[] = [];
    const subA = await wsClient.request("journal.subscribe", {
      projectId: openA.projectId,
      afterSequence: 0,
      includeSnapshot: true,
    });
    wsClient.onStream(subA.streamId, ev => pushedEvents.push(ev));

    let latestInbox: InboxItem[] = [];
    const subInbox = await ipcClient.request("host.inbox.subscribe");
    latestInbox = subInbox.items;
    ipcClient.onStream(subInbox.streamId, ev => {
      latestInbox = (ev.payload as { items: InboxItem[] }).items;
    });

    // 8. Register mock ACP harness and verify >128 KiB frames over both IPC and WS.
    const mockProfile: HarnessProfile = {
      id: "acp:proto-mock",
      name: "Protocol Mock ACP",
      transport: "acp",
      builtin: false,
      executable: process.execPath,
      arguments: [MOCK_ACP_SCRIPT],
      envRefs: [],
      tier: "experimental",
    };
    await ipcClient.request("harness.profile.register", { profile: mockProfile });

    const bigText = "X".repeat(150 * 1024);
    const sessA = await ipcClient.request("harness.session.start", {
      projectId: openA.projectId,
      profileId: mockProfile.id,
      model: "proto-v1",
      allowUnverifiedAuth: true,
    });

    // Trigger turn over WebSocket with >128 KiB payload to verify 64 KiB cap is lifted on WS.
    const bigTurn = await wsClient.request("harness.turn.send", {
      projectId: openA.projectId,
      sessionId: sessA.sessionId,
      prompt: `LARGE_PAYLOAD:${bigText.length}:${bigText}`,
      awaitCompletion: true,
    });
    assert.equal(bigTurn.outcome, "completed");
    assert.ok(bigTurn.text!.includes("CONFORMANCE_OK"));

    // Verify WS journal subscriber received all pushed events strictly in sequence with zero duplicates.
    await waitForCondition(() => pushedEvents.length >= 3);
    const seqs = pushedEvents.map(e => e.seq ?? 0);
    for (let i = 1; i < seqs.length; i++) {
      assert.ok(seqs[i] > seqs[i - 1], `Expected strictly increasing seqs, got ${JSON.stringify(seqs)}`);
    }

    // 9. Trigger pending review in Project A AND pending approval in Project B -> both appear in cross-project inbox!
    const rtA = server.openProject(projA);
    const h = rtA.project.json({ demo: true, stiffnessNm: 9 });
    rtA.project.commit({
      requestId: randomUUID(),
      type: "TargetChanged",
      data: { target: h },
    });
    rtA.project.commit({
      requestId: randomUUID(),
      type: "RunRequested",
      data: { attempt: "A-inbox", target: h, source: h, environment: h },
    });
    const manifestHash = rtA.project.put(
      Buffer.from(
        JSON.stringify({
          schema: 2,
          attempt: {
            attemptId: "A-inbox",
            inputRevision: h,
            source: h,
            environment: h,
          },
          bindingId: "oscillator.period",
          sourceDigest: h,
          environmentDigest: h,
          inputDigests: {},
          primaryArtifactId: "T",
          artifacts: [
            {
              artifactSchemaVersion: 2,
              artifactId: "T",
              kind: "quantity",
              label: "T",
              unit: "s",
              value: 2.006,
              digest: h,
            },
          ],
          execution: {
            engineId: "adept.script.node",
            engineVersion: process.version,
            entrypoint: "fixture.mjs",
            sourceDigest: h,
            environmentDigest: h,
          },
          reproducibility: {
            criterion: "numerical",
            atol: 1e-9,
            rtol: 1e-9,
            conditions: ["deterministic_local"],
            environmentDigest: h,
            seeds: {},
            knownNondeterminism: [],
          },
          checks: [{ name: "period", criterion: "exact", passed: true, observed: 2.006 }],
        }),
      ),
    );
    rtA.project.commit({
      requestId: randomUUID(),
      type: "ResultCommitted",
      data: { attempt: "A-inbox", manifest: manifestHash },
    });

    const sessB = await wsClient.request("harness.session.start", {
      projectId: openB.projectId,
      profileId: mockProfile.id,
      allowUnverifiedAuth: true,
    });
    const pendingTurn = await wsClient.request("harness.turn.send", {
      projectId: openB.projectId,
      sessionId: sessB.sessionId,
      prompt: "[APPROVAL] cross-project inbox check",
      awaitCompletion: false,
    });
    assert.ok(pendingTurn.turnId);

    await waitForCondition(
      () =>
        latestInbox.some(i => i.kind === "review" && i.projectId === openA.projectId) &&
        latestInbox.some(i => i.kind === "approval" && i.projectId === openB.projectId),
    );

    const approvalItem = latestInbox.find(i => i.kind === "approval" && i.projectId === openB.projectId)!;
    const approvalId = String(approvalItem.payload.approvalId || "");
    assert.ok(approvalId);

    // Resolve approval over IPC, submit review over WS -> inbox clears to 0!
    await ipcClient.request("harness.approval.decide", {
      projectId: openB.projectId,
      approvalId,
      decision: "allow-once",
      reason: "Approved via host inbox",
    });
    await wsClient.request("review.submit", {
      projectId: openA.projectId,
      requestId: randomUUID(),
      bindingId,
      candidate: "A-inbox",
      decision: "Accepted",
      expectedAccepted: null,
      expectedTarget: h,
    });

    await waitForCondition(() => latestInbox.length === 0);

    // 9b. Verify agentLang / manuscriptLang directive injection on harness.turn.send wire payload.
    await wsClient.request("harness.turn.send", {
      projectId: openB.projectId,
      sessionId: sessB.sessionId,
      prompt: "Что здесь происходит?",
      agentLang: "en",
      manuscriptLang: "ru",
      awaitCompletion: true,
    });
    const wireAfterLang = await wsClient.request("harness.wire.read", {
      projectId: openB.projectId,
      sessionId: sessB.sessionId,
      afterSeq: 0,
      limit: 200,
    });
    const langPrompts = (wireAfterLang.records as any[])
      .map(r => JSON.stringify(r))
      .filter(s => s.includes("session/prompt"));
    const lastLangPrompt = langPrompts.at(-1) ?? "";
    assert.match(lastLangPrompt, /ADEPT Language Policy: Reply to the user strictly in English/i);
    assert.match(lastLangPrompt, /на русском языке/i);

    await wsClient.request("harness.turn.send", {
      projectId: openB.projectId,
      sessionId: sessB.sessionId,
      prompt: "Plain prompt without language override",
      awaitCompletion: true,
    });
    const wireAfterPlain = await wsClient.request("harness.wire.read", {
      projectId: openB.projectId,
      sessionId: sessB.sessionId,
      afterSeq: 0,
      limit: 200,
    });
    const plainPrompts = (wireAfterPlain.records as any[])
      .map(r => JSON.stringify(r))
      .filter(s => s.includes("session/prompt"));
    const lastPlainPrompt = plainPrompts.at(-1) ?? "";
    assert.match(lastPlainPrompt, /Plain prompt without language override/);
    assert.doesNotMatch(lastPlainPrompt, /ADEPT Language Policy:/i);

    // 9c. Blind cross-harness review.dispatch: real wire traffic, fail-closed invalid, reject blocks acceptance,
    //     and client review.record cannot forge origin: "harness_dispatch".
    await assert.rejects(
      wsClient.request("review.record", {
        projectId: openA.projectId,
        reviewId: "forged-rev-1",
        attempt: "A-inbox",
        origin: "harness_dispatch",
        reviewerProfileId: mockProfile.id,
        verdict: "approve",
        summary: "Forged harness dispatch",
      }),
      /cannot assert origin/i,
    );

    const invalidRev = await wsClient.request("review.dispatch", {
      projectId: openA.projectId,
      attempt: "A-inbox",
      bindingId,
      reviewerProfileId: mockProfile.id,
      testDirective: "[FORCE_INVALID_REVIEW]",
    });
    assert.equal(invalidRev.origin, "harness_dispatch");
    assert.equal(invalidRev.verdict, "invalid", "Malformed reviewer output must fail closed as invalid");
    assert.ok(invalidRev.reviewerSessionId);
    assert.ok(invalidRev.reviewerTurnId);
    assert.match(String(invalidRev.evidencePacketDigest || ""), /^[a-f0-9]{64}$/);

    const validRev = await wsClient.request("review.dispatch", {
      projectId: openA.projectId,
      attempt: "A-inbox",
      bindingId,
      reviewerProfileId: mockProfile.id,
    });
    assert.equal(validRev.origin, "harness_dispatch");
    assert.equal(validRev.verdict, "approve");
    const revWire = await wsClient.request("harness.wire.read", {
      projectId: openA.projectId,
      sessionId: validRev.reviewerSessionId,
      afterSeq: 0,
      limit: 100,
    });
    assert.ok((revWire.records as any[]).length > 0, "Blind review.dispatch must produce real reviewer wire traffic");

    // 9d. Verify journal.subscribe delivers ALL >256 events with zero drops past page 1.
    const bigProjDir = path.join(tmp, "proj-big-catchup");
    fs.mkdirSync(bigProjDir, { recursive: true });
    const openBig = await wsClient.request("host.projects.open", { root: bigProjDir });
    const rtBig = server.openProject(bigProjDir);
    const bigHash = rtBig.project.json({ k: 1 });
    for (let i = 1; i <= 310; i++) {
      rtBig.project.commit({
        requestId: `big-ev-${i}`,
        type: "GraphNodeUpserted",
        data: { id: `claim:c-${i}`, kind: "claim", label: `Claim ${i}`, digest: bigHash },
      });
    }
    const receivedSeqs: number[] = [];
    const unsubBigAny = wsClient.onAnyEvent(ev => {
      if (
        ev.topic === "journal.event" &&
        (ev.payload as any)?.projectId === openBig.projectId &&
        typeof ev.seq === "number"
      ) {
        receivedSeqs.push(ev.seq);
      }
    });
    const bigSub = await wsClient.request("journal.subscribe", {
      projectId: openBig.projectId,
      afterSequence: 0,
      includeSnapshot: false,
    });
    for (const ev of bigSub.events as any[]) receivedSeqs.push(ev.seq);
    await waitForCondition(() => new Set(receivedSeqs).size >= 310);
    unsubBigAny();
    const uniqueSorted = [...new Set(receivedSeqs)].sort((a, b) => a - b);
    assert.equal(uniqueSorted.length, 310);
    assert.equal(uniqueSorted[0], 1);
    assert.equal(uniqueSorted[309], 310);

    // 10. Verify closing projects and journal verification.
    const verifiedA = await ipcClient.request("journal.verify", { projectId: openA.projectId });
    assert.equal(verifiedA.ok, true);
    const verifiedB = await wsClient.request("journal.verify", { projectId: openB.projectId });
    assert.equal(verifiedB.ok, true);

    // Close Project A and confirm competing direct writer can now acquire the lease cleanly.
    await ipcClient.request("host.projects.close", { projectId: openA.projectId });
    const directA = new Project(projA);
    assert.equal(directA.projectId, openA.projectId);
    directA.close();
  } finally {
    ipcClient?.close();
    wsClient?.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("a pending harness approval outlives the WebSocket client that sent the turn, and an observer answers it", async () => {
  const tmp = makeTempDir("adept-host-revoke-");
  const hostDir = path.join(tmp, "host");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(projDir, { recursive: true });

  const server = new HostServer(hostDir);
  await server.listen();

  let observer: HostClient | null = null;
  let owner: HostClient | null = null;
  try {
    observer = (await HostClient.connect({ hostDir, transport: "ipc", clientKind: "observer" })).client;
    owner = (await HostClient.connect({ hostDir, transport: "ws", clientKind: "owner-ws" })).client;

    const opened = await observer.request("host.projects.open", { root: projDir });
    const mockProfile: HarnessProfile = {
      id: "acp:disconnect-mock",
      name: "Disconnect Mock ACP",
      transport: "acp",
      builtin: false,
      executable: process.execPath,
      arguments: [MOCK_ACP_SCRIPT],
      envRefs: [],
      tier: "experimental",
    };
    await observer.request("harness.profile.register", { profile: mockProfile });

    const seen: any[] = [];
    const evSub = await observer.request("harness.events.subscribe", { projectId: opened.projectId });
    observer.onStream(evSub.streamId, ev => seen.push(ev.payload));

    const sess = await owner.request("harness.session.start", {
      projectId: opened.projectId,
      profileId: mockProfile.id,
      allowUnverifiedAuth: true,
    });
    await owner.request("harness.turn.send", {
      projectId: opened.projectId,
      sessionId: sess.sessionId,
      prompt: "[APPROVAL] drop owner socket",
      awaitCompletion: false,
    });

    await waitForCondition(() => seen.some(e => e.type === "approval.requested"));

    // Abruptly disconnect the WebSocket owner client!
    owner.close();
    owner = null;

    await waitForCondition(() => (server as unknown as { clients: Set<unknown> }).clients.size === 1);
    const { items } = await observer.request("host.inbox.list");
    assert.deepEqual(
      items.map((item: any) => item.payload.approvalId),
      seen.filter(e => e.type === "approval.requested").map(e => e.approvalId),
    );
    const approvalId = String(items[0].payload.approvalId);
    await observer.request("harness.approval.decide", { projectId: opened.projectId, approvalId, decision: "deny" });
    await waitForCondition(() => seen.some(e => e.type === "turn.completed"));
    assert.deepEqual(
      seen.filter(e => e.type === "approval.resolved").map(e => e.decision),
      ["deny"],
    );
    assert.deepEqual((await observer.request("host.inbox.list")).items, []);
  } finally {
    owner?.close();
    observer?.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }
});

test("HostServer durable thread.* survives reopen and journal.unsubscribe stops duplicate events", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-threads-unsub-"));
  const hostDir = path.join(base, "host");
  const projectDir = path.join(base, "proj");
  fs.mkdirSync(projectDir, { recursive: true });

  const server1 = new HostServer(hostDir);
  await server1.listen();
  const { client: c1 } = await HostClient.connect({ hostDir, transport: "ws", clientKind: "web" });
  const opened1 = await c1.request("host.projects.open", { root: projectDir });
  const pid = opened1.projectId;

  // 1. Create, update, archive, restore durable thread
  const created = await c1.request(
    "thread.create",
    { title: "Oscillator Audit", triage: "pinned" },
    { projectId: pid },
  );
  assert.equal(created.triage, "pinned");
  await c1.request(
    "thread.update",
    {
      threadId: created.threadId,
      items: [{ id: "m1", kind: "user", title: "User", body: "Check R2 period" }],
    },
    { projectId: pid },
  );
  await c1.request("thread.archive", { threadId: created.threadId }, { projectId: pid });
  let list = await c1.request("thread.list", {}, { projectId: pid });
  assert.equal(
    list.threads.some((x: any) => x.threadId === created.threadId),
    false,
  );
  await c1.request("thread.restore", { threadId: created.threadId, triage: "pinned" }, { projectId: pid });

  // 2. Verify journal.unsubscribe stops further events on that streamId (0 duplicates)
  let received = 0;
  const sub = await c1.request("journal.subscribe", { afterSequence: 0 }, { projectId: pid });
  c1.onStream(sub.streamId, () => {
    received++;
  });
  const unsub = await c1.request("journal.unsubscribe", { streamId: sub.streamId }, { projectId: pid });
  assert.equal(unsub.unsubscribed, true);
  await c1.request("science.oscillator.run", { attemptId: "R1", stiffnessNm: 4 }, { projectId: pid });
  await new Promise(r => setTimeout(r, 80));
  assert.equal(received, 0, "Unsubscribed stream must receive 0 events");

  c1.close();
  await server1.close();

  // 3. Reopen server and confirm durable thread history survived restart
  const server2 = new HostServer(hostDir);
  await server2.listen();
  t.after(async () => {
    await server2.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 15, retryDelay: 50 });
  });
  const { client: c2 } = await HostClient.connect({ hostDir, transport: "ws", clientKind: "web" });
  t.after(() => c2.close());
  const opened2 = await c2.request("host.projects.open", { root: projectDir });
  const hist = await c2.request("thread.history", { threadId: created.threadId }, { projectId: opened2.projectId });
  assert.equal(hist.title, "Oscillator Audit");
  assert.equal(hist.triage, "pinned");
  assert.equal(hist.items.length, 1);
  assert.equal(hist.items[0].body, "Check R2 period");
});
