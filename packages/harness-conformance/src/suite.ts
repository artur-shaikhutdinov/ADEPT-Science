import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ServiceError, type HarnessProfile, type NormalizedTurnEvent } from "../../contracts/src/index.ts";
import { Project } from "../../storage/src/index.ts";
import { HarnessManager, ProfileStore } from "../../harness/src/index.ts";

export function resolveMockAgentScript(kind: "acp" | "codex"): string {
  const mjsName = kind === "codex" ? "mock-codex-agent.mjs" : "mock-acp-agent.mjs";
  const tsName = kind === "codex" ? "mock-codex-agent.ts" : "mock-acp-agent.ts";
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, mjsName),
    path.resolve(here, "../dist", mjsName),
    path.resolve(here, "../../..", "dist", mjsName),
    path.resolve(process.cwd(), "dist", mjsName),
    path.resolve(here, tsName),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  throw new ServiceError(
    "HARNESS_UNAVAILABLE",
    `Conformance mock agent script '${mjsName}' not found (checked ${candidates[0]})`,
  );
}

/** With awaitCompletion, sendTurn resolves with the finished turn; the running shape only comes without it. */
function finished(t: Awaited<ReturnType<HarnessManager["sendTurn"]>>) {
  return "text" in t ? t : { outcome: undefined, text: "" };
}

export const MOCK_ACP_SCRIPT = (() => {
  try {
    return resolveMockAgentScript("acp");
  } catch {
    return fileURLToPath(new URL("./mock-acp-agent.ts", import.meta.url));
  }
})();

export const MOCK_CODEX_SCRIPT = (() => {
  try {
    return resolveMockAgentScript("codex");
  } catch {
    return fileURLToPath(new URL("./mock-codex-agent.ts", import.meta.url));
  }
})();

export type ConformanceCheckResult = {
  check: string;
  passed: boolean;
  detail: string;
};

export type ConformanceSuiteReport = {
  profileId: string;
  transport: string;
  passed: boolean;
  checks: ConformanceCheckResult[];
};

export async function runHarnessConformance(profile: HarnessProfile): Promise<ConformanceSuiteReport> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-conf-"));
  const hostDir = path.join(tmp, "host");
  const projDir = path.join(tmp, "project");
  fs.mkdirSync(hostDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const checks: ConformanceCheckResult[] = [];
  const project = new Project(projDir);
  const store = new ProfileStore(hostDir);
  if (!profile.builtin) {
    store.register(profile);
  }

  // Override lookup map via a custom Store subclass if testing a builtin with mock binary.
  const effectiveStore = profile.builtin
    ? ({
        get: (id: string) => (id === profile.id ? profile : store.get(id)),
        list: () => [profile],
      } as unknown as ProfileStore)
    : store;

  const manager = new HarnessManager(project, effectiveStore, {
    env: { ...process.env, TEST_HARNESS_SECRET: "super-secret-token-value-999" },
  });

  try {
    const session = await manager.startSession({
      profileId: profile.id,
      model: "pinned-model-v1",
      permissionMode: "supervised",
      allowUnverifiedAuth: true,
    });

    // 1. Streaming + normalized events + CAS persistence.
    const streamedDeltas: string[] = [];
    const off = manager.onEvent((ev: NormalizedTurnEvent) => {
      if (ev.type === "text.delta") streamedDeltas.push(ev.text);
    });
    const t1 = finished(
      await manager.sendTurn({
        sessionId: session.sessionId,
        prompt: "Reply with conformance marker",
        awaitCompletion: true,
      }),
    );
    off();
    checks.push({
      check: "streaming",
      passed: t1.outcome === "completed" && streamedDeltas.length >= 2 && t1.text.includes("CONFORMANCE_OK"),
      detail: `deltas=${streamedDeltas.length}, text=${t1.text}`,
    });

    // 2. Model pinning violation rejected before launch.
    let pinBlocked = false;
    try {
      await manager.sendTurn({
        sessionId: session.sessionId,
        prompt: "Try silent model swap",
        pinnedModel: "different-model-v2",
        awaitCompletion: true,
      });
    } catch (e) {
      pinBlocked = e instanceof ServiceError && e.failure.code === "MODEL_PIN_VIOLATION";
    }
    checks.push({
      check: "model-pinning",
      passed: pinBlocked,
      detail: pinBlocked ? "MODEL_PIN_VIOLATION enforced" : "model swap was not blocked",
    });

    // 3. Permission ceiling: delegated child session cannot exceed supervised parent.
    let ceilingEnforced = false;
    try {
      await manager.startSession({
        profileId: profile.id,
        permissionMode: "full",
        parentSessionId: session.sessionId,
        allowUnverifiedAuth: true,
      });
    } catch (e) {
      ceilingEnforced = e instanceof ServiceError && e.failure.code === "SANDBOX_DENIED";
    }
    checks.push({
      check: "permission-ceiling",
      passed: ceilingEnforced,
      detail: ceilingEnforced ? "delegate <= parent enforced" : "permission escalation not blocked",
    });

    // 4. Approval allow-once & deny round-trip.
    let seenApprovalId = "";
    const offApp = manager.onEvent(ev => {
      if (ev.type === "approval.requested") {
        seenApprovalId = ev.approvalId;
        manager.decideApproval({ approvalId: ev.approvalId, decision: "deny", reason: "Conformance deny" });
      }
    });
    const t2 = finished(
      await manager.sendTurn({
        sessionId: session.sessionId,
        prompt: "[APPROVAL] test deny",
        awaitCompletion: true,
      }),
    );
    offApp();
    checks.push({
      check: "approval-deny",
      passed: Boolean(seenApprovalId) && t2.text.includes("DENIED_BY_CLIENT"),
      detail: `approvalId=${seenApprovalId}, reply=${t2.text}`,
    });

    // 5. Approval revocation on client disconnect.
    let revokedIds: string[] = [];
    const offRev = manager.onEvent(ev => {
      if (ev.type === "approval.requested") {
        revokedIds = manager.revokePendingApprovals({ ownerClientId: "client-a" }, "Client disconnected");
      }
    });
    const t3 = finished(
      await manager.sendTurn({
        sessionId: session.sessionId,
        prompt: "[APPROVAL] test revoke on disconnect",
        ownerClientId: "client-a",
        awaitCompletion: true,
      }),
    );
    offRev();
    checks.push({
      check: "approval-revoke-on-disconnect",
      passed: revokedIds.length === 1 && t3.text.includes("DENIED_BY_CLIENT"),
      detail: `revoked=${revokedIds.length}, reply=${t3.text}`,
    });

    // 6. Cancellation of slow turn.
    const slow = await manager.sendTurn({
      sessionId: session.sessionId,
      prompt: "[SLOW] count forever",
      awaitCompletion: false,
    });
    await new Promise(r => setTimeout(r, 150));
    const cancelled = await manager.cancelTurn(session.sessionId, slow.turnId);
    checks.push({
      check: "cancellation",
      passed: cancelled.outcome === "cancelled",
      detail: `outcome=${cancelled.outcome}`,
    });

    // 7. Raw wire inspection + secret scrubbing.
    const wire = manager.readWire(session.sessionId, 0, 500);
    const wireJson = JSON.stringify(wire);
    const scrubbed = !wireJson.includes("sk-mocksecret1234567890") && wire.length > 0;
    checks.push({
      check: "raw-wire-and-scrubbing",
      passed: scrubbed,
      detail: `wireRecords=${wire.length}`,
    });
  } finally {
    await manager.closeAll();
    project.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  }

  return {
    profileId: profile.id,
    transport: profile.transport,
    passed: checks.every(c => c.passed),
    checks,
  };
}
