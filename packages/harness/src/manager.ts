import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  DEFAULT_PERMISSION_MODE,
  ServiceError,
  validatePermissionMode,
  type ApprovalDecision,
  type HarnessProfile,
  type NormalizedTurnEvent,
  type PermissionMode,
  type TurnOutcome,
} from "../../contracts/src/index.ts";
import { enforcePermissionCeiling } from "../../domain/src/index.ts";
import type { Project } from "../../storage/src/index.ts";
import { ProfileStore } from "./catalog.ts";
import { probeHarnessProfile, resolveExecutable, type ProbeEnv } from "./probe.ts";
import { scrubWireValue } from "./scrub.ts";
import { AcpTransport } from "./transports/acp.ts";
import { CodexAppServerTransport } from "./transports/codex.ts";
import { StreamJsonTransport } from "./transports/stream-json.ts";
import type { HarnessTransportHandle } from "./transports/types.ts";

export type WireRecord = {
  seq: number;
  ts: string;
  sessionId: string;
  turnId: string | null;
  direction: "in" | "out";
  packet: unknown;
};

type PendingApproval = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  ownerClientId: string | null;
  resolve: (decision: ApprovalDecision) => void;
};

type LiveSession = {
  sessionId: string;
  profile: HarnessProfile;
  model: string | null;
  permissionMode: PermissionMode;
  ownerClientId: string | null;
  transport: HarnessTransportHandle;
  wirePath: string;
  wireSeq: number;
  secretValues: string[];
  activeTurnId: string | null;
  activeTurnPromise: Promise<unknown> | null;
  allowSessionApproved: boolean;
};

export type StartSessionInput = {
  sessionId?: string;
  requestId?: string;
  profileId: string;
  model?: string | null;
  permissionMode?: PermissionMode;
  parentSessionId?: string | null;
  cwd?: string;
  ownerClientId?: string | null;
  allowUnverifiedAuth?: boolean;
};

export type SendTurnInput = {
  sessionId: string;
  turnId?: string;
  requestId?: string;
  prompt: string;
  pinnedModel?: string | null;
  ownerClientId?: string | null;
  awaitCompletion?: boolean;
};

export class HarnessManager {
  private readonly project: Project;
  private readonly profiles: ProfileStore;
  private readonly probeEnv: ProbeEnv;
  private readonly wireDir: string;
  private readonly sessions = new Map<string, LiveSession>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly eventListeners = new Set<(ev: NormalizedTurnEvent) => void>();
  private readonly wireListeners = new Set<(rec: WireRecord) => void>();

  constructor(project: Project, profiles: ProfileStore, probeEnv: ProbeEnv = {}) {
    this.project = project;
    this.profiles = profiles;
    this.probeEnv = probeEnv;
    this.wireDir = path.join(project.dir, "streams", "harness");
    fs.mkdirSync(this.wireDir, { recursive: true });
  }

  onEvent(fn: (ev: NormalizedTurnEvent) => void): () => void {
    this.eventListeners.add(fn);
    return () => this.eventListeners.delete(fn);
  }

  onWire(fn: (rec: WireRecord) => void): () => void {
    this.wireListeners.add(fn);
    return () => this.wireListeners.delete(fn);
  }

  private emitEvent(ev: NormalizedTurnEvent) {
    for (const fn of this.eventListeners) {
      try {
        fn(ev);
      } catch {}
    }
  }

  private appendWire(live: LiveSession, turnId: string | null, direction: "in" | "out", rawPacket: unknown) {
    const rec: WireRecord = {
      seq: ++live.wireSeq,
      ts: new Date().toISOString(),
      sessionId: live.sessionId,
      turnId,
      direction,
      packet: scrubWireValue(rawPacket, live.secretValues),
    };
    fs.appendFileSync(live.wirePath, JSON.stringify(rec) + "\n");
    for (const fn of this.wireListeners) {
      try {
        fn(rec);
      } catch {}
    }
  }

  hasActiveTurns(): boolean {
    for (const s of this.sessions.values()) {
      if (s.activeTurnId) return true;
    }
    return false;
  }

  listSessions() {
    return [...this.project.sessions.values()].map(s => ({
      ...s,
      live: this.sessions.has(s.sessionId),
      activeTurnId: this.sessions.get(s.sessionId)?.activeTurnId ?? null,
    }));
  }

  async startSession(input: StartSessionInput) {
    this.project.assertHealthy();
    const profile = this.profiles.get(input.profileId);
    if (!profile) {
      throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown harness profile: " + input.profileId);
    }
    const permissionMode = validatePermissionMode(input.permissionMode ?? DEFAULT_PERMISSION_MODE);
    const parentSessionId = input.parentSessionId ?? null;
    if (parentSessionId) {
      const parent = this.project.sessions.get(parentSessionId);
      if (!parent) {
        throw new ServiceError("INVALID_REQUEST", "Unknown parent session: " + parentSessionId);
      }
      enforcePermissionCeiling(parent.permissionMode, permissionMode);
    }

    const probe = probeHarnessProfile(profile, { ...this.probeEnv, checkVersion: true });
    if (!probe.effectiveTransport) {
      const reason =
        probe.bridgeStatus === "missing" && probe.cliStatus === "found"
          ? `CLI '${profile.nativeBinary}' found at ${probe.cliPath}, but ACP bridge '${profile.executable}' is missing`
          : `Harness '${profile.name}' (${profile.executable}) is not installed`;
      throw new ServiceError("HARNESS_UNAVAILABLE", reason, probe);
    }
    if (!input.allowUnverifiedAuth && probe.authStatus === "needs-login") {
      throw new ServiceError("HARNESS_UNAVAILABLE", probe.authHint, probe);
    }

    const useFallback =
      probe.effectiveTransport === profile.fallbackTransport && Boolean(profile.fallbackExecutable);
    const execName = useFallback ? profile.fallbackExecutable! : profile.executable;
    const execArgs = useFallback ? profile.fallbackArguments ?? [] : profile.arguments;
    const resolvedBin = resolveExecutable(execName, profile.searchSubdirs, this.probeEnv);
    if (!resolvedBin) {
      throw new ServiceError("HARNESS_UNAVAILABLE", `Executable '${execName}' could not be resolved`, probe);
    }

    const env = { ...(this.probeEnv.env ?? process.env) };
    if (profile.id === "zcode" && !env.ZCODE_BIN && process.platform === "win32" && env.LOCALAPPDATA) {
      const bundledZcode = path.join(env.LOCALAPPDATA, "Programs", "ZCode", "resources", "glm", "zcode.cjs");
      if (fs.existsSync(bundledZcode)) env.ZCODE_BIN = bundledZcode;
    }
    const secretValues = profile.envRefs
      .map(k => env[k])
      .filter((v): v is string => typeof v === "string" && v.length >= 8);

    let transport: HarnessTransportHandle;
    if (probe.effectiveTransport === "codex-app-server") {
      transport = new CodexAppServerTransport(resolvedBin, execArgs, env);
    } else if (probe.effectiveTransport === "stream-json") {
      transport = new StreamJsonTransport(resolvedBin, execArgs, env);
    } else {
      transport = new AcpTransport(resolvedBin, execArgs, env);
    }

    const sessionId = input.sessionId || randomUUID();
    const requestId = input.requestId || `session/${sessionId}/start`;
    const cwd = path.resolve(input.cwd ?? this.project.root);
    const model = input.model ?? null;

    try {
      await transport.start(cwd, model, permissionMode);
    } catch (err) {
      await transport.close().catch(() => {});
      throw err;
    }

    const wirePath = path.join(this.wireDir, `${sessionId}.ndjson`);
    if (!fs.existsSync(wirePath)) fs.writeFileSync(wirePath, "");

    const live: LiveSession = {
      sessionId,
      profile,
      model,
      permissionMode,
      ownerClientId: input.ownerClientId ?? null,
      transport,
      wirePath,
      wireSeq: 0,
      secretValues,
      activeTurnId: null,
      activeTurnPromise: null,
      allowSessionApproved: false,
    };
    this.sessions.set(sessionId, live);

    const event = this.project.commit({
      requestId,
      type: "SessionStarted",
      data: {
        sessionId,
        profileId: profile.id,
        provider: profile.id,
        model,
        permissionMode,
        parentSessionId,
        effectiveTransport: probe.effectiveTransport,
        capabilities: probe.capabilities,
        cliVersion: probe.cliVersion,
        bridgeVersion: probe.bridgeVersion,
      },
    });

    this.emitEvent({
      type: "session.started",
      sessionId,
      profileId: profile.id,
      model,
      permissionMode,
    });

    return {
      sessionId,
      seq: event.seq,
      profileId: profile.id,
      model,
      permissionMode,
      effectiveTransport: probe.effectiveTransport,
      capabilities: probe.capabilities,
      degradedControls: probe.degradedControls,
      cliVersion: probe.cliVersion,
      bridgeVersion: probe.bridgeVersion,
    };
  }

  async sendTurn(input: SendTurnInput) {
    this.project.assertHealthy();
    const live = this.sessions.get(input.sessionId);
    if (!live) {
      throw new ServiceError("HARNESS_UNAVAILABLE", "No active live session: " + input.sessionId);
    }
    if (live.activeTurnId) {
      throw new ServiceError("ATTEMPT_ACTIVE", "Session already has an active turn: " + live.activeTurnId);
    }
    if (typeof input.prompt !== "string" || !input.prompt.trim()) {
      throw new ServiceError("INVALID_REQUEST", "Prompt must be a non-empty string");
    }

    const turnId = input.turnId || randomUUID();
    const requestId = input.requestId || `turn/${turnId}/start`;
    const pinnedModel = input.pinnedModel ?? live.model;
    const promptDigest = this.project.put(Buffer.from(input.prompt, "utf8"));

    // Domain validates MODEL_PIN_VIOLATION before launching turn.
    this.project.commit({
      requestId,
      type: "TurnStarted",
      data: {
        sessionId: live.sessionId,
        turnId,
        promptDigest,
        pinnedModel,
      },
    });

    live.activeTurnId = turnId;
    const turnOwner = input.ownerClientId ?? live.ownerClientId;

    const runPromise = live.transport
      .runTurn({
        sessionId: live.sessionId,
        turnId,
        prompt: input.prompt,
        model: live.model,
        permissionMode: live.permissionMode,
        onEvent: ev => this.emitEvent(ev),
        onWire: (dir, pkt) => this.appendWire(live, turnId, dir, pkt),
        requestApproval: async req => {
          this.project.commit({
            requestId: `approval/${req.approvalId}/request`,
            type: "ApprovalRequested",
            data: {
              sessionId: live.sessionId,
              turnId,
              approvalId: req.approvalId,
              toolName: req.toolName,
              summary: req.summary,
              permissionMode: live.permissionMode,
            },
          });
          if (live.permissionMode === "full" || live.allowSessionApproved) {
            this.emitEvent({
              type: "approval.requested",
              sessionId: live.sessionId,
              turnId,
              approvalId: req.approvalId,
              toolName: req.toolName,
              summary: req.summary,
            });
            const autoDecision: ApprovalDecision = "allow-session";
            this.project.commit({
              requestId: `approval/${req.approvalId}/resolve`,
              type: "ApprovalResolved",
              data: {
                sessionId: live.sessionId,
                turnId,
                approvalId: req.approvalId,
                decision: autoDecision,
                reason: live.permissionMode === "full" ? "Session mode is full" : "Session-wide approval active",
              },
            });
            this.emitEvent({
              type: "approval.resolved",
              sessionId: live.sessionId,
              turnId,
              approvalId: req.approvalId,
              decision: autoDecision,
            });
            return autoDecision;
          }

          const decisionPromise = new Promise<ApprovalDecision>(resolve => {
            this.pendingApprovals.set(req.approvalId, {
              approvalId: req.approvalId,
              sessionId: live.sessionId,
              turnId,
              ownerClientId: turnOwner,
              resolve,
            });
          });
          this.emitEvent({
            type: "approval.requested",
            sessionId: live.sessionId,
            turnId,
            approvalId: req.approvalId,
            toolName: req.toolName,
            summary: req.summary,
          });
          return await decisionPromise;
        },
      })
      .then(result => {
        const responseDigest = this.project.put(Buffer.from(result.text, "utf8"));
        if (!this.project.turns.get(turnId)?.outcome) {
          this.project.commit({
            requestId: `turn/${turnId}/complete`,
            type: "TurnCompleted",
            data: {
              sessionId: live.sessionId,
              turnId,
              outcome: result.outcome as TurnOutcome,
              responseDigest,
              wireStreamId: live.sessionId,
              ...(result.usage ? { usage: result.usage } : {}),
              ...(result.error ? { error: result.error } : {}),
            },
          });
        }
        live.activeTurnId = null;
        live.activeTurnPromise = null;
        return {
          sessionId: live.sessionId,
          turnId,
          outcome: result.outcome,
          text: result.text,
          responseDigest,
          wireStreamId: live.sessionId,
          ...(result.usage ? { usage: result.usage } : {}),
          ...(result.error ? { error: result.error } : {}),
        };
      })
      .catch(err => {
        live.activeTurnId = null;
        live.activeTurnPromise = null;
        throw err;
      });

    live.activeTurnPromise = runPromise;
    if (input.awaitCompletion) {
      return await runPromise;
    }
    return { sessionId: live.sessionId, turnId, status: "running" };
  }

  decideApproval(input: {
    approvalId: string;
    requestId?: string;
    decision: ApprovalDecision;
    reason?: string;
  }) {
    this.project.assertHealthy();
    const pending = this.pendingApprovals.get(input.approvalId);
    const stored = this.project.approvals.get(input.approvalId);
    if (!stored) {
      throw new ServiceError("INVALID_REQUEST", "Unknown approvalId: " + input.approvalId);
    }
    if (stored.decision) {
      throw new ServiceError(
        stored.decision === "revoked" ? "APPROVAL_REVOKED" : "REVIEW_CONFLICT",
        `Approval ${input.approvalId} is already ${stored.decision}`,
        stored,
      );
    }
    const event = this.project.commit({
      requestId: input.requestId || `approval/${input.approvalId}/resolve`,
      type: "ApprovalResolved",
      data: {
        sessionId: stored.sessionId,
        turnId: stored.turnId,
        approvalId: input.approvalId,
        decision: input.decision,
        ...(input.reason ? { reason: input.reason } : {}),
      },
    });
    if (input.decision === "allow-session") {
      const live = this.sessions.get(stored.sessionId);
      if (live) live.allowSessionApproved = true;
    }
    if (pending) {
      this.pendingApprovals.delete(input.approvalId);
      pending.resolve(input.decision);
    }
    this.emitEvent({
      type: "approval.resolved",
      sessionId: stored.sessionId,
      turnId: stored.turnId,
      approvalId: input.approvalId,
      decision: input.decision,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    return {
      approvalId: input.approvalId,
      sessionId: stored.sessionId,
      turnId: stored.turnId,
      decision: input.decision,
      seq: event.seq,
    };
  }

  revokePendingApprovals(filter: { sessionId?: string; ownerClientId?: string }, reason: string): string[] {
    const revoked: string[] = [];
    for (const [id, pending] of [...this.pendingApprovals.entries()]) {
      if (filter.sessionId && pending.sessionId !== filter.sessionId) continue;
      if (filter.ownerClientId && pending.ownerClientId !== filter.ownerClientId) continue;
      this.pendingApprovals.delete(id);
      try {
        if (!this.project.approvals.get(id)?.decision) {
          this.project.commit({
            requestId: `approval/${id}/revoke`,
            type: "ApprovalResolved",
            data: {
              sessionId: pending.sessionId,
              turnId: pending.turnId,
              approvalId: id,
              decision: "revoked",
              reason,
            },
          });
        }
      } catch {}
      this.emitEvent({
        type: "approval.resolved",
        sessionId: pending.sessionId,
        turnId: pending.turnId,
        approvalId: id,
        decision: "revoked",
        reason,
      });
      pending.resolve("revoked");
      revoked.push(id);
    }
    return revoked;
  }

  async cancelTurn(sessionId: string, turnId?: string) {
    const live = this.sessions.get(sessionId);
    if (!live) {
      throw new ServiceError("HARNESS_UNAVAILABLE", "No active live session: " + sessionId);
    }
    const targetTurn = turnId || live.activeTurnId;
    if (!targetTurn) {
      return { sessionId, status: "idle" };
    }
    this.revokePendingApprovals({ sessionId }, "Turn cancelled by user");
    await live.transport.cancelTurn(targetTurn);
    if (live.activeTurnPromise) {
      await Promise.race([live.activeTurnPromise, new Promise(r => setTimeout(r, 4000))]).catch(() => {});
    }
    return {
      sessionId,
      turnId: targetTurn,
      outcome: this.project.turns.get(targetTurn)?.outcome ?? "cancelled",
    };
  }

  readWire(sessionId: string, afterSeq = 0, limit = 200): WireRecord[] {
    const file = path.join(this.wireDir, `${sessionId}.ndjson`);
    if (!fs.existsSync(file)) return [];
    const lines = fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean);
    const out: WireRecord[] = [];
    for (const line of lines) {
      try {
        const rec = JSON.parse(line) as WireRecord;
        if (rec.seq > afterSeq) {
          out.push(rec);
          if (out.length >= limit) break;
        }
      } catch {}
    }
    return out;
  }

  async closeAll() {
    this.revokePendingApprovals({}, "Project closing");
    for (const live of this.sessions.values()) {
      await live.transport.close().catch(() => {});
    }
    this.sessions.clear();
  }
}
