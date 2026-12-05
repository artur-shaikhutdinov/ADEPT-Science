import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import {
  bindingId,
  canonical,
  checkHash,
  digest,
  identifier,
  reviewCommand,
  ServiceError,
  type Command,
  type EventRecord,
  type FrozenFileEntry,
  type FrozenSnapshot,
  type Receipt,
  type ResultManifest,
} from "../../contracts/src/index.ts";
import {
  applyDomainEvent,
  buildProjectSummary,
  createProjectState,
  listPendingInboxItems,
  receiptFromEvent,
  validateDomainEvent,
  type ProjectState,
} from "../../domain/src/index.ts";

export type Boundary = "intent" | "object" | "event" | "index" | "ack";

export function syncDir(dir: string) {
  // Windows does not expose directory fsync through node:fs. Process death is verified in CI.
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export function publishFile(file: string, bytes: Buffer) {
  const tmp = file + "." + randomUUID() + ".tmp";
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
  syncDir(path.dirname(file));
}

function collectEventHashes(e: EventRecord): string[] {
  const d = e.data;
  const hashes: string[] = [];
  if (e.type === "TargetChanged") {
    hashes.push(String(d.target));
  } else if (e.type === "RunRequested") {
    for (const k of ["target", "source", "environment"]) hashes.push(String(d[k]));
    const snap = d.snapshot as FrozenSnapshot | undefined;
    if (snap) {
      hashes.push(snap.entrypoint.digest);
      for (const inp of snap.inputs) hashes.push(inp.digest);
    }
  } else if (e.type === "AttemptChunkCommitted") {
    hashes.push(String(d.digest));
  } else if (e.type === "AttemptTerminal") {
    if (Array.isArray(d.outputs)) {
      for (const out of d.outputs as FrozenFileEntry[]) hashes.push(out.digest);
    }
  } else if (e.type === "ResultCommitted") {
    hashes.push(String(d.manifest));
  } else if (e.type === "TurnStarted") {
    if (typeof d.promptDigest === "string") hashes.push(d.promptDigest);
  } else if (e.type === "TurnCompleted") {
    if (typeof d.responseDigest === "string") hashes.push(d.responseDigest);
  }
  return hashes;
}

export class Project {
  readonly root: string;
  readonly dir: string;
  readonly projectId: string;
  readonly lastOpenMode: "incremental" | "rebuilt";
  readonly replayedIntoIndex: number;
  private state: ProjectState;
  private needsRecovery = false;
  private lock: DatabaseSync;
  private index!: DatabaseSync;
  private boundary: (b: Boundary, kind: string) => void;
  private commitListeners = new Set<(e: EventRecord) => void>();

  constructor(
    root: string,
    boundary: (b: Boundary, kind: string) => void = () => {},
    archiveId?: string,
  ) {
    this.root = path.resolve(root);
    this.dir = path.resolve(root, ".adept");
    this.boundary = boundary;
    for (const part of ["events", "objects/sha256"]) {
      fs.mkdirSync(path.join(this.dir, part), { recursive: true });
    }
    this.lock = new DatabaseSync(path.join(this.dir, "writer.sqlite"));
    try {
      this.lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
      const identity = path.join(this.dir, "project.json");
      const meta = fs.existsSync(identity)
        ? JSON.parse(fs.readFileSync(identity, "utf8"))
        : { schema: 1, projectId: archiveId ?? randomUUID() };
      if (
        meta.schema !== 1 ||
        typeof meta.projectId !== "string" ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(meta.projectId)
      ) {
        throw Error("Invalid project identity");
      }
      this.projectId = meta.projectId;
      this.state = createProjectState(this.projectId);

      const indexExisted = fs.existsSync(path.join(this.dir, "index.sqlite"));
      this.index = new DatabaseSync(path.join(this.dir, "index.sqlite"));
      this.index.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS timeline(seq INTEGER PRIMARY KEY, kind TEXT, request TEXT UNIQUE);
        CREATE TABLE IF NOT EXISTS projection(id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS projection_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      `);

      const eventFiles = fs
        .readdirSync(path.join(this.dir, "events"))
        .filter(n => n.endsWith(".json"))
        .sort();

      // Determine whether existing SQLite index is clean and eligible for incremental catch-up.
      let appliedSeq = 0;
      let canIncremental = false;
      if (indexExisted) {
        const projRow = this.index
          .prepare("SELECT sequence FROM projection WHERE id=1")
          .get() as { sequence?: number } | undefined;
        const countRow = this.index
          .prepare("SELECT COUNT(*) AS n FROM timeline")
          .get() as { n?: number } | undefined;
        const metaProject = this.index
          .prepare("SELECT value FROM projection_meta WHERE key='project_id'")
          .get() as { value?: string } | undefined;
        const metaHead = this.index
          .prepare("SELECT value FROM projection_meta WHERE key='head_fingerprint'")
          .get() as { value?: string } | undefined;

        const seq = typeof projRow?.sequence === "number" ? projRow.sequence : -1;
        const count = typeof countRow?.n === "number" ? countRow.n : -1;
        if (
          seq >= 0 &&
          seq === count &&
          seq <= eventFiles.length &&
          metaProject?.value === this.projectId
        ) {
          if (seq === 0) {
            canIncremental = true;
            appliedSeq = 0;
          } else {
            const headFile = this.name(seq);
            if (eventFiles[seq - 1] === headFile) {
              try {
                const headEvent = JSON.parse(
                  fs.readFileSync(path.join(this.dir, "events", headFile), "utf8"),
                ) as EventRecord;
                if (headEvent.fingerprint === metaHead?.value) {
                  canIncremental = true;
                  appliedSeq = seq;
                }
              } catch {
                canIncremental = false;
              }
            }
          }
        }
      }

      this.lastOpenMode = canIncremental ? "incremental" : "rebuilt";
      let newlyIndexed = 0;

      if (!canIncremental) {
        this.index.exec("BEGIN; DELETE FROM timeline; INSERT OR REPLACE INTO projection VALUES(1,0)");
        this.setMeta("project_id", this.projectId);
        this.setMeta("head_fingerprint", "");
      } else if (appliedSeq < eventFiles.length) {
        this.index.exec("BEGIN");
      }

      try {
        for (const name of eventFiles) {
          try {
            const expectedSeq = this.state.events.length + 1;
            if (name !== this.name(expectedSeq)) throw Error("Expected " + this.name(expectedSeq));
            const event = JSON.parse(
              fs.readFileSync(path.join(this.dir, "events", name), "utf8"),
            ) as EventRecord;
            const verifyFullBytes = !canIncremental || expectedSeq > appliedSeq;
            const resolvedManifest = this.validate(event, verifyFullBytes);
            applyDomainEvent(this.state, event, resolvedManifest);
            if (!canIncremental || expectedSeq > appliedSeq) {
              this.indexEvent(event);
              newlyIndexed++;
            }
          } catch (error) {
            throw Error("Cannot replay events/" + name + ": " + (error as Error).message);
          }
        }
        if (!canIncremental || appliedSeq < eventFiles.length) {
          this.index.exec("COMMIT");
        }
      } catch (err) {
        try {
          this.index.exec("ROLLBACK");
        } catch {}
        throw err;
      }

      this.replayedIntoIndex = newlyIndexed;
      if (!fs.existsSync(identity)) publishFile(identity, Buffer.from(JSON.stringify(meta)));
    } catch (e) {
      this.index?.close();
      this.lock.close();
      throw e;
    }
  }

  get events() {
    return this.state.events;
  }
  get jobs() {
    return this.state.jobs;
  }
  get results() {
    return this.state.results;
  }
  get terminals() {
    return this.state.terminals;
  }
  get chunks() {
    return this.state.chunks;
  }
  get decisions() {
    return this.state.decisions;
  }
  get accepted() {
    return this.state.accepted;
  }
  get target() {
    return this.state.target;
  }
  get sessions() {
    return this.state.sessions;
  }
  get turns() {
    return this.state.turns;
  }
  get approvals() {
    return this.state.approvals;
  }

  onCommit(listener: (e: EventRecord) => void): () => void {
    this.commitListeners.add(listener);
    return () => {
      this.commitListeners.delete(listener);
    };
  }

  pendingInboxItems() {
    this.assertHealthy();
    return listPendingInboxItems(this.state, this.root);
  }

  close() {
    this.index.close();
    this.lock.close();
  }

  assertHealthy() {
    if (this.needsRecovery) {
      throw new ServiceError(
        "RECOVERY_REQUIRED",
        "Reopen the project to recover the committed journal",
      );
    }
  }

  private setMeta(key: string, value: string) {
    this.index
      .prepare("INSERT OR REPLACE INTO projection_meta(key, value) VALUES (?, ?)")
      .run(key, value);
  }

  private name(n: number) {
    return String(n).padStart(12, "0") + ".json";
  }

  private objectFile(hash: string) {
    checkHash(hash);
    return path.join(this.dir, "objects", "sha256", hash);
  }

  private assertObjectPresent(hash: string, verifyBytes: boolean) {
    const file = this.objectFile(hash);
    if (verifyBytes) {
      this.bytes(hash);
    } else if (!fs.existsSync(file)) {
      throw Error("Missing local object " + hash);
    }
  }

  bytes(hash: string) {
    const bytes = fs.readFileSync(this.objectFile(hash));
    if (digest(bytes) !== hash) throw Error("Corrupt local object " + hash);
    return bytes;
  }

  put(bytes: Buffer) {
    const hash = digest(bytes);
    const filename = this.objectFile(hash);
    if (fs.existsSync(filename)) this.bytes(hash);
    else publishFile(filename, bytes);
    return hash;
  }

  json(value: unknown) {
    return this.put(Buffer.from(canonical(value)));
  }

  private validate(e: EventRecord, verifyBytes = true): ResultManifest | undefined {
    if (
      (e.schema !== 1 && e.schema !== 2) ||
      e.seq !== this.state.events.length + 1 ||
      typeof e.requestId !== "string" ||
      !e.requestId ||
      this.state.requests.has(e.requestId)
    ) {
      throw Error("Invalid journal identity");
    }
    if (e.schema === 2) {
      const { checksum, ...original } = e;
      if (
        e.projectId !== this.projectId ||
        !e.eventId ||
        !e.actor ||
        digest(canonical(original)) !== checksum
      ) {
        throw Error("Invalid event identity or checksum");
      }
    }
    const d = e.data;
    if (e.fingerprint !== digest(canonical({ type: e.type, data: d }))) {
      throw Error("Journal fingerprint mismatch");
    }

    let resolvedManifest: ResultManifest | undefined;
    if (e.type === "ResultCommitted") {
      const manifestHash = String(d.manifest);
      const raw = verifyBytes ? this.bytes(manifestHash) : fs.readFileSync(this.objectFile(manifestHash));
      resolvedManifest = JSON.parse(raw.toString()) as ResultManifest;
      this.assertObjectPresent(resolvedManifest.artifact, verifyBytes);
    } else {
      for (const h of collectEventHashes(e)) {
        this.assertObjectPresent(h, verifyBytes);
      }
    }

    validateDomainEvent(this.state, e, resolvedManifest);
    return resolvedManifest;
  }

  private indexEvent(e: EventRecord) {
    this.index.prepare("INSERT INTO timeline VALUES (?,?,?)").run(e.seq, e.type, e.requestId);
    this.index.prepare("UPDATE projection SET sequence=? WHERE id=1").run(e.seq);
    this.setMeta("project_id", this.projectId);
    this.setMeta("head_fingerprint", e.fingerprint);
  }

  commit(command: Command) {
    this.assertHealthy();
    const { type, data, requestId } = command;
    const fingerprint = digest(canonical({ type, data }));
    const prior = this.state.requests.get(requestId);
    if (prior) {
      if (prior.fingerprint !== fingerprint) {
        throw new ServiceError("REQUEST_ID_REUSED", "Request identity conflict");
      }
      return prior;
    }
    const original = {
      schema: 2 as const,
      projectId: this.projectId,
      eventId: randomUUID(),
      actor: userInfo().username,
      seq: this.state.events.length + 1,
      requestId,
      type,
      data,
      fingerprint,
    };
    return this.append({ ...original, checksum: digest(canonical(original)) });
  }

  private append(e: EventRecord) {
    const { type } = e;
    const resolvedManifest = this.validate(e, true);
    try {
      publishFile(path.join(this.dir, "events", this.name(e.seq)), Buffer.from(JSON.stringify(e)));
      this.boundary(type === "RunRequested" ? "intent" : "event", type);
      this.index.exec("BEGIN");
      this.indexEvent(e);
      this.index.exec("COMMIT");
      applyDomainEvent(this.state, e, resolvedManifest);
    } catch (error) {
      try {
        this.index.exec("ROLLBACK");
      } catch {}
      this.needsRecovery = true;
      throw new ServiceError(
        "RECOVERY_REQUIRED",
        "Reopen project after write failure: " + (error as Error).message,
      );
    }
    this.boundary("index", type);
    this.boundary("ack", type);
    for (const listener of this.commitListeners) {
      try {
        listener(e);
      } catch {}
    }
    return e;
  }

  checkProject(projectId: unknown) {
    if (projectId !== this.projectId) {
      throw new ServiceError("PROJECT_MISMATCH", "This command belongs to a different project");
    }
  }

  review(value: unknown) {
    const r = reviewCommand(value);
    this.checkProject(r.projectId);
    return receiptFromEvent(
      this.projectId,
      this.commit({
        requestId: r.requestId,
        type: r.decision,
        data: {
          attempt: r.candidate,
          expectedTarget: r.expectedTarget,
          expectedAccepted: r.expectedAccepted,
          ...(r.reason === undefined ? {} : { reason: r.reason }),
        },
      }),
    );
  }

  receipt(projectId: unknown, requestId: unknown): Receipt | null {
    this.assertHealthy();
    this.checkProject(projectId);
    if (!identifier(requestId)) throw new ServiceError("INVALID_REQUEST", "Missing request ID");
    const event = this.state.requests.get(requestId);
    return event ? receiptFromEvent(this.projectId, event) : null;
  }

  subscribe(projectId: unknown, after: number) {
    this.assertHealthy();
    this.checkProject(projectId);
    if (!Number.isSafeInteger(after) || after < 0 || after > this.state.events.length) {
      throw new ServiceError("INVALID_REQUEST", "Cursor outside the journal");
    }
    const events = this.state.events
      .slice(after, after + 256)
      .map(e =>
        e.schema === 2
          ? e
          : { ...e, projectId: this.projectId, eventId: this.projectId + "/" + e.seq, actor: null },
      );
    return { projectId: this.projectId, events, sequence: this.state.events.length };
  }

  finish(requestId: string, manifest: ResultManifest) {
    const hash = this.json(manifest);
    this.boundary("object", "ResultCommitted");
    return this.commit({ requestId, type: "ResultCommitted", data: { manifest: hash } });
  }

  summary() {
    this.assertHealthy();
    return buildProjectSummary(this.state);
  }

  evidence(id: string) {
    const m = this.state.results.get(id);
    if (!m) throw Error("No committed result for attempt");
    const job = this.state.jobs.get(id);
    const terminal = this.state.terminals.get(id);
    return {
      manifest: m,
      input: JSON.parse(this.bytes(m.attempt.inputRevision).toString()),
      source: this.bytes(m.attempt.source).toString(),
      environment: JSON.parse(this.bytes(m.attempt.environment).toString()),
      ...(job?.snapshot ? { snapshot: job.snapshot } : {}),
      ...(job?.sandbox ? { sandbox: job.sandbox } : {}),
      ...(terminal ? { terminal } : {}),
    };
  }

  reachableHashes(): Set<string> {
    const reachable = new Set<string>();
    for (const e of this.state.events) {
      for (const h of collectEventHashes(e)) reachable.add(h);
    }
    for (const m of this.state.results.values()) reachable.add(m.artifact);
    return reachable;
  }

  verify() {
    this.assertHealthy();
    const hashes = this.reachableHashes();
    let totalBytes = 0;
    for (const h of hashes) {
      totalBytes += this.bytes(h).length;
    }
    return {
      ok: true,
      projectId: this.projectId,
      sequence: this.state.events.length,
      objectsVerified: hashes.size,
      totalBytes,
      lastOpenMode: this.lastOpenMode,
      replayedIntoIndex: this.replayedIntoIndex,
    };
  }

  archive(file: string) {
    const reachable = this.reachableHashes();
    const objects = Object.fromEntries(
      [...reachable].map(h => [h, this.bytes(h).toString("base64")]),
    );
    if (fs.existsSync(file)) throw Error("Archive path already exists");
    publishFile(
      file,
      Buffer.from(
        JSON.stringify({ schema: 2, projectId: this.projectId, events: this.state.events, objects }),
      ),
    );
  }

  static restore(archive: string, root: string) {
    if (fs.existsSync(root)) throw Error("Restore destination must be new");
    const data = JSON.parse(fs.readFileSync(archive, "utf8"));
    if (
      (data.schema !== 1 && data.schema !== 2) ||
      (data.schema === 2 && typeof data.projectId !== "string") ||
      !Array.isArray(data.events)
    ) {
      throw Error("Unsupported archive");
    }
    const staging = fs.mkdtempSync(path.join(path.dirname(path.resolve(root)), ".restore-"));
    try {
      const p = new Project(staging, undefined, data.schema === 2 ? data.projectId : undefined);
      try {
        for (const [hash, b64] of Object.entries(data.objects)) {
          if (typeof b64 !== "string" || p.put(Buffer.from(b64, "base64")) !== hash) {
            throw Error("Invalid archived object");
          }
        }
        for (const event of data.events) {
          p.append(event);
        }
      } finally {
        p.close();
      }
      fs.renameSync(staging, root);
    } finally {
      if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true });
    }
  }
}

export { bindingId };
