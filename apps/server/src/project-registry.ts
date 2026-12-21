import * as fs from "node:fs";
import path from "node:path";
import {
  hostProjectRegistrySchema,
  MAX_RECENT_PROJECTS,
  MAX_REGISTRY_OPEN_PROJECTS,
  type HostProjectRegistry,
  type HostProjectRegistryOpenEntry,
  type HostProjectRegistryRecentEntry,
  type SampleProjectKind,
} from "../../../packages/contracts/src/index.ts";
import { writeAtomicJson } from "./config.ts";

/** Path key used to compare project roots: resolved, and case-insensitive on Windows. */
export function normalizeRootKey(root: string): string {
  const resolved = path.resolve(root);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function emptyRegistry(): HostProjectRegistry {
  return { schema: 1, open: [], recent: [] };
}

/**
 * Host-owned list of open and recent projects, stored in `<hostDir>/projects.json` (FUN-03).
 *
 * Only the HostServer that holds `host.lock.sqlite` creates this store, so the file has one writer. The list
 * is a convenience: a write failure is reported through `error` and never fails the open or close that
 * caused it. A file that does not parse or validate is renamed to `projects.json.invalid-<timestamp>` and
 * the host starts with an empty registry, so nothing is restored from it.
 */
export class ProjectRegistryStore {
  readonly path: string;
  private data: HostProjectRegistry;
  private loadError: string | null = null;
  private writeError: string | null = null;
  /**
   * Set when the file on disk could not be read or could not be moved aside: the store then never writes
   * `projects.json`, so the user's registry (or the invalid copy to inspect) is not overwritten.
   */
  private readOnly = false;
  private readonly now: () => string;

  constructor(hostDir: string, now: () => string = () => new Date().toISOString()) {
    this.now = now;
    this.path = path.join(path.resolve(hostDir), "projects.json");
    this.data = this.load();
  }

  /** Why the registry could not be read or written, if it could not; null when it is healthy. */
  get error(): string | null {
    return this.writeError ?? this.loadError;
  }

  openEntries(): HostProjectRegistryOpenEntry[] {
    return this.data.open.map(e => ({ ...e }));
  }

  recentEntries(): HostProjectRegistryRecentEntry[] {
    return this.data.recent.map(e => ({ ...e }));
  }

  /** Records a successful open: the project joins `open` and moves to the top of `recent`. */
  recordOpen(root: string, projectId: string, sampleKind?: SampleProjectKind) {
    const at = this.now();
    const key = normalizeRootKey(root);
    const same = (e: { root: string; projectId: string }) =>
      normalizeRootKey(e.root) === key || e.projectId === projectId;
    const open = this.data.open.filter(e => !same(e));
    open.push({ root, projectId, openedAt: at });
    const recent = this.data.recent.filter(e => !same(e));
    recent.unshift({ root, projectId, lastOpenedAt: at, ...(sampleKind ? { sampleKind } : {}) });
    this.data = {
      schema: 1,
      open: open.slice(-MAX_REGISTRY_OPEN_PROJECTS),
      recent: recent.slice(0, MAX_RECENT_PROJECTS),
    };
    this.save();
  }

  /** Records an explicit close: the project leaves `open` and stays in `recent` with `closedAt`. */
  recordClose(root: string, projectId: string) {
    const key = normalizeRootKey(root);
    const same = (e: { root: string; projectId: string }) =>
      normalizeRootKey(e.root) === key && e.projectId === projectId;
    const at = this.now();
    this.data = {
      schema: 1,
      open: this.data.open.filter(e => !same(e)),
      recent: this.data.recent.map(e => (same(e) ? { ...e, closedAt: at } : e)),
    };
    this.save();
  }

  /** Removes entries from `open` (restore skips) and keeps them in `recent`. */
  dropOpen(entries: Array<{ root: string; projectId: string }>) {
    if (entries.length === 0) return;
    const drop = new Set(entries.map(e => `${normalizeRootKey(e.root)}|${e.projectId}`));
    this.data = {
      ...this.data,
      open: this.data.open.filter(e => !drop.has(`${normalizeRootKey(e.root)}|${e.projectId}`)),
    };
    this.save();
  }

  private load(): HostProjectRegistry {
    let raw: string;
    try {
      raw = fs.readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyRegistry();
      this.readOnly = true;
      this.loadError = `Project registry could not be read and is left unchanged: ${(error as Error).message}`;
      return emptyRegistry();
    }
    let reason: string;
    try {
      const parsed = hostProjectRegistrySchema.safeParse(JSON.parse(raw));
      if (parsed.success) return parsed.data;
      reason = parsed.error.issues[0]?.message ?? "invalid registry";
    } catch (error) {
      reason = (error as Error).message;
    }
    const kept = `${this.path}.invalid-${this.now().replace(/[:.]/g, "-")}`;
    try {
      fs.renameSync(this.path, kept);
      this.loadError = `Project registry was invalid (${reason}); kept as ${path.basename(kept)}, nothing was restored`;
    } catch (error) {
      this.readOnly = true;
      this.loadError = `Project registry was invalid (${reason}) and could not be moved aside, so it is left unchanged: ${(error as Error).message}`;
    }
    return emptyRegistry();
  }

  private save() {
    if (this.readOnly) return;
    try {
      writeAtomicJson(this.path, this.data);
      this.writeError = null;
    } catch (error) {
      this.writeError = `Project registry could not be saved: ${(error as Error).message}`;
    }
  }
}
