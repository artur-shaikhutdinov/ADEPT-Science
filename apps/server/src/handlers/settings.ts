// The host config with the permission policy, and the keys of the agents in the OS keychain: `host.config.*`, `keychain.*`.
import { randomUUID } from "node:crypto";
import {
  ServiceError,
  type AuthSourceKind,
  type HostConfig,
  type HostConfigSubscribeResult,
  type KeychainRefStatus,
  type KeychainStatus,
} from "../../../../packages/contracts/src/index.ts";
import {
  validateEnvRef,
  type HarnessManager,
  type KeychainBackend,
  type ModelHealthStore,
  type ProbeEnv,
  type ProfileStore,
} from "../../../../packages/harness/src/index.ts";
import type { HarnessDiagnosticsStore, HostConfigPatch, HostConfigStore } from "../config.ts";
import { forwardParams } from "../rpc-params.ts";
import type { UnmappedHandlers } from "./shared.ts";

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
  configSubs: Pick<Map<string, (cfg: HostConfig) => void>, "set" | "delete">;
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
    unmapped: {
      "host.config.get": () => host.config.get(),
      "host.config.update": ({ conn, p }) => {
        // update() checks the merged config against hostConfigSchema and refuses "full" as the default.
        const patch = forwardParams<HostConfigPatch>(p.patch ?? p);
        const expectedRevision = typeof p.expectedRevision === "number" ? p.expectedRevision : undefined;
        const result = host.config.update(patch, {
          expectedRevision,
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
      "host.config.migrateLocalStorage": ({ p }) => {
        const languages: Partial<HostConfig["languages"]> = {
          ...(p.uiLang === "en" || p.uiLang === "ru" ? { ui: p.uiLang } : {}),
          ...(p.agentLang === "en" || p.agentLang === "ru" ? { agent: p.agentLang } : {}),
          ...(p.manuscriptLang === "en" || p.manuscriptLang === "ru" ? { manuscript: p.manuscriptLang } : {}),
          ...(p.languages && typeof p.languages === "object" ? p.languages : {}),
        };
        const res = host.config.migrateFromLocalStorage({
          ...(typeof p.reviewerHarness === "string" ? { reviewerHarness: p.reviewerHarness } : {}),
          ...(typeof p.reviewerModelPin === "string" || p.reviewerModelPin === null
            ? { reviewerModelPin: p.reviewerModelPin }
            : {}),
          ...(Object.keys(languages).length > 0 ? { languages } : {}),
        });
        if (res.migrated) {
          host.broadcastConfig(res.config);
        }
        return res;
      },
      "host.config.subscribe": ({ conn }) => {
        const streamId = randomUUID();
        let seq = 0;
        const listener = (cfg: HostConfig) => {
          conn.send({
            kind: "evt",
            streamId,
            topic: "host.config.changed",
            seq: ++seq,
            payload: cfg,
          });
        };
        host.configSubs.set(streamId, listener);
        conn.cleanups.set(streamId, () => host.configSubs.delete(streamId));
        const configProblem = host.config.problem;
        return {
          streamId,
          config: host.config.get(),
          ...(configProblem ? { configProblem } : {}),
        } satisfies HostConfigSubscribeResult;
      },
      "host.config.unsubscribe": ({ conn, p }) => {
        const streamId = String(p.streamId || "");
        const fn = conn.cleanups.get(streamId);
        if (fn) {
          fn();
          conn.cleanups.delete(streamId);
        }
        return { unsubscribed: Boolean(fn) };
      },
      "keychain.status": () => buildKeychainStatus(),
      "keychain.setLocal": ({ conn, p }) => {
        if (conn.transport !== "ipc") {
          throw new ServiceError(
            "UNAUTHORIZED",
            "Secret values cannot be written over WebSocket; use the desktop app or 'adept secret set <ENV_REF>'",
          );
        }
        const envRef = validateEnvRef(String(p.envRef || ""));
        const value = typeof p.value === "string" ? p.value : "";
        if (!value.trim()) {
          throw new ServiceError("INVALID_REQUEST", "Secret value must be non-empty");
        }
        host.keychain.set(envRef, value);
        invalidateProfilesForEnvRef(envRef);
        return { saved: true, envRef, status: buildKeychainStatus() };
      },
      "keychain.deleteLocal": ({ conn, p }) => {
        if (conn.transport !== "ipc") {
          throw new ServiceError(
            "UNAUTHORIZED",
            "Secrets cannot be deleted over WebSocket; use the desktop app or 'adept secret delete <ENV_REF>'",
          );
        }
        const envRef = validateEnvRef(String(p.envRef || ""));
        const deleted = host.keychain.delete(envRef);
        invalidateProfilesForEnvRef(envRef);
        const env = host.probeEnv.env ?? process.env;
        const inEnv = typeof env[envRef] === "string" && env[envRef]!.trim().length > 0;
        const fallbackWarning = inEnv
          ? `Environment variable ${envRef} is still set in your shell and will be used as fallback.`
          : null;
        return { deleted, envRef, fallbackWarning, status: buildKeychainStatus() };
      },
    } satisfies UnmappedHandlers,
  };
}
