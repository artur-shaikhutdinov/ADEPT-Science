import * as fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import type { UnavailableModelEntry } from "../../contracts/src/index.ts";
import { field } from "./json-field.ts";

export type ModelHealthBucket = {
  lastVerifiedModel: string | null;
  verifiedModels: string[];
  unavailable: Record<string, UnavailableModelEntry>;
};

export type ModelHealthSnapshot = {
  lastVerifiedModel: string | null;
  verifiedModels: string[];
  unavailableModels: UnavailableModelEntry[];
};

const DEFAULT_UNAVAILABLE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

/**
 * Computes a non-secret account key for Codex from ~/.codex/auth.json (without exposing tokens).
 * The file is Codex's own, so its fields are read without validation: `auth_mode` (or `authMode`), and the first of
 * `tokens.account_id`, `account_id`, `user.email` and `email` that is set.
 */
export function resolveCodexAccountKey(homeDir: string): string {
  const authPath = path.join(homeDir, ".codex", "auth.json");
  try {
    if (fs.existsSync(authPath)) {
      const raw: unknown = JSON.parse(fs.readFileSync(authPath, "utf8"));
      const mode = String(field(raw, "auth_mode") || field(raw, "authMode") || "default");
      const sub = String(
        field(raw, "tokens", "account_id") ||
          field(raw, "account_id") ||
          field(raw, "user", "email") ||
          field(raw, "email") ||
          mode,
      );
      const digest = createHash("sha256").update(`${mode}:${sub}`).digest("hex").slice(0, 12);
      return `${mode}:${digest}`;
    }
  } catch {
    // No readable auth file: use the default account key below.
  }
  return "default";
}

/**
 * Host-persisted model health registry distinguishing catalog-discovered models
 * from runtime-verified working models. Never mutates vendor config files (e.g. config.toml).
 */
export class ModelHealthStore {
  private readonly filePath: string | null;
  private buckets: Record<string, ModelHealthBucket> = {};

  constructor(filePath?: string | null) {
    this.filePath = filePath ?? null;
    this.load();
  }

  private bucketKey(profileId: string, accountKey: string): string {
    return `${profileId}::${accountKey || "default"}`;
  }

  private load(): void {
    if (!this.filePath || !fs.existsSync(this.filePath)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
      if (parsed && typeof parsed.buckets === "object" && parsed.buckets) {
        this.buckets = parsed.buckets;
      }
    } catch {
      // A cache: later turns fill it again.
      this.buckets = {};
    }
  }

  private save(): void {
    if (!this.filePath) return;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ schema: 1, buckets: this.buckets }, null, 2));
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Model health is a cache; it is rebuilt from later turns if it cannot be saved.
    }
  }

  private ensureBucket(profileId: string, accountKey: string): ModelHealthBucket {
    const k = this.bucketKey(profileId, accountKey);
    if (!this.buckets[k]) {
      this.buckets[k] = { lastVerifiedModel: null, verifiedModels: [], unavailable: {} };
    }
    return this.buckets[k];
  }

  recordSuccess(profileId: string, accountKey: string, modelId: string | null | undefined): void {
    const m = (modelId || "").trim();
    if (!m) return;
    const b = this.ensureBucket(profileId, accountKey);
    b.lastVerifiedModel = m;
    b.verifiedModels = [m, ...b.verifiedModels.filter(x => x !== m)].slice(0, 20);
    delete b.unavailable[m];
    this.save();
  }

  recordUnavailable(
    profileId: string,
    accountKey: string,
    modelId: string | null | undefined,
    reason: string,
    ttlMs = DEFAULT_UNAVAILABLE_TTL_MS,
    now = Date.now(),
  ): void {
    const m = (modelId || "").trim();
    if (!m) return;
    const b = this.ensureBucket(profileId, accountKey);
    b.unavailable[m] = { id: m, reason: reason.slice(0, 300), untilMs: now + ttlMs };
    if (b.lastVerifiedModel === m) {
      b.lastVerifiedModel =
        b.verifiedModels.find(x => x !== m && !this.isUnavailable(profileId, accountKey, x, now)) ?? null;
    }
    this.save();
  }

  isUnavailable(profileId: string, accountKey: string, modelId: string, now = Date.now()): boolean {
    const k = this.bucketKey(profileId, accountKey);
    const entry = this.buckets[k]?.unavailable?.[modelId];
    if (!entry) return false;
    return entry.untilMs > now;
  }

  getPreferredVerifiedModel(profileId: string, accountKey: string, now = Date.now()): string | null {
    const k = this.bucketKey(profileId, accountKey);
    const b = this.buckets[k];
    if (!b) return null;
    if (b.lastVerifiedModel && !this.isUnavailable(profileId, accountKey, b.lastVerifiedModel, now)) {
      return b.lastVerifiedModel;
    }
    return b.verifiedModels.find(m => !this.isUnavailable(profileId, accountKey, m, now)) ?? null;
  }

  getSnapshot(profileId: string, accountKey: string, now = Date.now()): ModelHealthSnapshot {
    const k = this.bucketKey(profileId, accountKey);
    const b = this.buckets[k];
    if (!b) {
      return { lastVerifiedModel: null, verifiedModels: [], unavailableModels: [] };
    }
    const unavailableModels = Object.values(b.unavailable).filter(u => u.untilMs > now);
    const unavailSet = new Set(unavailableModels.map(u => u.id));
    const verifiedModels = b.verifiedModels.filter(m => !unavailSet.has(m));
    const lastVerifiedModel =
      b.lastVerifiedModel && !unavailSet.has(b.lastVerifiedModel) ? b.lastVerifiedModel : (verifiedModels[0] ?? null);
    return { lastVerifiedModel, verifiedModels, unavailableModels };
  }

  clearUnavailable(profileId: string, accountKey?: string): void {
    let changed = false;
    for (const [k, b] of Object.entries(this.buckets)) {
      if (accountKey ? k === this.bucketKey(profileId, accountKey) : k.startsWith(`${profileId}::`)) {
        if (Object.keys(b.unavailable).length > 0) {
          b.unavailable = {};
          changed = true;
        }
      }
    }
    if (changed) this.save();
  }

  invalidateProfile(profileId: string): void {
    let changed = false;
    for (const k of Object.keys(this.buckets)) {
      if (k.startsWith(`${profileId}::`)) {
        delete this.buckets[k];
        changed = true;
      }
    }
    if (changed) this.save();
  }
}

export function isModelNotFoundError(errorCode?: string | null, errorMessage?: string | null): boolean {
  if (errorCode && /modelNotFound|model_not_found/i.test(errorCode)) return true;
  if (
    errorMessage &&
    /(modelNotFound|model_not_found|model is not supported|not supported when using Codex|unknown model)/i.test(
      errorMessage,
    )
  ) {
    return true;
  }
  return false;
}
