import * as fs from "node:fs";
import path from "node:path";
import {
  defaultHostConfig,
  hostConfigSchema,
  PERMISSION_RANK,
  ServiceError,
  type HarnessDiagnosticRecord,
  type HostConfig,
  type HostConfigProblem,
  type PermissionMode,
  type ProfileCredentialGrant,
  type ProfileModelDefault,
} from "../../../packages/contracts/src/index.ts";

export type HostConfigPatch = {
  reviewerHarness?: string;
  reviewerModelPin?: string | null;
  defaultPermissionMode?: "supervised" | "auto-edit" | "auto";
  maxPermissionCeiling?: PermissionMode;
  requirePlanGateForMutating?: boolean;
  allowFallbackToVerifiedModel?: boolean;
  preferredHarness?: string;
  profileModelDefaults?: Record<string, ProfileModelDefault>;
  profileCredentialGrants?: Record<string, ProfileCredentialGrant>;
  languages?: Partial<HostConfig["languages"]>;
};

/** Replaces the file or, when it throws, leaves the old one as it was. */
export function writeAtomicJson(filePath: string, data: unknown) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const fd = fs.openSync(tmp, "w", 0o600);
  try {
    try {
      fs.writeFileSync(fd, JSON.stringify(data, null, 2) + "\n", "utf8");
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, filePath);
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // The caller needs the first error; the file that stays is never read.
    }
    throw error;
  }
}

/** Renames a file that cannot be used, so that the next save does not overwrite it. Returns the new path. */
export function moveInvalidAside(filePath: string, at = new Date().toISOString()): string {
  const kept = `${filePath}.invalid-${at.replace(/[:.]/g, "-")}`;
  fs.renameSync(filePath, kept);
  return kept;
}

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "unknown error";

/**
 * Host-persisted configuration store with optimistic revision control (`expectedRevision`)
 * and trusted-local enforcement for security-sensitive policy elevations.
 *
 * Without a usable file the host runs with the defaults (supervised). An invalid file is kept as
 * `host-config.json.invalid-<timestamp>`.
 */
export class HostConfigStore {
  private readonly filePath: string;
  private config: HostConfig;
  private loadProblem: HostConfigProblem | null = null;

  constructor(hostDir: string) {
    this.filePath = path.join(path.resolve(hostDir), "host-config.json");
    this.config = this.load();
  }

  get path(): string {
    return this.filePath;
  }

  /** Why the file on disk was not used at the start; null when it was, or when there is none. */
  get problem(): HostConfigProblem | null {
    return this.loadProblem;
  }

  private load(): HostConfig {
    let raw: string;
    try {
      raw = fs.readFileSync(this.filePath, "utf8");
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT") this.loadProblem = { kind: "unreadable", file: this.filePath, error: code };
      return defaultHostConfig();
    }
    try {
      const parsed = hostConfigSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
    } catch {
      // Not JSON: invalid too.
    }
    try {
      this.loadProblem = { kind: "moved", file: moveInvalidAside(this.filePath) };
    } catch (error) {
      this.loadProblem = { kind: "unmovable", file: this.filePath, error: errorCode(error) };
    }
    return defaultHostConfig();
  }

  /** Saves first: a config that could not be saved must not apply in memory, where the host reads its policy. */
  private replace(next: HostConfig) {
    const problem = this.loadProblem;
    if (problem && problem.kind !== "moved") {
      const what = problem.kind === "unreadable" ? "could not be read" : "is invalid and could not be moved aside";
      throw new ServiceError(
        "SERVICE_ERROR",
        `The settings were not saved, so that the file on disk is not overwritten. ${problem.file} ${what}: ${problem.error}. Repair or remove it and restart the host.`,
      );
    }
    writeAtomicJson(this.filePath, next);
    this.config = next;
  }

  get(): HostConfig {
    return structuredClone(this.config);
  }

  update(
    patch: HostConfigPatch,
    opts: { expectedRevision?: number; trustedLocal?: boolean } = {},
  ): { config: HostConfig; ceilingLowered: boolean; previousCeiling: PermissionMode } {
    if (opts.expectedRevision !== undefined && opts.expectedRevision !== this.config.meta.revision) {
      throw new ServiceError(
        "CONFIG_CONFLICT",
        `Config revision conflict: expected ${opts.expectedRevision}, current is ${this.config.meta.revision}`,
        { currentRevision: this.config.meta.revision, config: this.get() },
      );
    }

    // The patch comes from a client: its type leaves "full" out, but a request can still send it.
    const requested: { defaultPermissionMode?: unknown } = patch;
    if (requested.defaultPermissionMode === "full") {
      throw new ServiceError(
        "INVALID_REQUEST",
        "Permission mode 'full' cannot be set as defaultPermissionMode; use per-session explicit elevation only",
      );
    }

    const prevCeiling = this.config.maxPermissionCeiling;
    const nextCeiling = patch.maxPermissionCeiling ?? prevCeiling;

    // P0-2: Raising maxPermissionCeiling or modifying profileCredentialGrants requires trusted local channel
    if (PERMISSION_RANK[nextCeiling] > PERMISSION_RANK[prevCeiling] && !opts.trustedLocal) {
      throw new ServiceError(
        "UNAUTHORIZED",
        "Raising maxPermissionCeiling requires trusted local confirmation (Desktop IPC or CLI)",
      );
    }
    if (patch.profileCredentialGrants !== undefined && !opts.trustedLocal) {
      throw new ServiceError(
        "UNAUTHORIZED",
        "Modifying profileCredentialGrants requires trusted local confirmation (Desktop IPC or CLI)",
      );
    }

    let nextDefault = patch.defaultPermissionMode ?? this.config.defaultPermissionMode;
    if (PERMISSION_RANK[nextDefault] > PERMISSION_RANK[nextCeiling]) {
      if (patch.defaultPermissionMode !== undefined && patch.maxPermissionCeiling === undefined) {
        throw new ServiceError(
          "SANDBOX_DENIED",
          `defaultPermissionMode '${nextDefault}' exceeds maxPermissionCeiling '${nextCeiling}'`,
        );
      }
      // Clamp defaultPermissionMode down automatically when ceiling is lowered
      nextDefault = nextCeiling === "full" ? "auto" : nextCeiling;
    }

    const merged: HostConfig = {
      ...this.config,
      ...(patch.reviewerHarness !== undefined ? { reviewerHarness: patch.reviewerHarness } : {}),
      ...(patch.reviewerModelPin !== undefined ? { reviewerModelPin: patch.reviewerModelPin } : {}),
      defaultPermissionMode: nextDefault,
      maxPermissionCeiling: nextCeiling,
      ...(patch.requirePlanGateForMutating !== undefined
        ? { requirePlanGateForMutating: patch.requirePlanGateForMutating }
        : {}),
      ...(patch.allowFallbackToVerifiedModel !== undefined
        ? { allowFallbackToVerifiedModel: patch.allowFallbackToVerifiedModel }
        : {}),
      ...(patch.preferredHarness !== undefined ? { preferredHarness: patch.preferredHarness } : {}),
      ...(patch.profileModelDefaults !== undefined
        ? {
            profileModelDefaults: {
              ...this.config.profileModelDefaults,
              ...patch.profileModelDefaults,
            },
          }
        : {}),
      ...(patch.profileCredentialGrants !== undefined
        ? {
            profileCredentialGrants: {
              ...this.config.profileCredentialGrants,
              ...patch.profileCredentialGrants,
            },
          }
        : {}),
      ...(patch.languages !== undefined
        ? {
            languages: {
              ...this.config.languages,
              ...patch.languages,
            },
          }
        : {}),
      meta: {
        ...this.config.meta,
        revision: this.config.meta.revision + 1,
        updatedAt: new Date().toISOString(),
      },
    };

    const parsed = hostConfigSchema.safeParse(merged);
    if (!parsed.success) {
      throw new ServiceError("INVALID_REQUEST", "Invalid host configuration patch", parsed.error.issues);
    }
    this.replace(parsed.data);
    return {
      config: this.get(),
      ceilingLowered: PERMISSION_RANK[nextCeiling] < PERMISSION_RANK[prevCeiling],
      previousCeiling: prevCeiling,
    };
  }

  /**
   * Ends the approval of the keys of a profile; null when there was none. `update` only adds approvals or replaces them,
   * and only for a trusted client. This one takes away, so every client that may change the profile may cause it.
   */
  revokeCredentialGrant(profileId: string): HostConfig | null {
    if (!Object.hasOwn(this.config.profileCredentialGrants, profileId)) return null;
    const { [profileId]: _ended, ...profileCredentialGrants } = this.config.profileCredentialGrants;
    this.replace({
      ...this.config,
      profileCredentialGrants,
      meta: { ...this.config.meta, revision: this.config.meta.revision + 1, updatedAt: new Date().toISOString() },
    });
    return this.get();
  }

  migrateFromLocalStorage(payload: {
    reviewerHarness?: string;
    reviewerModelPin?: string | null;
    languages?: Partial<HostConfig["languages"]>;
  }): { migrated: boolean; config: HostConfig } {
    if (this.config.meta.migratedFromLocalStorageAt) {
      return { migrated: false, config: this.get() };
    }
    const now = new Date().toISOString();
    const next: HostConfig = {
      ...this.config,
      ...(typeof payload.reviewerHarness === "string" && payload.reviewerHarness.trim()
        ? { reviewerHarness: payload.reviewerHarness.trim() }
        : {}),
      ...(payload.reviewerModelPin !== undefined
        ? {
            reviewerModelPin:
              typeof payload.reviewerModelPin === "string" && payload.reviewerModelPin.trim()
                ? payload.reviewerModelPin.trim()
                : null,
          }
        : {}),
      ...(payload.languages
        ? {
            languages: {
              ...this.config.languages,
              ...(payload.languages.ui === "en" || payload.languages.ui === "ru" ? { ui: payload.languages.ui } : {}),
              ...(payload.languages.agent === "en" || payload.languages.agent === "ru"
                ? { agent: payload.languages.agent }
                : {}),
              ...(payload.languages.manuscript === "en" || payload.languages.manuscript === "ru"
                ? { manuscript: payload.languages.manuscript }
                : {}),
            },
          }
        : {}),
      meta: {
        ...this.config.meta,
        revision: this.config.meta.revision + 1,
        updatedAt: now,
        migratedFromLocalStorageAt: now,
      },
    };
    const parsed = hostConfigSchema.safeParse(next);
    if (!parsed.success) {
      throw new ServiceError("INVALID_REQUEST", "Invalid localStorage migration payload", parsed.error.issues);
    }
    this.replace(parsed.data);
    return { migrated: true, config: this.get() };
  }
}

/**
 * Host-persisted harness diagnostics (conformancePassed & liveVerified) with automatic
 * staleness detection when CLI version, executable digest, or credentials change.
 */
export class HarnessDiagnosticsStore {
  private readonly filePath: string;
  private records: Record<string, HarnessDiagnosticRecord> = {};

  constructor(hostDir: string) {
    this.filePath = path.join(path.resolve(hostDir), "harness-diagnostics.json");
    this.load();
  }

  private load() {
    if (!fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (parsed && typeof parsed.records === "object" && parsed.records) {
        this.records = parsed.records;
      }
    } catch {
      this.records = {};
    }
  }

  private save() {
    try {
      writeAtomicJson(this.filePath, { schema: 1, records: this.records });
    } catch {
      // Diagnostics are advisory: the records stay in memory and the next record tries the save again.
    }
  }

  recordConformance(entry: {
    profileId: string;
    cliVersion: string | null;
    executablePath: string | null;
    executableDigest: string | null;
    transport: string | null;
    accountKey: string;
    passed: boolean;
    checks: Array<{ check: string; passed: boolean; detail: string }>;
  }): HarnessDiagnosticRecord {
    const prev = this.records[entry.profileId];
    const rec: HarnessDiagnosticRecord = {
      ...(prev ?? {}),
      profileId: entry.profileId,
      cliVersion: entry.cliVersion,
      executablePath: entry.executablePath,
      executableDigest: entry.executableDigest,
      transport: entry.transport,
      accountKey: entry.accountKey,
      conformancePassed: entry.passed,
      conformanceChecks: entry.checks,
      conformanceAt: new Date().toISOString(),
      stale: false,
      staleReason: undefined,
    };
    this.records[entry.profileId] = rec;
    this.save();
    return { ...rec };
  }

  recordLive(entry: {
    profileId: string;
    cliVersion: string | null;
    executablePath: string | null;
    executableDigest: string | null;
    transport: string | null;
    accountKey: string;
    verified: boolean;
    model: string | null;
    error?: string | null;
  }): HarnessDiagnosticRecord {
    const prev = this.records[entry.profileId];
    const rec: HarnessDiagnosticRecord = {
      ...(prev ?? {}),
      profileId: entry.profileId,
      cliVersion: entry.cliVersion,
      executablePath: entry.executablePath,
      executableDigest: entry.executableDigest,
      transport: entry.transport,
      accountKey: entry.accountKey,
      liveVerified: entry.verified,
      liveModel: entry.model,
      liveError: entry.error ?? null,
      liveAt: new Date().toISOString(),
      stale: false,
      staleReason: undefined,
    };
    this.records[entry.profileId] = rec;
    this.save();
    return { ...rec };
  }

  recordLiveTurn(entry: {
    profileId: string;
    cliVersion: string | null;
    executablePath: string | null;
    executableDigest: string | null;
    transport: string | null;
    accountKey: string;
    model: string | null;
  }): HarnessDiagnosticRecord {
    const prev = this.records[entry.profileId];
    const rec: HarnessDiagnosticRecord = {
      ...(prev ?? {}),
      profileId: entry.profileId,
      cliVersion: entry.cliVersion ?? prev?.cliVersion ?? null,
      executablePath: entry.executablePath ?? prev?.executablePath ?? null,
      executableDigest: entry.executableDigest ?? prev?.executableDigest ?? null,
      transport: entry.transport ?? prev?.transport ?? null,
      accountKey: entry.accountKey,
      lastLiveTurnAt: new Date().toISOString(),
      lastLiveTurnModel: entry.model,
    };
    this.records[entry.profileId] = rec;
    this.save();
    return { ...rec };
  }

  invalidateProfile(profileId: string, reason: string) {
    const rec = this.records[profileId];
    if (!rec) return;
    rec.stale = true;
    rec.staleReason = reason;
    this.save();
  }

  evaluate(
    profileId: string,
    live: { cliVersion: string | null; executableDigest: string | null; accountKey: string },
  ): HarnessDiagnosticRecord | null {
    const rec = this.records[profileId];
    if (!rec) return null;
    let stale = Boolean(rec.stale);
    let staleReason = rec.staleReason;
    if (!stale && rec.cliVersion && live.cliVersion && rec.cliVersion !== live.cliVersion) {
      stale = true;
      staleReason = `CLI version changed (${rec.cliVersion} -> ${live.cliVersion})`;
    } else if (
      !stale &&
      rec.executableDigest &&
      live.executableDigest &&
      rec.executableDigest !== live.executableDigest
    ) {
      stale = true;
      staleReason = "Harness executable changed";
    } else if (!stale && rec.accountKey && live.accountKey && rec.accountKey !== live.accountKey) {
      stale = true;
      staleReason = "Account or credentials changed";
    }
    return { ...rec, stale, ...(staleReason ? { staleReason } : {}) };
  }

  listAll(): Record<string, HarnessDiagnosticRecord> {
    return structuredClone(this.records);
  }
}
