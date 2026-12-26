// The agents that this host knows, whether they work, and which models they offer: `harness.catalog.list`,
// `harness.profile.*`, `harness.diagnostics.list`, `harness.conformance.run`, `harness.live.probe` and `harness.models.*`.
// A conformance run tests the protocol, by default with a mock agent; only a live probe asks the real one. The sessions of
// the agents in a project are in harness.ts.
import os from "node:os";
import {
  ServiceError,
  validateCustomAcpProfile,
  type HarnessModelsResult,
  type HarnessProbeResult,
  type HarnessProfile,
  type HostConfig,
} from "../../../../packages/contracts/src/index.ts";
import {
  checkCredentialGrant,
  discoverHarnessModels,
  probeHarnessProfile,
  resolveCodexAccountKey,
  sameCommand,
  type KeychainBackend,
  type ModelHealthStore,
  type ProbeEnv,
  type ProfileStore,
} from "../../../../packages/harness/src/index.ts";
import { resolveMockAgentScript, runHarnessConformance } from "../../../../packages/harness-conformance/src/index.ts";
import type { HarnessDiagnosticsStore, HostConfigStore } from "../config.ts";
import type { ProjectHost, UnmappedHandlers } from "./shared.ts";

/** The last model catalog of each profile, by profile ID, and when it was asked for. */
export type ModelCache = Map<string, { fetchedAt: number; result: HarnessModelsResult }>;

export type ProfilesHost = ProjectHost<"harness"> & {
  profiles: Pick<ProfileStore, "list" | "get" | "register" | "remove">;
  /** Where the agents and their logins are looked for. */
  probeEnv: ProbeEnv;
  /** The names of the stored keys; empty when the keychain cannot be read. */
  getKeychainRefsSafe: () => Set<string>;
  /** Only for `harness.models.list`: the agent that is asked for its models gets the keys that the user granted. */
  keychain: KeychainBackend;
  config: Pick<HostConfigStore, "get" | "revokeCredentialGrant">;
  broadcastConfig: (cfg: HostConfig) => void;
  diagnostics: Pick<HarnessDiagnosticsStore, "evaluate" | "recordConformance" | "recordLive" | "invalidateProfile">;
  modelHealth: Pick<ModelHealthStore, "getSnapshot" | "invalidateProfile">;
  modelCache: Pick<ModelCache, "get" | "set" | "delete" | "entries">;
  /** The host stops: it ends the agents itself, so their failures say nothing about them. */
  isStopping: () => boolean;
};

const PROBE_TIMEOUT = "Live probe timed out (45s)";

export function profilesHandlers(host: ProfilesHost) {
  /** Adds whether a custom agent gets its keys. A built-in one needs no approval. */
  const withGrant = (prof: HarnessProfile, probe: HarnessProbeResult): HarnessProbeResult =>
    prof.builtin || prof.envRefs.length === 0
      ? probe
      : { ...probe, credentialGrant: checkCredentialGrant(prof, probe.executableDigest ?? null, host.config.get()) };

  /** Call this before the profile changes: if it fails, the approved profile must still be there and no other. */
  const endGrant = (profileId: string) => {
    const config = host.config.revokeCredentialGrant(profileId);
    if (config) host.broadcastConfig(config);
  };

  return {
    unmapped: {
      "harness.catalog.list": () => ({ profiles: host.profiles.list() }),
      "harness.profile.register": ({ p }) => {
        const next = validateCustomAcpProfile(p.profile ?? p);
        const before = host.profiles.get(next.id);
        // Without a profile the approval is left over from one that an older version has removed.
        if (!before || !sameCommand(before, next)) endGrant(next.id);
        return host.profiles.register(next);
      },
      "harness.profile.remove": ({ p }) => {
        const pid = String(p.profileId || "");
        if (!host.profiles.get(pid)?.builtin) endGrant(pid);
        const removed = host.profiles.remove(pid);
        if (removed) {
          // Another agent can get the same ID later.
          host.modelCache.delete(pid);
          host.modelHealth.invalidateProfile(pid);
          host.diagnostics.invalidateProfile(pid, "The agent was removed");
        }
        return { removed };
      },
      "harness.profile.probe": ({ p }) => {
        const checkVersion = p.checkVersion !== false;
        const keychainRefs = host.getKeychainRefsSafe();
        if (p.profileId) {
          const prof = host.profiles.get(String(p.profileId));
          if (!prof) throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown profile: " + p.profileId);
          return withGrant(prof, probeHarnessProfile(prof, { ...host.probeEnv, keychainRefs, checkVersion }));
        }
        return {
          results: host.profiles
            .list()
            .map(prof => withGrant(prof, probeHarnessProfile(prof, { ...host.probeEnv, keychainRefs, checkVersion }))),
        };
      },
      "harness.diagnostics.list": () => {
        const keychainRefs = host.getKeychainRefsSafe();
        const homeDir = host.probeEnv.homeDir ?? os.homedir();
        const byProfile: Record<string, unknown> = {};
        for (const prof of host.profiles.list()) {
          const probe = probeHarnessProfile(prof, { ...host.probeEnv, keychainRefs, checkVersion: false });
          const accountKey = prof.id === "codex" ? resolveCodexAccountKey(homeDir) : "default";
          byProfile[prof.id] = host.diagnostics.evaluate(prof.id, {
            cliVersion: probe.cliVersion,
            executableDigest: probe.executableDigest ?? null,
            accountKey,
          });
        }
        return { diagnostics: byProfile };
      },
      "harness.conformance.run": async ({ p }) => {
        const pid = String(p.profileId || "");
        const prof = host.profiles.get(pid);
        if (!prof) throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown profile: " + pid);
        const keychainRefs = host.getKeychainRefsSafe();
        const probe = probeHarnessProfile(prof, { ...host.probeEnv, keychainRefs, checkVersion: true });
        const homeDir = host.probeEnv.homeDir ?? os.homedir();
        const accountKey = prof.id === "codex" ? resolveCodexAccountKey(homeDir) : "default";

        // Deterministic protocol conformance suite against the profile's transport adapter
        // (distinct from liveVerified).
        const useProfileExec = Boolean(p.useProfileExecutable) && !prof.builtin;
        const mockKind: "acp" | "codex" = prof.transport === "codex-app-server" ? "codex" : "acp";
        const conformanceProfile = useProfileExec
          ? prof
          : {
              ...prof,
              executable: process.execPath,
              nativeBinary: undefined,
              fallbackExecutable: undefined,
              fallbackArguments: undefined,
              fallbackTransport: undefined,
              transport: (prof.transport === "codex-app-server" ? "codex-app-server" : "acp") as
                "acp" | "codex-app-server",
              arguments: [resolveMockAgentScript(mockKind)],
              envRefs: ["TEST_HARNESS_SECRET"],
            };
        const timeoutMs =
          typeof p.timeoutMs === "number" && p.timeoutMs >= 1000 ? Math.min(p.timeoutMs, 60_000) : 30_000;
        let suiteTimer: NodeJS.Timeout | undefined;
        const report = await Promise.race([
          runHarnessConformance(conformanceProfile),
          new Promise<never>((_, rej) => {
            suiteTimer = setTimeout(
              () =>
                rej(
                  new ServiceError(
                    "HARNESS_UNAVAILABLE",
                    `Conformance suite timed out after ${Math.round(timeoutMs / 1000)}s`,
                  ),
                ),
              timeoutMs,
            );
          }),
        ]).finally(() => clearTimeout(suiteTimer)); // Without this the process stays alive until the timeout.
        const record = host.diagnostics.recordConformance({
          profileId: prof.id,
          cliVersion: probe.cliVersion,
          executablePath: probe.cliPath,
          executableDigest: probe.executableDigest ?? null,
          transport: probe.effectiveTransport,
          accountKey,
          passed: report.passed,
          checks: report.checks,
        });
        return { report, diagnostic: record };
      },
      "harness.live.probe": async ({ conn, p, projectId }) => {
        const pid = String(p.profileId || "");
        const prof = host.profiles.get(pid);
        if (!prof) throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown profile: " + pid);
        const rt = host.requireProject(projectId);
        const keychainRefs = host.getKeychainRefsSafe();
        const probe = probeHarnessProfile(prof, { ...host.probeEnv, keychainRefs, checkVersion: true });
        const homeDir = host.probeEnv.homeDir ?? os.homedir();
        const accountKey = prof.id === "codex" ? resolveCodexAccountKey(homeDir) : "default";
        const modelPin = typeof p.model === "string" && p.model.trim() ? p.model.trim() : null;
        /** Records nothing when the host ended the probe itself, or when the agent was removed or replaced meanwhile. */
        const record = (verified: boolean, model: string | null, error: string | null) =>
          host.isStopping() || host.profiles.get(pid) !== prof
            ? null
            : host.diagnostics.recordLive({
                profileId: prof.id,
                cliVersion: probe.cliVersion,
                executablePath: probe.cliPath,
                executableDigest: probe.executableDigest ?? null,
                transport: probe.effectiveTransport,
                accountKey,
                verified,
                model,
                error,
              });
        const sess = await rt.harness.startSession({
          profileId: prof.id,
          model: modelPin,
          permissionMode: "supervised",
          ownerClientId: conn.clientId,
          allowUnverifiedAuth: !prof.builtin && probe.authStatus === "unknown",
        });
        try {
          let probeTimer: NodeJS.Timeout | undefined;
          const timedOut = new Error(PROBE_TIMEOUT);
          const turn = await Promise.race([
            rt.harness.sendTurn({
              sessionId: sess.sessionId,
              prompt: "ADEPT live probe: reply with OK only.",
              ...(modelPin ? { pinnedModel: modelPin } : {}),
              ownerClientId: conn.clientId,
              awaitCompletion: true,
            }),
            new Promise<never>((_, rej) => {
              probeTimer = setTimeout(() => rej(timedOut), 45_000);
            }),
          ])
            .catch(err => {
              // The agent was asked and gave no answer: an earlier "verified" is no longer true.
              if (err === timedOut) record(false, sess.resolvedModel ?? null, PROBE_TIMEOUT);
              throw err;
            })
            .finally(() => clearTimeout(probeTimer)); // Without this the process stays alive until the timeout.
          // With awaitCompletion the turn has finished; sendTurn returns the "running" shape only without it.
          if (!("outcome" in turn)) throw new ServiceError("HARNESS_UNAVAILABLE", "Live probe turn did not finish");
          const verified = turn.outcome === "completed" && String(turn.text || "").trim().length > 0;
          const resolvedModel = turn.resolvedModel ?? sess.resolvedModel ?? turn.effectiveModel ?? null;
          return {
            verified,
            outcome: turn.outcome,
            resolvedModel,
            modelSelectionVerified: Boolean(turn.modelSelectionVerified),
            diagnostic: record(verified, resolvedModel, turn.error ?? null),
          };
        } finally {
          // By now the outcome is recorded, whatever happens to the agent. At the time limit its turn still runs.
          await rt.harness.closeSession(sess.sessionId).catch((err: Error) => {
            console.error("The session of a live probe could not be closed: " + err.message);
          });
        }
      },
      "harness.models.resetHealth": ({ p }) => {
        const pid = String(p.profileId || "");
        if (!pid) throw new ServiceError("INVALID_REQUEST", "profileId is required");
        host.modelHealth.invalidateProfile(pid);
        host.modelCache.delete(pid);
        return { reset: true, profileId: pid };
      },
      "harness.models.list": async ({ p }) => {
        const refresh = Boolean(p.refresh);
        const SUCCESS_TTL_MS = 5 * 60 * 1000;
        const FAILURE_TTL_MS = 15 * 1000;
        const now = Date.now();
        const homeDir = host.probeEnv.homeDir ?? os.homedir();
        if (p.profileId) {
          const pid = String(p.profileId);
          const prof = host.profiles.get(pid);
          if (!prof) throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown profile: " + pid);
          const accountKey = prof.id === "codex" ? resolveCodexAccountKey(homeDir) : "default";
          const healthSnap = host.modelHealth.getSnapshot(prof.id, accountKey, now);
          const cached = host.modelCache.get(pid);
          const cachedIsSuccess =
            cached &&
            (cached.result?.status === "live" || cached.result?.status === "cache") &&
            (cached.result?.models?.length ?? 0) > 1;
          const activeTtl = cachedIsSuccess ? SUCCESS_TTL_MS : FAILURE_TTL_MS;
          const enrichCached = (base: Awaited<ReturnType<typeof discoverHarnessModels>>) => {
            const unavailSet = new Set(healthSnap.unavailableModels.map(u => u.id));
            const resolvedDefault =
              healthSnap.lastVerifiedModel && !unavailSet.has(healthSnap.lastVerifiedModel)
                ? healthSnap.lastVerifiedModel
                : base.configuredDefaultModel && !unavailSet.has(base.configuredDefaultModel)
                  ? base.configuredDefaultModel
                  : undefined;
            const unavailCfg = base.configuredDefaultModel
              ? healthSnap.unavailableModels.find(u => u.id === base.configuredDefaultModel)
              : undefined;
            const matchedLabel = resolvedDefault
              ? (base.models ?? []).find(m => m.id === resolvedDefault)?.label || resolvedDefault
              : undefined;
            return {
              ...base,
              models: (base.models ?? []).map(m =>
                m.id === ""
                  ? {
                      ...m,
                      label: matchedLabel ? `${prof.name} Default (${matchedLabel})` : `${prof.name} Default`,
                    }
                  : m,
              ),
              ...(resolvedDefault ? { resolvedDefaultModel: resolvedDefault } : { resolvedDefaultModel: undefined }),
              verifiedModels: healthSnap.verifiedModels,
              unavailableModels: healthSnap.unavailableModels,
              ...(unavailCfg ? { defaultModelWarning: `${unavailCfg.id}: ${unavailCfg.reason}` } : {}),
            };
          };
          if (!refresh && cached && now - cached.fetchedAt < activeTtl) {
            return enrichCached(cached.result);
          }
          const res = await discoverHarnessModels(prof, host.probeEnv, process.cwd(), healthSnap, {
            keychain: host.keychain,
            policy: host.config.get(),
            ...(typeof p.timeoutMs === "number" ? { timeoutMs: p.timeoutMs } : {}),
          });
          // Preserve last known good catalog when a refresh times out or degrades to default_only
          if (
            cachedIsSuccess &&
            (res.status === "timeout" || res.status === "default_only") &&
            res.models.length <= 1
          ) {
            return enrichCached({
              ...cached!.result,
              status: res.status,
              ...(res.message ? { message: res.message } : {}),
            });
          }
          // The profile may have been removed, or replaced, while its agent was asked.
          if (host.profiles.get(pid) === prof) host.modelCache.set(pid, { fetchedAt: now, result: res });
          return res;
        }
        const byProfile: Record<string, unknown> = {};
        for (const [k, v] of host.modelCache.entries()) byProfile[k] = v.result;
        return { byProfile };
      },
    } satisfies UnmappedHandlers,
  };
}
