// The host config with the permission policy, and the keys of the agents in the OS keychain: `host.config.*`, `keychain.*`.
import type {
  AuthSourceKind,
  HostConfig,
  KeychainRefStatus,
  KeychainStatus,
} from "../../../../packages/contracts/src/index.ts";
import type {
  HarnessManager,
  KeychainBackend,
  ModelHealthStore,
  ProbeEnv,
  ProfileStore,
} from "../../../../packages/harness/src/index.ts";
import type { HarnessDiagnosticsStore, HostConfigStore } from "../config.ts";
import { subscribeAfterAnswer, type RpcHandlers } from "./shared.ts";

export type SettingsHost = {
  config: Pick<HostConfigStore, "get" | "problem" | "update" | "migrateFromLocalStorage">;
  /** Without `get`: nothing here can read a secret back. */
  keychain: Pick<KeychainBackend, "probe" | "listRefs" | "set" | "delete">;
  probeEnv: Pick<ProbeEnv, "env">;
  profiles: Pick<ProfileStore, "list">;
  /** What is known about a profile and is dropped when one of its keys changes. */
  modelCache: { delete: (profileId: string) => boolean };
  modelHealth: Pick<ModelHealthStore, "invalidateProfile">;
  diagnostics: Pick<HarnessDiagnosticsStore, "invalidateProfile">;
  /** The open projects, for a permission ceiling that was lowered. */
  projects: { values: () => Iterable<{ harness: Pick<HarnessManager, "onPolicyCeilingChanged"> }> };
  configSubs: Pick<Map<string, (cfg: HostConfig) => void>, "set" | "has" | "delete">;
  broadcastConfig: (cfg: HostConfig) => void;
  broadcastInbox: () => void;
};

export function settingsHandlers(host: SettingsHost) {
  function invalidateProfilesForEnvRef(envRef: string) {
    for (const prof of host.profiles.list()) {
      if (prof.envRefs.includes(envRef)) {
        host.modelCache.delete(prof.id);
        host.modelHealth.invalidateProfile(prof.id);
        host.diagnostics.invalidateProfile(prof.id, `Credential ${envRef} changed`);
      }
    }
  }

  function buildKeychainStatus(): KeychainStatus {
    const probe = host.keychain.probe();
    const storedRefs = new Set<string>();
    if (probe.available) {
      try {
        for (const r of host.keychain.listRefs()) storedRefs.add(r);
      } catch {
        // An unreadable keychain lists no stored keys: the status then shows the keys as missing.
      }
    }
    const env = host.probeEnv.env ?? process.env;
    const refToProfiles = new Map<string, string[]>();
    for (const prof of host.profiles.list()) {
      for (const ref of prof.envRefs) {
        const list = refToProfiles.get(ref) ?? [];
        list.push(prof.id);
        refToProfiles.set(ref, list);
      }
    }
    for (const ref of storedRefs) {
      if (!refToProfiles.has(ref)) refToProfiles.set(ref, []);
    }
    const refs: KeychainRefStatus[] = [...refToProfiles.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([envRef, assignedProfiles]) => {
        const inKeychain = storedRefs.has(envRef);
        const inEnv = typeof env[envRef] === "string" && env[envRef]!.trim().length > 0;
        const activeSource: AuthSourceKind = inKeychain ? "keychain" : inEnv ? "env" : "none";
        return { envRef, inKeychain, inEnv, activeSource, assignedProfiles };
      });
    return {
      available: probe.available,
      backend: probe.backend,
      ...(probe.reason ? { reason: probe.reason } : {}),
      refs,
    };
  }

  return {
    mapped: {
      "host.config.get": () => host.config.get(),
      "host.config.update": ({ patch, expectedRevision }, { conn }) => {
        // update() checks the merged config against hostConfigSchema and refuses "full" as the default.
        const result = host.config.update(patch, {
          expectedRevision: expectedRevision ?? undefined,
          trustedLocal: conn.transport === "ipc",
        });
        if (result.ceilingLowered) {
          let anyRevoked = false;
          for (const rt of host.projects.values()) {
            const res = rt.harness.onPolicyCeilingChanged(result.config.maxPermissionCeiling);
            if (res.revokedApprovals.length > 0) anyRevoked = true;
          }
          if (anyRevoked) host.broadcastInbox();
        }
        host.broadcastConfig(result.config);
        return result.config;
      },
      "host.config.migrateLocalStorage": params => {
        const { reviewerHarness, reviewerModelPin, uiLang, agentLang, manuscriptLang } = params;
        const res = host.config.migrateFromLocalStorage({
          reviewerHarness,
          reviewerModelPin,
          languages: { ui: uiLang, agent: agentLang, manuscript: manuscriptLang, ...params.languages },
        });
        if (res.migrated) {
          host.broadcastConfig(res.config);
        }
        return res;
      },
      "host.config.subscribe": (_params, { conn }) => {
        const config = host.config.get();
        const configProblem = host.config.problem;
        let seq = 0;
        const streamId = subscribeAfterAnswer(conn, host.configSubs, (payload: HostConfig) => ({
          topic: "host.config.changed",
          seq: ++seq,
          payload,
        }));
        return {
          streamId,
          config,
          ...(configProblem ? { configProblem } : {}),
        };
      },
      "host.config.unsubscribe": ({ streamId }, { conn }) => {
        const fn = streamId ? conn.cleanups.get(streamId) : undefined;
        if (streamId && fn) {
          fn();
          conn.cleanups.delete(streamId);
        }
        return { unsubscribed: Boolean(fn) };
      },
      "keychain.status": () => buildKeychainStatus(),
      "keychain.setLocal": ({ envRef, value }) => {
        host.keychain.set(envRef, value);
        invalidateProfilesForEnvRef(envRef);
        return { saved: true, envRef, status: buildKeychainStatus() };
      },
      "keychain.deleteLocal": ({ envRef }) => {
        const deleted = host.keychain.delete(envRef);
        invalidateProfilesForEnvRef(envRef);
        const env = host.probeEnv.env ?? process.env;
        const inEnv = typeof env[envRef] === "string" && env[envRef]!.trim().length > 0;
        const fallbackWarning = inEnv
          ? `Environment variable ${envRef} is still set in your shell and will be used as fallback.`
          : null;
        return { deleted, envRef, fallbackWarning, status: buildKeychainStatus() };
      },
    } satisfies Partial<RpcHandlers>,
  };
}
