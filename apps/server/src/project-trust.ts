import * as fs from "node:fs";
import path from "node:path";
import {
  hostProjectTrustStoreSchema,
  MAX_TRUSTED_PROJECTS,
  ServiceError,
  type HostProjectTrustEntry,
  type HostProjectTrustSource,
  type HostProjectTrustStore,
} from "../../../packages/contracts/src/index.ts";
import { moveInvalidAside, writeAtomicJson } from "./config.ts";
import { normalizeRootKey } from "./project-registry.ts";

function emptyTrustStore(): HostProjectTrustStore {
  return { schema: 1, trusted: [] };
}

/**
 * Host-owned project trust store (`<hostDir>/trust.json`, #53).
 *
 * Stored strictly inside `<hostDir>` (never inside the untrusted project's `.adept/`). Each entry binds both
 * normalized `root` and `projectId` so neither replacing the project in a trusted folder nor copying `.adept/`
 * to a new directory inherits trust.
 *
 * Fails closed on unreadable or corrupt files: starts empty (nothing trusted) and refuses to overwrite a file
 * that could not be read or moved aside.
 */
export class ProjectTrustStore {
  readonly path: string;
  private data: HostProjectTrustStore;
  private loadError: string | null = null;
  private writeError: string | null = null;
  private readOnly = false;
  private readonly now: () => string;

  constructor(hostDir: string, now: () => string = () => new Date().toISOString()) {
    this.now = now;
    this.path = path.join(path.resolve(hostDir), "trust.json");
    this.data = this.load();
  }

  /** Why the trust store could not be read or written, if it could not; null when healthy. */
  get error(): string | null {
    return this.writeError ?? this.loadError;
  }

  entries(): HostProjectTrustEntry[] {
    return this.data.trusted.map(e => ({ ...e }));
  }

  /** True only when both the normalized directory path and `projectId` match a trusted entry. */
  isTrusted(root: string, projectId: string): boolean {
    const key = normalizeRootKey(root);
    return this.data.trusted.some(e => normalizeRootKey(e.root) === key && e.projectId === projectId);
  }

  /**
   * Marks `(root, projectId)` as trusted and persists atomically.
   * Fails closed: if `trust.json` is read-only or writing fails, in-memory state is left unchanged.
   */
  trust(root: string, projectId: string, source: HostProjectTrustSource, opts?: { strict?: boolean }): boolean {
    const resolved = path.resolve(root);
    const key = normalizeRootKey(resolved);
    const filtered = this.data.trusted.filter(e => !(normalizeRootKey(e.root) === key && e.projectId === projectId));
    filtered.push({ root: resolved, projectId, trustedAt: this.now(), source });
    const next: HostProjectTrustStore = {
      schema: 1,
      trusted: filtered.slice(-MAX_TRUSTED_PROJECTS),
    };
    return this.commit(next, opts?.strict === true);
  }

  /**
   * Removes trust for `(root, projectId)` and persists atomically.
   * If `trust.json` is read-only or writing fails, in-memory state is left unchanged.
   */
  untrust(root: string, projectId: string, opts?: { strict?: boolean }): boolean {
    const key = normalizeRootKey(root);
    const next: HostProjectTrustStore = {
      schema: 1,
      trusted: this.data.trusted.filter(e => !(normalizeRootKey(e.root) === key && e.projectId === projectId)),
    };
    return this.commit(next, opts?.strict === true);
  }

  private commit(next: HostProjectTrustStore, strict: boolean): boolean {
    if (this.readOnly) {
      const msg = this.loadError ?? "Project trust store is read-only";
      this.writeError = msg;
      if (strict) throw new ServiceError("SERVICE_ERROR", msg);
      return false;
    }
    try {
      writeAtomicJson(this.path, next);
      this.data = next;
      this.writeError = null;
      return true;
    } catch (error) {
      const msg = `Project trust store could not be saved: ${(error as Error).message}`;
      this.writeError = msg;
      if (strict) throw new ServiceError("SERVICE_ERROR", msg);
      return false;
    }
  }

  private load(): HostProjectTrustStore {
    let raw: string;
    try {
      raw = fs.readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyTrustStore();
      this.readOnly = true;
      this.loadError = `Project trust store could not be read and is left unchanged: ${(error as Error).message}`;
      return emptyTrustStore();
    }
    let reason: string;
    try {
      const parsed = hostProjectTrustStoreSchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
      reason = parsed.error.issues[0]?.message ?? "invalid trust store";
    } catch (error) {
      reason = (error as Error).message;
    }
    try {
      const kept = moveInvalidAside(this.path, this.now());
      this.loadError = `Project trust store was invalid (${reason}); kept as ${path.basename(kept)} and reset to untrusted`;
    } catch (error) {
      this.readOnly = true;
      this.loadError = `Project trust store was invalid (${reason}) and could not be moved aside, so it is left unchanged and reset to untrusted: ${(error as Error).message}`;
    }
    return emptyTrustStore();
  }
}
