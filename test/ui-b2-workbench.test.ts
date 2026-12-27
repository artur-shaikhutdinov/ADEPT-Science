import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { ensureHost, HostClient } from "../apps/server/src/index.ts";
import type { HarnessProbeResult } from "../packages/contracts/src/index.ts";
import { listPendingInboxItems } from "../packages/domain/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import {
  alignChecksForComparison,
  deriveScientificStatuses,
  type AttemptSummaryLike,
} from "../apps/web/src/lib/scientificStatus.ts";
import { ScientificSelectionManager } from "../apps/web/src/lib/scientificSelection.ts";
import { buildOverlaySvgModel, parseOscillatorSvg } from "../apps/web/src/lib/svgOverlay.ts";
import { deriveGitSurfaceState, parseUnifiedDiff } from "../apps/web/src/lib/diffParser.ts";

function p95(samples: number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1);
  return sorted[idx] ?? 0;
}

test("PR-B2 P1: Strict ACP model provenance (reject-me, mismatch-me, unconfirmed-me, verified) & early secret-scrubbed Raw Wire", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-b2-prov-"));
  const hostDir = path.join(tmp, "host");
  const projDir = path.join(tmp, "proj");
  fs.mkdirSync(projDir, { recursive: true });

  const prevSecret = process.env.ADEPT_TEST_SECRET_KEY;
  process.env.ADEPT_TEST_SECRET_KEY = "sk-adept-super-secret-value-998877";
  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  const mockAcp = fileURLToPath(new URL("../packages/harness-conformance/src/mock-acp-agent.ts", import.meta.url));
  try {
    await client.request("harness.profile.register", {
      profile: {
        id: "acp:mock-prov",
        name: "Mock Provenance ACP",
        executable: process.execPath,
        arguments: [mockAcp],
        envRefs: ["ADEPT_TEST_SECRET_KEY"],
        tier: "tier-1",
      },
    });
    // V-06.2 P0-1: Custom ACP profiles require an explicit trusted-IPC credential grant
    const { credentialGrant } = await client.requestByName<HarnessProbeResult>("harness.profile.probe", {
      profileId: "acp:mock-prov",
      checkVersion: false,
    });
    await client.request("host.config.update", {
      patch: {
        profileCredentialGrants: {
          "acp:mock-prov": {
            envRefs: ["ADEPT_TEST_SECRET_KEY"],
            executableDigest: credentialGrant?.executableDigest,
            argumentsDigest: credentialGrant?.argumentsDigest,
            grantedAt: new Date().toISOString(),
          },
        },
      },
    });
    const opened = await client.request("host.projects.open", { root: projDir });

    // 1. reject-me -> MODEL_SELECTION_REJECTED
    await assert.rejects(
      () =>
        client.request(
          "harness.session.start",
          { profileId: "acp:mock-prov", model: "reject-me", permissionMode: "supervised", allowUnverifiedAuth: true },
          { projectId: opened.projectId },
        ),
      (err: any) =>
        err?.failure?.code === "MODEL_SELECTION_REJECTED" ||
        err?.code === "MODEL_SELECTION_REJECTED" ||
        /MODEL_SELECTION_REJECTED|rejected/i.test(String(err?.message)),
    );

    // 2. mismatch-me -> MODEL_SELECTION_MISMATCH
    await assert.rejects(
      () =>
        client.request(
          "harness.session.start",
          { profileId: "acp:mock-prov", model: "mismatch-me", permissionMode: "supervised", allowUnverifiedAuth: true },
          { projectId: opened.projectId },
        ),
      (err: any) =>
        err?.failure?.code === "MODEL_SELECTION_MISMATCH" ||
        err?.code === "MODEL_SELECTION_MISMATCH" ||
        /MODEL_SELECTION_MISMATCH|instead of/i.test(String(err?.message)),
    );

    // 3. unconfirmed-me -> succeeds with modelSelectionVerified: false & resolvedModel: null (never requestedModel!)
    const unconf = await client.request(
      "harness.session.start",
      { profileId: "acp:mock-prov", model: "unconfirmed-me", permissionMode: "supervised", allowUnverifiedAuth: true },
      { projectId: opened.projectId },
    );
    assert.equal(unconf.requestedModel, "unconfirmed-me");
    assert.equal(unconf.resolvedModel, null);
    assert.equal(unconf.modelSelectionVerified, false);
    assert.ok(typeof unconf.modelVerificationReason === "string" && unconf.modelVerificationReason.length > 0);

    // 4. Valid pinned model -> modelSelectionVerified: true & resolvedModel matches
    const verified = await client.request(
      "harness.session.start",
      { profileId: "acp:mock-prov", model: "mock-model-v2", permissionMode: "supervised", allowUnverifiedAuth: true },
      { projectId: opened.projectId },
    );
    assert.equal(verified.requestedModel, "mock-model-v2");
    assert.equal(verified.resolvedModel, "mock-model-v2");
    assert.equal(verified.modelSelectionVerified, true);

    // 5. Early Raw Wire contains initialize, session/new, session/set_config_option & never leaks secret
    const wireFile = path.join(projDir, ".adept", "streams", "harness", `${verified.sessionId}.ndjson`);
    assert.ok(fs.existsSync(wireFile), `Early Raw Wire file must exist immediately after session.start (${wireFile})`);
    const rawWire = fs.readFileSync(wireFile, "utf8");
    assert.ok(rawWire.includes('"method":"initialize"'), "Raw Wire must include initialize");
    assert.ok(rawWire.includes('"method":"session/new"'), "Raw Wire must include session/new");
    assert.ok(
      rawWire.includes('"method":"session/set_config_option"'),
      "Raw Wire must include session/set_config_option",
    );
    assert.ok(!rawWire.includes("sk-adept-super-secret-value-998877"), "Raw Wire must never leak secrets");
  } finally {
    await client.request("host.shutdown").catch(() => {});
    await client.close();
    if (prevSecret === undefined) delete process.env.ADEPT_TEST_SECRET_KEY;
    else process.env.ADEPT_TEST_SECRET_KEY = prevSecret;
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
});

test("PR-B2 P0: review.packet.preview parity, expectedPacketDigest REVIEW_CONFLICT & reviewer model provenance persistence", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-b2-review-"));
  const hostDir = path.join(tmp, "host");

  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  const mockAcp = fileURLToPath(new URL("../packages/harness-conformance/src/mock-acp-agent.ts", import.meta.url));
  try {
    await client.request("harness.profile.register", {
      profile: {
        id: "acp:mock-reviewer",
        name: "Mock Reviewer ACP",
        executable: process.execPath,
        arguments: [mockAcp],
        envRefs: [],
        tier: "tier-1",
      },
    });
    const opened = await client.requestByName<{ projectId: string; root: string }>("host.sample.open", {
      sampleId: "oscillator",
    });
    await client.request("project.demo", {}, { projectId: opened.projectId });

    const preview = await client.request(
      "review.packet.preview",
      { attempt: "R2", bindingId: "oscillator.period" },
      { projectId: opened.projectId },
    );
    assert.equal(preview.attemptId, "R2");
    assert.equal(preview.bindingId, "oscillator.period");
    assert.equal(
      preview.checksCount,
      3,
      "Real oscillator EvidencePacket must deduplicate manifest+verification to 3 checks",
    );
    assert.ok(typeof preview.digest === "string" && preview.digest.length >= 16);
    assert.equal(preview.sourceTruncated, preview.sourceLength > preview.maxSourceChars);
    assert.ok(Array.isArray(preview.includedSections) && preview.includedSections.length >= 3);
    assert.ok(Array.isArray(preview.excludedSections) && preview.excludedSections.length >= 2);

    // P1-1: Verify real oscillator summary & graph have exactly 3 checks per attempt (no 6/6 double counting)
    const sum = await client.requestByName<any>("project.inspect", {}, { projectId: opened.projectId });
    const r2Sum = sum.attempts.find((a: any) => a.id === "R2");
    const errSum = sum.attempts.find((a: any) => a.id === "unit-error");
    const dR2 = deriveScientificStatuses(r2Sum, [], "oscillator.period");
    assert.equal(dR2.verification.passedCount, 3);
    assert.equal(dR2.verification.totalCount, 3);
    // Truly independent re-check with distinct checkId & criterion MUST be preserved (3 -> 4)
    const dR2WithIndep = deriveScientificStatuses(
      {
        ...r2Sum,
        verifications: [
          ...(r2Sum.verifications ?? []),
          {
            checkId: "R2:independent-energy:99",
            name: "Energy conservation",
            engine: "ode",
            criterion: "|dE/E| < 1e-6",
            observed: 1e-8,
            passed: true,
          },
        ],
      },
      [],
      "oscillator.period",
    );
    assert.equal(dR2WithIndep.verification.totalCount, 4, "Independent verification check must be preserved");
    const dErrReal = deriveScientificStatuses(errSum, [], "oscillator.period");
    assert.equal(
      new Set(dErrReal.verification.failedNames).size,
      dErrReal.verification.failedNames.length,
      "unit-error failedNames must contain zero duplicate check names",
    );
    const graphSnap = await client.request("graph.snapshot", {}, { projectId: opened.projectId });
    const r2CheckNodes = graphSnap.nodes.filter(
      (n: any) => n.kind === "check" && (n.data?.targetAttempt === "R2" || n.data?.attemptId === "R2"),
    );
    assert.equal(
      r2CheckNodes.length,
      3,
      "Canonical graph must have 3 clean check nodes for R2 (no manifest mirror duplicates)",
    );

    // Stale expectedPacketDigest -> REVIEW_CONFLICT
    await assert.rejects(
      () =>
        client.request(
          "review.dispatch",
          {
            attempt: "R2",
            bindingId: "oscillator.period",
            reviewerProfileId: "acp:mock-reviewer",
            reviewerModel: "mock-reviewer-v3",
            expectedPacketDigest: "0".repeat(64),
          },
          { projectId: opened.projectId },
        ),
      (err: any) =>
        err?.failure?.code === "REVIEW_CONFLICT" ||
        err?.code === "REVIEW_CONFLICT" ||
        /REVIEW_CONFLICT|changed since preview/i.test(String(err?.message)),
    );

    // Matching digest -> succeeds and persists reviewer provenance
    const dispatched = await client.request(
      "review.dispatch",
      {
        attempt: "R2",
        bindingId: "oscillator.period",
        reviewerProfileId: "acp:mock-reviewer",
        reviewerModel: "mock-reviewer-v3",
        expectedPacketDigest: preview.digest,
      },
      { projectId: opened.projectId },
    );
    assert.equal(dispatched.evidencePacketDigest, preview.digest);
    assert.equal(dispatched.requestedModel, "mock-reviewer-v3");
    assert.equal(dispatched.resolvedModel, "mock-reviewer-v3");
    assert.equal(dispatched.modelSelectionVerified, true);

    // Close project in host first so SQLite lock is released, then reload from disk with fresh Project
    await client.request("host.projects.close", {}, { projectId: opened.projectId });
    const reloaded = new Project(opened.root);
    const saved = reloaded.adversarialReviews.get(dispatched.reviewId);
    assert.ok(saved, "AdversarialReview must survive store reload");
    assert.equal(saved.requestedModel, "mock-reviewer-v3");
    assert.equal(saved.resolvedModel, "mock-reviewer-v3");
    assert.equal(saved.modelSelectionVerified, true);
    reloaded.close();
  } finally {
    await client.request("host.shutdown").catch(() => {});
    await client.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
});

test("PR-B2 P0: deriveScientificStatuses separates 4 independent statuses, deduplicates checks & excludes unit-error", () => {
  const r1: AttemptSummaryLike = {
    id: "R1",
    execution: "complete",
    freshness: "stale",
    review: "accepted",
    receipt: { requestId: "req-1", status: "committed", seq: 4, actor: "Admin" } as any,
    published: false,
    primaryValue: Math.PI,
    checks: [
      { name: "CAS residual", engine: "SymPy", passed: true },
      { name: "CAS residual", engine: "SymPy", passed: true }, // duplicate must be deduplicated
      { name: "SI units", engine: "Pint", passed: true },
    ],
  };
  const d1 = deriveScientificStatuses(r1, [], "oscillator.period");
  assert.equal(d1.execution, "complete");
  assert.equal(d1.freshness, "stale");
  assert.equal(d1.verification.status, "passed");
  assert.equal(d1.verification.passedCount, 2);
  assert.equal(d1.verification.totalCount, 2);
  assert.equal(d1.decision.status, "accepted");
  assert.equal(d1.decision.actor, "Admin");
  assert.equal(d1.decision.seq, 4);
  assert.equal(d1.publication.status, "unbound");
  assert.equal(d1.eligibleForQuantitativeComparison, true);

  const unitErr: AttemptSummaryLike = {
    id: "unit-error",
    execution: "complete",
    freshness: "stale",
    review: null,
    published: false,
    primaryValue: Math.PI,
    checks: [{ name: "SI dimensional check", engine: "Pint", passed: false, blocking: true }],
  };
  const dErr = deriveScientificStatuses(unitErr, [], "oscillator.period");
  assert.equal(dErr.execution, "complete");
  assert.equal(dErr.verification.status, "failed");
  assert.deepEqual(dErr.verification.failedNames, ["SI dimensional check"]);
  assert.equal(dErr.decision.status, "pending");
  assert.equal(dErr.canAccept, false);
  assert.ok(dErr.acceptBlockers.includes("failed_checks"));
  assert.ok(dErr.acceptBlockers.includes("stale"));
  assert.equal(dErr.eligibleForQuantitativeComparison, false);

  const r2: AttemptSummaryLike = {
    id: "R2",
    execution: "complete",
    freshness: "current",
    review: "accepted",
    receipt: { requestId: "req-2", status: "committed", seq: 11, actor: "Admin" } as any,
    published: true,
    primaryValue: (2 * Math.PI) / 3,
    checks: [{ name: "CAS residual", engine: "SymPy", passed: true }],
  };
  const d2 = deriveScientificStatuses(r2, [], "oscillator.period");
  assert.equal(d2.freshness, "current");
  assert.equal(d2.publication.status, "published");
  assert.equal(d2.publication.bindingId, "oscillator.period");
});

test("PR-B2 P1: ScientificSelectionManager Back/Forward, skip deleted, viewport memory & stale RPC guard (2 projects & R1->R2->R1)", () => {
  const mgr = new ScientificSelectionManager();

  mgr.select({ projectId: "P1", threadId: "T1", objectKind: "attempt", objectId: "R1", inspectorTab: "evidence" });
  mgr.setGraphViewport("P1", "R1", { zoom: 1.4, x: 12, y: -8 });
  mgr.select({ projectId: "P1", threadId: "T1", objectKind: "attempt", objectId: "R2", inspectorTab: "evidence" });
  mgr.select({ projectId: "P2", threadId: "T2", objectKind: "attempt", objectId: "R2", inspectorTab: "graph" });

  // Stale RPC guard across projects with identical objectId "R2"
  const tokenP1 = mgr.beginRequest("P1", "R2");
  const tokenP2 = mgr.beginRequest("P2", "R2");
  assert.equal(mgr.isCurrentRequest(tokenP1, "P1", "R2"), false);
  assert.equal(mgr.isCurrentRequest(tokenP2, "P2", "R2"), true);

  // Stale RPC guard for rapid R1 -> R2 -> R1 within same project
  const tR1a = mgr.beginRequest("P1", "R1");
  const tR2 = mgr.beginRequest("P1", "R2");
  const tR1b = mgr.beginRequest("P1", "R1");
  assert.equal(mgr.isCurrentRequest(tR1a, "P1", "R1"), false);
  assert.equal(mgr.isCurrentRequest(tR2, "P1", "R2"), false);
  assert.equal(mgr.isCurrentRequest(tR1b, "P1", "R1"), true);

  // Back skipping deleted middle item (P1/R2) lands directly on P1/R1
  const prev = mgr.back(sel => !(sel.projectId === "P1" && sel.objectId === "R2"));
  assert.equal(prev?.projectId, "P1");
  assert.equal(prev?.objectId, "R1");
  assert.deepEqual(mgr.getGraphViewport("P1", "R1"), { zoom: 1.4, x: 12, y: -8 });

  const fwd = mgr.forward(sel => !(sel.projectId === "P1" && sel.objectId === "R2"));
  assert.equal(fwd?.projectId, "P2");
  assert.equal(fwd?.objectId, "R2");

  // PR-B2.1 P1-3: Full 6-step restoration (R1 -> Graph -> depth=1 -> Fullscreen -> click R2 -> Back)
  const mgr2 = new ScientificSelectionManager();
  mgr2.select({ projectId: "P1", threadId: "T1", objectKind: "attempt", objectId: "R1", inspectorTab: "evidence" });
  mgr2.select({
    projectId: "P1",
    threadId: "T1",
    objectKind: "graph",
    objectId: "R1",
    inspectorTab: "graph",
    graphDepth: 1,
    graphFullscreen: true,
    graphViewport: { x: 40, y: -20, zoom: 0.9 },
  });
  mgr2.select({ projectId: "P1", threadId: "T1", objectKind: "attempt", objectId: "R2", inspectorTab: "evidence" });
  const restoredGraph = mgr2.back();
  assert.equal(restoredGraph?.inspectorTab, "graph");
  assert.equal(restoredGraph?.graphDepth, 1);
  assert.equal(restoredGraph?.graphFullscreen, true);
  assert.equal(restoredGraph?.objectId, "R1");
  assert.deepEqual(restoredGraph?.graphViewport, { x: 40, y: -20, zoom: 0.9 });
});

test("PR-B2 P1: svgOverlay projects compatible trajectories onto shared axis without stretching shorter curve", () => {
  const svgA = `<svg viewBox="0 0 500 200"><polyline points="10,15 250,185 490,15"/><text>x [m], range ±1 · t = 0…6.283 s</text></svg>`;
  const svgB = `<svg viewBox="0 0 500 200"><polyline points="10,15 250,185 490,15"/><text>x [m], range ±1 · t = 0…4.189 s</text></svg>`;
  const svgCm = `<svg viewBox="0 0 500 200"><polyline points="10,15 490,15"/><text>x [cm], range ±100 · t = 0…4.189 s</text></svg>`;

  const pA = parseOscillatorSvg("R1", svgA);
  const pB = parseOscillatorSvg("R2", svgB);
  const pCm = parseOscillatorSvg("R3", svgCm);
  assert.ok(pA && pB && pCm);

  const ok = buildOverlaySvgModel(pA, pB);
  assert.equal(ok.compatible, true);
  if (ok.compatible) {
    assert.ok(ok.rightEndX < ok.leftEndX, "Shorter trajectory must terminate strictly before longer trajectory");
    assert.equal(ok.sharedMaxT, pA.maxT);
    // PR-B2.1 P1-4: Final point in svgA/svgB is at sy=15 (maximum displacement x=+1), so endY must be ~23, NOT hardcoded 105!
    assert.ok(Math.abs(ok.leftEndY - 23) < 1, `Expected leftEndY near 23, got ${ok.leftEndY}`);
    assert.ok(Math.abs(ok.rightEndY - 23) < 1, `Expected rightEndY near 23, got ${ok.rightEndY}`);
    assert.equal(ok.xTicks.length, 5);
    assert.equal(ok.yTicks.length, 3);
  }

  const bad = buildOverlaySvgModel(pA, pCm);
  assert.equal(bad.compatible, false);
});

test("PR-B2 P1: diffParser parses exact file/line headers & separates Repo, HEAD (detached) and Worktree states", () => {
  const sampleDiff = [
    "diff --git a/src/oscillator.py b/src/oscillator.py",
    "--- a/src/oscillator.py",
    "+++ b/src/oscillator.py",
    "@@ -10,3 +10,4 @@ def solve(m, k):",
    "     omega = (k / m) ** 0.5",
    "-    period = 6.28 / omega",
    "+    period = 2.0 * math.pi / omega",
    "+    return period",
  ].join("\n");

  const parsed = parseUnifiedDiff(sampleDiff);
  const addedLines = parsed.filter(l => l.side === "new");
  assert.equal(addedLines.length, 2);
  assert.equal(addedLines[0].filePath, "src/oscillator.py");
  assert.equal(addedLines[0].newLine, 11);
  assert.equal(addedLines[1].newLine, 12);
  const removedLines = parsed.filter(l => l.side === "old");
  assert.equal(removedLines.length, 1);
  assert.equal(removedLines[0].oldLine, 11);
  assert.equal(removedLines[0].revision, "HEAD");

  const nonRepo = deriveGitSurfaceState({ isGitRepo: false, branch: null, entries: [] }, null);
  assert.equal(nonRepo.repoState, "not-git");
  assert.equal(nonRepo.worktreeState, "not-applicable");

  const detachedDirty = deriveGitSurfaceState(
    { isGitRepo: true, branch: "HEAD", entries: [{ status: "M", path: "src/oscillator.py" }], gitSandboxed: true },
    { isGitRepo: true, diff: sampleDiff, untracked: [], gitSandboxed: true },
  );
  assert.equal(detachedDirty.repoState, "git");
  assert.equal(detachedDirty.headState, "detached");
  assert.equal(detachedDirty.worktreeState, "dirty");
  assert.equal(detachedDirty.sandboxed, true);
  assert.equal(detachedDirty.unavailableReason, null);

  const unavailable = deriveGitSurfaceState(
    {
      isGitRepo: false,
      branch: null,
      entries: [],
      gitUnavailable: "git sandbox unavailable: AppContainer denied",
    },
    { isGitRepo: false, diff: "", untracked: [], gitUnavailable: "git sandbox unavailable: AppContainer denied" },
  );
  assert.equal(unavailable.repoState, "unavailable");
  assert.equal(unavailable.worktreeState, "not-applicable");
  assert.equal(unavailable.unavailableReason, "git sandbox unavailable: AppContainer denied");
});

test("PR-B2 P1: listPendingInboxItems sorts critical -> high -> normal and populates createdAt, consequenceKey & targetAttemptId", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-b2-inbox-"));
  const hostDir = path.join(tmp, "host");
  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    const opened = await client.requestByName<{ projectId: string; root: string }>("host.sample.open", {
      sampleId: "oscillator",
    });
    await client.request("host.projects.close", {}, { projectId: opened.projectId });
    const proj = new Project(opened.root);
    try {
      proj.commit({
        requestId: "req-sess-1",
        type: "SessionStarted",
        data: {
          sessionId: "sess-1",
          profileId: "codex",
          permissionMode: "supervised",
          cwd: opened.root,
        },
      });
      const blobDigest = proj.put(Buffer.from("test-payload", "utf8"));
      proj.commit({
        requestId: "req-turn-1",
        type: "TurnStarted",
        data: {
          sessionId: "sess-1",
          turnId: "turn-1",
          promptDigest: blobDigest,
          permissionMode: "supervised",
        },
      });
      proj.commit({
        requestId: "req-appr-1",
        type: "ApprovalRequested",
        data: {
          approvalId: "appr-1",
          sessionId: "sess-1",
          turnId: "turn-1",
          profileId: "codex",
          toolName: "run_python",
          summary: "Run oscillator script",
          permissionMode: "supervised",
          argsDigest: blobDigest,
        },
      });
      proj.recordAdversarialReview("req-rev-1", {
        reviewId: "rev-1",
        attempt: "R2",
        bindingId: "oscillator.period",
        reviewerProfileId: "kimi",
        verdict: "request-changes",
        summary: "Check tolerance",
        objections: [
          {
            objectionId: "obj-block-1",
            severity: "blocking",
            category: "units",
            summary: "Units mismatch in tolerance",
          },
        ],
      });

      const items = listPendingInboxItems((proj as any).state, opened.root);
      assert.ok(items.length >= 3, `Expected at least 3 inbox items, got ${items.length}`);
      assert.equal(items[0].priority, "critical");
      assert.equal(items[1].priority, "high");
      const reviewItem = items.find(i => i.kind === "review");
      assert.ok(reviewItem && reviewItem.priority === "normal");
      assert.ok(
        items.every(i => typeof i.sourceEventSeq === "number" && Boolean(i.consequenceKey) && Boolean(i.createdAt)),
        "PR-B2.1 P1-2: All newly committed approvals, objections, and results must expose real ISO createdAt wait times",
      );
      assert.equal(items.find(i => i.kind === "objection")?.targetAttemptId, "R2");
    } finally {
      proj.close();
    }
  } finally {
    await client.request("host.shutdown").catch(() => {});
    await client.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {}
  }
});

test("PR-B2 Perf Benchmark (30 iterations): 1,000 attempts & 10,000 events -> filter/status p95 <= 100ms, cached lookup p95 <= 200ms", () => {
  const attempts: AttemptSummaryLike[] = Array.from({ length: 1000 }, (_, i) => ({
    id: `R${i + 1}`,
    primaryValue: 2 * Math.PI * Math.sqrt(1 / (i + 1)),
    stale: i < 999,
    decision: i % 3 === 0 ? { status: "accepted", actor: "Admin", seq: i * 10 + 1 } : null,
    published: i === 999,
    checksPassed: i % 10 !== 0,
    checks: [
      { name: "CAS residual", engine: "SymPy", passed: true },
      { name: "SI units", engine: "Pint", passed: i % 10 !== 0 },
    ],
  }));
  const events = Array.from({ length: 10000 }, (_, i) => ({
    seq: i + 1,
    type: i % 5 === 0 ? "AttemptRecorded" : "CheckRecorded",
    attempt: `R${(i % 1000) + 1}`,
  }));
  const evidenceCache = new Map<string, { attemptId: string; primaryValue: number; eventsCount: number }>();
  for (const a of attempts) {
    evidenceCache.set(a.id, { attemptId: a.id, primaryValue: a.primaryValue ?? 0, eventsCount: 10 });
  }

  const filterTimes: number[] = [];
  const lookupTimes: number[] = [];
  for (let iter = 0; iter < 30; iter++) {
    const t0 = performance.now();
    const query = iter % 2 === 0 ? "R99" : "R10";
    const derived = attempts
      .filter(a => a.id.includes(query))
      .map(a => deriveScientificStatuses(a, [], "oscillator.period"));
    assert.ok(derived.length > 0);
    filterTimes.push(performance.now() - t0);

    const t1 = performance.now();
    const targetId = `R${((iter * 31) % 1000) + 1}`;
    const cached = evidenceCache.get(targetId);
    const related = events.filter(e => e.attempt === targetId);
    assert.ok(cached && related.length === 10);
    lookupTimes.push(performance.now() - t1);
  }

  const filterP95 = p95(filterTimes);
  const lookupP95 = p95(lookupTimes);
  assert.ok(filterP95 <= 100, `Expected filter/status p95 <= 100ms, got ${filterP95.toFixed(2)}ms`);
  assert.ok(lookupP95 <= 200, `Expected cached lookup p95 <= 200ms, got ${lookupP95.toFixed(2)}ms`);
});

test("PR-B2.2 P1-2: alignChecksForComparison preserves 4 independent checks (including same-name checks) & separates differing A/B tolerances", () => {
  const leftChecks = [
    { name: "CAS residual", engine: "cas", criterion: "|res| < 1e-12", observed: 0, tolerance: 1e-12, passed: true },
    {
      name: "CAS residual",
      engine: "sympy-alt",
      criterion: "|res2| < 1e-9",
      observed: 1e-11,
      tolerance: 1e-9,
      passed: true,
    },
    { name: "Pint SI units", engine: "units", criterion: "s == s", observed: "s", passed: true },
    {
      name: "SciPy trajectory",
      engine: "ode",
      criterion: "max|dx| < tol",
      observed: 1e-5,
      tolerance: 1e-4,
      unit: "m",
      passed: true,
    },
  ];
  const rightChecks = [
    { name: "CAS residual", engine: "cas", criterion: "|res| < 1e-12", observed: 0, tolerance: 1e-12, passed: true },
    {
      name: "CAS residual",
      engine: "sympy-alt",
      criterion: "|res2| < 1e-9",
      observed: 2e-11,
      tolerance: 1e-9,
      passed: true,
    },
    { name: "Pint SI units", engine: "units", criterion: "s == s", observed: "s", passed: true },
    {
      name: "SciPy trajectory",
      engine: "ode",
      criterion: "max|dx| < tol",
      observed: 2e-7,
      tolerance: 1e-6,
      unit: "m",
      passed: true,
    },
  ];

  const rows = alignChecksForComparison(leftChecks, rightChecks);
  assert.equal(rows.length, 4, "All 4 checks (including 2 sharing the name 'CAS residual') must be preserved");
  const scipyRow = rows.find(r => r.name === "SciPy trajectory");
  assert.ok(scipyRow);
  assert.equal(scipyRow.tolerancesDiffer, true, "Differing A/B tolerances (1e-4 vs 1e-6) must be flagged");
  assert.ok(scipyRow.leftToleranceText.includes("0.0001") || scipyRow.leftToleranceText.includes("1e-4"));
  assert.ok(scipyRow.rightToleranceText.includes("0.000001") || scipyRow.rightToleranceText.includes("1e-6"));
});
