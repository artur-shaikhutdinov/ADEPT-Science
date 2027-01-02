import { publicationEvents } from "../../contracts/src/browser.ts";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import {
  bindingId,
  bindingReviewCommand,
  bindingWithdrawCommand,
  canonical,
  checkHash,
  digest,
  identifier,
  resultManifestV2Schema,
  reviewCommand,
  ServiceError,
  type Command,
  type ArtifactContent,
  type ComparisonReport,
  type DecisionStatus,
  type EpistemicNodeRecord,
  type EventRecord,
  type FrozenFileEntry,
  type FrozenSnapshot,
  type GraphEdge,
  type GraphSnapshot,
  type LineageChain,
  type ObjectionDecision,
  type Receipt,
  type ReproducibilityVerification,
  type ResultManifest,
  type ResultManifestV2,
  type StaleExplanation,
  type VerificationCheck,
  type VerificationCheckInput,
  type WithdrawalReceipt,
} from "../../contracts/src/index.ts";
import {
  applyDomainEvent,
  backfillReceiptTimes,
  buildGraphSnapshot,
  buildLineageChain,
  buildProjectSummary,
  compareAttempts,
  createProjectState,
  eventSchemaOf,
  listPendingInboxItems,
  queryGraphNodes,
  type GraphFilter,
  receiptFromEvent,
  UnknownEventError,
  validateDomainEvent,
  withdrawalReceiptFromEvent,
  type ProjectState,
} from "../../domain/src/index.ts";
import { refuseLinks } from "./links.ts";

export { isLink, refuseLinks } from "./links.ts";

export type Boundary = "intent" | "object" | "event" | "index" | "ack";

export type ProjectOptions = {
  segmentMaxEvents?: number;
  segmentMaxBytes?: number;
  /**
   * Open only an existing project with this ID (FUN-03): nothing is created when `.adept` or
   * `.adept/project.json` is missing (PROJECT_NOT_FOUND), and another ID fails with PROJECT_MISMATCH.
   * The identity is checked again under the writer lock.
   */
  expectedProjectId?: string;
};

const DEFAULT_SEGMENT_MAX_EVENTS = 4096;
const DEFAULT_SEGMENT_MAX_BYTES = 16 * 1024 * 1024;

/**
 * The format of `snapshot-head.json`. A build that opens a project from it does not look at the events in it again, so an
 * older build would take over a state made by events that it does not know, instead of refusing the project with
 * PROJECT_TOO_NEW. Another format makes it replay the journal. So this changes with every new event type or event schema,
 * with the shape of ProjectState, and when the same events give another state. The formats before were "v063b", with
 * `BindingDecisionWithdrawn` (#110) "v063b-withdrawn", "v063b-reaccepted", and "v063b-chat-sessions" (#206). Since V-06.4
 * (#216) the journal includes skills, worktrees, notebooks, Lean receipts, and scoped graph edges.
 */
const CHECKPOINT_SCHEMA = "v064-skills-worktrees-notebooks-scope";

const SEGMENT_FILE_RE = /^seg-(\d{6})\.ndjson$/;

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
  fs.mkdirSync(path.dirname(file), { recursive: true });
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

/**
 * Replaces a small file in one step, without waiting for the disk. A project can come from somebody else, so what is there
 * under the temporary name goes first: a link would lead the text into another file.
 */
export function replaceFile(file: string, text: string, mode = 0o666) {
  const tmp = file + ".tmp";
  fs.rmSync(tmp, { force: true });
  fs.writeFileSync(tmp, text, { flag: "wx", mode });
  fs.renameSync(tmp, file);
}

/**
 * Marks a project as a sample that the host made, in `.adept/sample-project.json`. The journal does not know of it.
 * `indent` is that of the JSON; 0 puts it on one line.
 */
export function writeSampleMarker(
  project: Project,
  marker: { schema: number; kind: string; managedByHost: true },
  indent = 2,
) {
  fs.writeFileSync(path.join(project.dir, "sample-project.json"), JSON.stringify(marker, null, indent));
}

function segmentFileName(index: number): string {
  return `seg-${String(index).padStart(6, "0")}.ndjson`;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

type MapField = {
  [K in keyof ProjectState]: ProjectState[K] extends Map<string, unknown> ? K : never;
}[keyof ProjectState];
type MapValue<M> = M extends Map<string, infer V> ? V : never;
/** ProjectState as the checkpoint stores it: every Map as its list of entries. */
type SerializedProjectState = Omit<ProjectState, MapField> & {
  [K in MapField]: Array<[string, MapValue<ProjectState[K]>]>;
};

function serializeProjectState(s: ProjectState): SerializedProjectState {
  return {
    projectId: s.projectId,
    target: s.target,
    accepted: s.accepted,
    events: s.events,
    jobs: [...s.jobs.entries()],
    results: [...s.results.entries()],
    decisions: [...s.decisions.entries()],
    reviews: [...s.reviews.entries()],
    requests: [...s.requests.entries()],
    chunks: [...s.chunks.entries()],
    terminals: [...s.terminals.entries()],
    sessions: [...s.sessions.entries()],
    turns: [...s.turns.entries()],
    approvals: [...s.approvals.entries()],
    bindings: [...s.bindings.entries()],
    nodes: [...s.nodes.entries()],
    edges: [...s.edges.entries()],
    verifications: [...s.verifications.entries()],
    adversarialReviews: [...s.adversarialReviews.entries()],
    objections: [...s.objections.entries()],
    resultMeta: [...s.resultMeta.entries()],
    staleReasons: [...s.staleReasons.entries()],
    reproducibilityVerifications: [...s.reproducibilityVerifications.entries()],
    plans: [...s.plans.entries()],
  };
}

function invalidCheckpoint(field: string): never {
  throw new Error("Invalid checkpoint state: " + field);
}

/** How a checkpoint value is checked, derived from its type in ProjectState so that the two cannot disagree. */
type ValueKind<V> = V extends DecisionStatus ? "decision" : V extends readonly unknown[] ? "list" : "object";

function isValueOfKind(v: unknown, kind: "decision" | "list" | "object"): boolean {
  if (kind === "decision") return v === "Accepted" || v === "Rejected" || v === "Withdrawn";
  if (kind === "list") return Array.isArray(v) && v.every(isRecord);
  return isRecord(v);
}

/**
 * One Map of a checkpoint read back from disk. Its shape is checked: string keys, and per value a decision, an object
 * or a list of objects, as ProjectState declares it. The records themselves are not checked field by field (the domain
 * has no schemas for them); the checkpoint is written by checkpoint() below and only used when its head matches the
 * journal. A wrong shape throws, and the caller then replays the journal instead.
 */
function checkpointEntries<F extends MapField>(
  raw: Record<string, unknown>,
  field: F,
  kind: ValueKind<MapValue<ProjectState[F]>>,
  optional = false,
): Map<string, MapValue<ProjectState[F]>> {
  const list = raw[field];
  // Optional: fields that checkpoints of older builds did not write.
  if (optional && list == null) return new Map();
  if (!Array.isArray(list)) return invalidCheckpoint(field);
  const map = new Map<string, MapValue<ProjectState[F]>>();
  for (const entry of list) {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") return invalidCheckpoint(field);
    const v: unknown = entry[1];
    if (!isValueOfKind(v, kind)) return invalidCheckpoint(field);
    // The one unchecked step: a value of the right shape is taken as the record type it was written as.
    map.set(entry[0], v as MapValue<ProjectState[F]>);
  }
  return map;
}

function deserializeProjectState(raw: unknown): ProjectState {
  if (!isRecord(raw)) return invalidCheckpoint("state");
  const { projectId, target, accepted, events } = raw;
  if (typeof projectId !== "string") return invalidCheckpoint("projectId");
  if (typeof target !== "string") return invalidCheckpoint("target");
  if (typeof accepted !== "string" && accepted !== null) return invalidCheckpoint("accepted");
  if (
    !Array.isArray(events) ||
    !events.every(e => isRecord(e) && typeof e.seq === "number" && typeof e.type === "string")
  )
    return invalidCheckpoint("events");
  return {
    projectId,
    target,
    accepted,
    // Checked for shape like the Map values below.
    events: events as EventRecord[],
    jobs: checkpointEntries(raw, "jobs", "object"),
    results: checkpointEntries(raw, "results", "object"),
    decisions: checkpointEntries(raw, "decisions", "decision"),
    reviews: checkpointEntries(raw, "reviews", "object"),
    requests: checkpointEntries(raw, "requests", "object"),
    chunks: checkpointEntries(raw, "chunks", "list"),
    terminals: checkpointEntries(raw, "terminals", "object"),
    sessions: checkpointEntries(raw, "sessions", "object"),
    turns: checkpointEntries(raw, "turns", "object"),
    approvals: checkpointEntries(raw, "approvals", "object"),
    bindings: checkpointEntries(raw, "bindings", "object"),
    nodes: checkpointEntries(raw, "nodes", "object"),
    edges: checkpointEntries(raw, "edges", "object"),
    verifications: checkpointEntries(raw, "verifications", "list"),
    adversarialReviews: checkpointEntries(raw, "adversarialReviews", "object"),
    objections: checkpointEntries(raw, "objections", "object"),
    resultMeta: checkpointEntries(raw, "resultMeta", "object", true),
    staleReasons: checkpointEntries(raw, "staleReasons", "object", true),
    reproducibilityVerifications: checkpointEntries(raw, "reproducibilityVerifications", "list", true),
    plans: checkpointEntries(raw, "plans", "object", true),
  };
}

function manifestObjects(m: ResultManifest) {
  const refs = new Map<string, string>([
    ["source", m.sourceDigest],
    ["environment", m.environmentDigest],
  ]);
  const external = new Set(m.artifacts.filter(a => a.packaged === false).map(a => a.digest));
  for (const a of m.artifacts) {
    if (a.packaged !== false) refs.set("artifact:" + a.artifactId, a.digest);
    if (a.kind === "table") a.blocks?.forEach((b, i) => refs.set("table:" + a.artifactId + ":" + i, b.digest));
    if (a.kind === "figure" && a.seriesDigest) refs.set("series:" + a.artifactId, a.seriesDigest);
    if (a.kind === "metrics" && a.curvesDigest) refs.set("curves:" + a.artifactId, a.curvesDigest);
    if (a.kind === "quantity" && a.uncertaintyBudgetDigest)
      refs.set("budget:" + a.artifactId, a.uncertaintyBudgetDigest);
    if (a.kind === "figure" && a.generatorSourceDigest) refs.set("generator:" + a.artifactId, a.generatorSourceDigest);
    if (a.kind === "proof" && a.reportDigest) refs.set("report:" + a.artifactId, a.reportDigest);
    if (a.kind === "proof") refs.set("proof:" + a.artifactId, a.sourceDigest);
  }
  for (const [key, h] of Object.entries(m.inputDigests)) if (!external.has(h)) refs.set("inputDigests." + key, h);
  return refs;
}

function collectEventHashes(e: EventRecord): string[] {
  const d = e.data;
  const hashes: string[] = [];
  const pushStr = (v: unknown) => {
    if (typeof v === "string" && v) hashes.push(v);
  };
  if (e.type === "NotebookBatchEnded") pushStr(d.reportDigest);
  else if (e.type === "NotebookSaved") pushStr(d.digest);
  else if (e.type === "SkillCopied") {
    if (Array.isArray(d.files)) {
      for (const file of d.files) if (isRecord(file)) pushStr(file.digest);
    }
  } else if (e.type === "LeanFileChecked") {
    pushStr(d.sourceDigest);
    pushStr(d.reportDigest);
  } else if (e.type === "WorktreeGitIntent") {
    if (Array.isArray(d.objects)) for (const h of d.objects) pushStr(h);
    if (Array.isArray(d.files)) {
      for (const file of d.files) {
        if (isRecord(file)) {
          pushStr(file.primary);
          pushStr(file.experiment);
        }
      }
    }
  } else if (e.type === "WorktreeApplyRequested") {
    if (Array.isArray(d.files)) {
      for (const file of d.files) {
        if (isRecord(file)) {
          pushStr(file.primary);
          pushStr(file.experiment);
        }
      }
    }
  } else if (e.type === "WorktreeRequested") {
    pushStr(d.snapshot);
    if (Array.isArray(d.objects)) for (const h of d.objects) pushStr(h);
  } else if (e.type === "TargetChanged" || e.type === "BindingTargetChanged") {
    pushStr(d.target);
  } else if (e.type === "RunRequested") {
    for (const k of ["target", "source", "environment"]) pushStr(d[k]);
    const snap = d.snapshot as FrozenSnapshot | undefined;
    if (isRecord(snap)) {
      if (isRecord(snap.entrypoint)) pushStr(snap.entrypoint.digest);
      if (Array.isArray(snap.inputs)) {
        for (const inp of snap.inputs) if (isRecord(inp)) pushStr(inp.digest);
      }
    }
  } else if (e.type === "AttemptChunkCommitted") {
    pushStr(d.digest);
  } else if (e.type === "AttemptTerminal") {
    if (Array.isArray(d.outputs)) {
      for (const out of d.outputs) if (isRecord(out)) pushStr(out.digest);
    }
  } else if (e.type === "ResultCommitted") {
    pushStr(d.manifest);
  } else if (e.type === "VerificationRecorded") {
    const check = d.check as Partial<VerificationCheck> | undefined;
    if (isRecord(check)) {
      pushStr(check.sourceDigest);
      pushStr(check.envDigest);
    }
  } else if (e.type === "AdversarialReviewRecorded") {
    pushStr(d.summaryDigest);
    if (Array.isArray(d.evidenceDigests)) {
      for (const h of d.evidenceDigests) pushStr(h);
    }
  } else if (e.type === "TurnStarted") {
    pushStr(d.promptDigest);
  } else if (e.type === "TurnCompleted") {
    pushStr(d.responseDigest);
  } else if (["DatasetRegistered", "DatasetRevisionAdded"].includes(e.type)) {
    if (isRecord(d.data) && d.data.packaged) pushStr(d.digest);
  } else if (publicationEvents.includes(e.type) || e.type === "EpistemicNodeRecorded") {
    if (e.type === "LibraryAttachmentRegistered" && isRecord(d.data) && !d.data.materialKind) pushStr(d.data.pdfDigest);
    pushStr(d.digest);
  }
  return hashes;
}

/** The project is intact, but this build cannot read it. */
function projectTooNew(found: string) {
  return new ServiceError(
    "PROJECT_TOO_NEW",
    `This project was saved by a newer version of ADEPT Science (${found}). Update ADEPT Science to open it.`,
  );
}

type LoadedEventEntry = {
  sourceLabel: string;
  event: EventRecord;
};

export class Project {
  readonly root: string;
  readonly dir: string;
  readonly projectId: string;
  readonly lastOpenMode: "incremental" | "rebuilt";
  readonly warmStartMethod: "snapshot-delta" | "full-replay";
  readonly replayedIntoIndex: number;
  lastSyncRowsWritten = 0;
  private state: ProjectState;
  private needsRecovery = false;
  private closed = false;
  private lock: DatabaseSync;
  private index!: DatabaseSync;
  private boundary: (b: Boundary, kind: string) => void;
  private commitListeners = new Set<(e: EventRecord) => void>();
  private readonly segmentMaxEvents: number;
  private readonly segmentMaxBytes: number;
  private activeSegmentIndex = 1;
  private activeSegmentEvents = 0;
  private activeSegmentBytes = 0;

  constructor(
    root: string,
    boundary: (b: Boundary, kind: string) => void = () => {},
    archiveId?: string,
    options: ProjectOptions = {},
  ) {
    this.root = path.resolve(root);
    this.dir = path.resolve(root, ".adept");
    this.boundary = boundary;
    this.segmentMaxEvents = Math.max(1, options.segmentMaxEvents ?? DEFAULT_SEGMENT_MAX_EVENTS);
    this.segmentMaxBytes = Math.max(256, options.segmentMaxBytes ?? DEFAULT_SEGMENT_MAX_BYTES);

    const expectedId = options.expectedProjectId;
    const identity = path.join(this.dir, "project.json");
    const notFound = () => new ServiceError("PROJECT_NOT_FOUND", "No ADEPT project in this directory: " + this.root);
    refuseLinks(this.dir);
    if (expectedId !== undefined && !fs.existsSync(identity)) throw notFound();
    if (expectedId === undefined) {
      for (const part of ["events", "objects/sha256"]) {
        fs.mkdirSync(path.join(this.dir, part), { recursive: true });
      }
    } else {
      // An existing project only gets missing subfolders back, one level at a time, so a `.adept` (or root)
      // that disappears meanwhile is never recreated: mkdir then fails with ENOENT.
      for (const part of ["events", "objects", "objects/sha256"]) {
        try {
          fs.mkdirSync(path.join(this.dir, part));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT") throw notFound();
          if (code !== "EEXIST") throw error;
        }
      }
    }
    this.lock = new DatabaseSync(path.join(this.dir, "writer.sqlite"));
    const indexPath = path.join(this.dir, "index.sqlite");
    let indexExisted = true;
    try {
      this.lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
      if (expectedId !== undefined) {
        if (!fs.existsSync(identity)) throw notFound();
        const found = JSON.parse(fs.readFileSync(identity, "utf8"))?.projectId;
        if (found !== expectedId) {
          throw new ServiceError(
            "PROJECT_MISMATCH",
            `Directory now holds another project (expected ${expectedId}): ${this.root}`,
          );
        }
      }
      const meta = fs.existsSync(identity)
        ? JSON.parse(fs.readFileSync(identity, "utf8"))
        : { schema: 2, projectId: archiveId ?? randomUUID(), journalFormat: "segmented" };
      if (Number.isInteger(meta.schema) && meta.schema > 2) throw projectTooNew("project schema " + meta.schema);
      if (
        meta.schema !== 2 ||
        typeof meta.projectId !== "string" ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(meta.projectId)
      ) {
        throw Error("Invalid project identity");
      }
      this.projectId = meta.projectId;
      this.state = createProjectState(this.projectId);

      // The index is a cache that is emptied and rebuilt. A link here is refused above; one that was put here since then
      // could lead to another database.
      for (const file of [indexPath, indexPath + "-wal", indexPath + "-shm"]) {
        if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) fs.rmSync(file);
      }
      indexExisted = fs.existsSync(indexPath);
      this.index = new DatabaseSync(indexPath);
      this.index.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS timeline(seq INTEGER PRIMARY KEY, kind TEXT, request TEXT UNIQUE);
        CREATE TABLE IF NOT EXISTS projection(id INTEGER PRIMARY KEY CHECK(id=1), sequence INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS projection_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS graph_nodes(id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, status TEXT, freshness TEXT, updated_seq INTEGER NOT NULL, data_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS graph_edges(id TEXT PRIMARY KEY, kind TEXT NOT NULL, from_node TEXT NOT NULL, to_node TEXT NOT NULL, created_seq INTEGER NOT NULL, data_json TEXT);
        CREATE TABLE IF NOT EXISTS bindings(binding_id TEXT PRIMARY KEY, label TEXT NOT NULL, target TEXT NOT NULL, accepted TEXT, data_json TEXT NOT NULL);
      `);

      // Fast O(Delta) warm open using snapshot-head.json + byte cursor when index & snapshot match.
      const snapshotPath = path.join(this.dir, "snapshot-head.json");
      let usedSnapshotDelta = false;
      let newlyIndexed = 0;
      // Another build wrote the caches: the same events may give another graph now.
      let otherFormat = false;

      if (indexExisted && fs.existsSync(snapshotPath)) {
        try {
          const projRow = this.index.prepare("SELECT sequence FROM projection WHERE id=1").get() as
            { sequence?: number } | undefined;
          const countRow = this.index.prepare("SELECT COUNT(*) AS n FROM timeline").get() as { n?: number } | undefined;
          const metaProject = this.index.prepare("SELECT value FROM projection_meta WHERE key='project_id'").get() as
            { value?: string } | undefined;
          const metaHead = this.index
            .prepare("SELECT value FROM projection_meta WHERE key='head_fingerprint'")
            .get() as { value?: string } | undefined;
          const metaSchema = this.index.prepare("SELECT value FROM projection_meta WHERE key='index_schema'").get() as
            { value?: string } | undefined;

          const snap = JSON.parse(fs.readFileSync(snapshotPath, "utf8"));
          otherFormat = snap?.schema !== CHECKPOINT_SCHEMA;
          const seq = typeof projRow?.sequence === "number" ? projRow.sequence : -1;
          const count = typeof countRow?.n === "number" ? countRow.n : -1;
          const segPath = path.join(this.dir, "events", segmentFileName(Number(snap?.activeSegmentIndex ?? 1)));
          const segBuf = fs.existsSync(segPath) ? fs.readFileSync(segPath) : Buffer.alloc(0);
          const segSize = segBuf.length;
          const prefixDigestOk =
            snap?.activeSegmentBytes === 0 ||
            (typeof snap?.activeSegmentDigest === "string" &&
              segSize >= snap.activeSegmentBytes &&
              digest(segBuf.subarray(0, snap.activeSegmentBytes)) === snap.activeSegmentDigest);

          if (
            metaSchema?.value === "v063b" &&
            snap?.schema === CHECKPOINT_SCHEMA &&
            snap.projectId === this.projectId &&
            metaProject?.value === this.projectId &&
            seq >= 0 &&
            seq === count &&
            snap.headSeq === seq &&
            (seq === 0 || snap.headFingerprint === metaHead?.value) &&
            typeof snap.activeSegmentIndex === "number" &&
            typeof snap.activeSegmentBytes === "number" &&
            (seq === 0 || (segSize >= snap.activeSegmentBytes && prefixDigestOk))
          ) {
            this.state = deserializeProjectState(snap.state);
            // FUN-02 (#79): snapshots written before Receipt.at existed hold receipts without a time.
            backfillReceiptTimes(this.state);
            this.activeSegmentIndex = snap.activeSegmentIndex;
            this.activeSegmentEvents = Number(snap.activeSegmentEvents ?? 0);
            this.activeSegmentBytes = snap.activeSegmentBytes;

            const deltaEntries = this.readDeltaSegmentEntries(snap.activeSegmentIndex, snap.activeSegmentBytes);
            if (deltaEntries.length > 0) {
              this.index.exec("BEGIN");
              try {
                const startSeq = this.state.events.length + 1;
                for (const entry of deltaEntries) {
                  const resolvedManifest = this.validate(entry.event, true);
                  applyDomainEvent(this.state, entry.event, resolvedManifest);
                  this.indexEvent(entry.event);
                  newlyIndexed++;
                }
                this.syncGraphTablesIncremental(startSeq);
                this.index.exec("COMMIT");
              } catch (err) {
                try {
                  this.index.exec("ROLLBACK");
                } catch {
                  // No open transaction to roll back; the original error is rethrown below.
                }
                throw err;
              }
            }
            usedSnapshotDelta = true;
          }
        } catch {
          // Fall back cleanly to full replay on missing/stale/corrupt snapshot-head.json or modified segment bytes,
          // so full replay reports exact line numbers and checksum diagnostics.
          this.state = createProjectState(this.projectId);
          usedSnapshotDelta = false;
          newlyIndexed = 0;
        }
      }

      if (usedSnapshotDelta) {
        this.lastOpenMode = "incremental";
        this.warmStartMethod = "snapshot-delta";
        this.replayedIntoIndex = newlyIndexed;
        if (!fs.existsSync(identity)) publishFile(identity, Buffer.from(JSON.stringify(meta)));
        return;
      }

      this.warmStartMethod = "full-replay";
      const loaded = this.readAllJournalEntries();

      // Determine whether existing SQLite index is clean and eligible for incremental catch-up.
      let appliedSeq = 0;
      let canIncremental = false;
      if (indexExisted) {
        const projRow = this.index.prepare("SELECT sequence FROM projection WHERE id=1").get() as
          { sequence?: number } | undefined;
        const countRow = this.index.prepare("SELECT COUNT(*) AS n FROM timeline").get() as { n?: number } | undefined;
        const metaProject = this.index.prepare("SELECT value FROM projection_meta WHERE key='project_id'").get() as
          { value?: string } | undefined;
        const metaHead = this.index.prepare("SELECT value FROM projection_meta WHERE key='head_fingerprint'").get() as
          { value?: string } | undefined;
        const metaSchema = this.index.prepare("SELECT value FROM projection_meta WHERE key='index_schema'").get() as
          { value?: string } | undefined;

        const seq = typeof projRow?.sequence === "number" ? projRow.sequence : -1;
        const count = typeof countRow?.n === "number" ? countRow.n : -1;
        if (
          metaSchema?.value === "v063b" &&
          seq >= 0 &&
          seq === count &&
          seq <= loaded.length &&
          metaProject?.value === this.projectId
        ) {
          if (seq === 0) {
            canIncremental = true;
            appliedSeq = 0;
          } else {
            const headEvent = loaded[seq - 1]?.event;
            if (headEvent && headEvent.fingerprint === metaHead?.value) {
              canIncremental = true;
              appliedSeq = seq;
            }
          }
        }
      }

      this.lastOpenMode = canIncremental ? "incremental" : "rebuilt";

      if (!canIncremental) {
        this.index.exec(`
          BEGIN;
          DELETE FROM timeline;
          DELETE FROM graph_nodes;
          DELETE FROM graph_edges;
          DELETE FROM bindings;
          INSERT OR REPLACE INTO projection VALUES(1,0);
        `);
        this.setMeta("project_id", this.projectId);
        this.setMeta("head_fingerprint", "");
        this.setMeta("index_schema", "v063b");
      } else if (appliedSeq < loaded.length || otherFormat) {
        this.index.exec("BEGIN");
      }

      try {
        for (const entry of loaded) {
          try {
            const expectedSeq = this.state.events.length + 1;
            const verifyFullBytes = !canIncremental || expectedSeq > appliedSeq;
            const resolvedManifest = this.validate(entry.event, verifyFullBytes);
            applyDomainEvent(this.state, entry.event, resolvedManifest);
            if (!canIncremental || expectedSeq > appliedSeq) {
              this.indexEvent(entry.event);
              newlyIndexed++;
            }
          } catch (error) {
            const source = "events/" + entry.sourceLabel;
            if (error instanceof UnknownEventError) throw projectTooNew(`${source}: ${error.message}`);
            throw Error(`Cannot replay ${source}: ${(error as Error).message}`);
          }
        }
        if (!canIncremental || otherFormat) {
          this.syncGraphTablesFull();
          this.index.exec("COMMIT");
        } else if (appliedSeq < loaded.length) {
          this.syncGraphTablesIncremental(appliedSeq + 1);
          this.index.exec("COMMIT");
        }
      } catch (err) {
        try {
          this.index.exec("ROLLBACK");
        } catch {
          // No open transaction to roll back; the original error is rethrown below.
        }
        throw err;
      }

      this.replayedIntoIndex = newlyIndexed;
      if (!fs.existsSync(identity)) publishFile(identity, Buffer.from(JSON.stringify(meta)));
    } catch (e) {
      this.index?.close();
      // A project that did not open stays as it was, without the cache that this attempt created.
      try {
        if (!indexExisted) fs.rmSync(indexPath, { force: true });
      } catch {
        // An empty index does no harm: the next open rebuilds it.
      }
      this.lock.close();
      throw e;
    }
  }

  private readDeltaSegmentEntries(startSegIndex: number, startByteOffset: number): LoadedEventEntry[] {
    const eventsDir = path.join(this.dir, "events");
    const names = fs.readdirSync(eventsDir);
    const segmentFiles = names
      .filter(n => SEGMENT_FILE_RE.test(n))
      .map(n => ({ name: n, num: Number(SEGMENT_FILE_RE.exec(n)![1]) }))
      .filter(s => s.num >= startSegIndex)
      .sort((a, b) => a.num - b.num);

    const entries: LoadedEventEntry[] = [];
    for (const seg of segmentFiles) {
      const fullPath = path.join(eventsDir, seg.name);
      const rawBuf = fs.readFileSync(fullPath);
      const slice = seg.num === startSegIndex ? rawBuf.subarray(startByteOffset) : rawBuf;
      if (slice.length === 0) continue;
      const rawText = slice.toString("utf8");
      if (rawText.length > 0 && !rawText.endsWith("\n")) {
        throw new ServiceError(
          "CORRUPT_STORE",
          `Cannot replay events/${seg.name}: torn trailing journal line without newline terminator`,
        );
      }
      const lines = rawText.split("\n");
      let countInSeg = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        try {
          const event = JSON.parse(line) as EventRecord;
          entries.push({ sourceLabel: `${seg.name}:+${i + 1}`, event });
          countInSeg++;
        } catch (err) {
          throw new ServiceError(
            "CORRUPT_STORE",
            `Cannot replay events/${seg.name}:+${i + 1}: corrupt JSON line (${(err as Error).message})`,
          );
        }
      }
      this.activeSegmentIndex = seg.num;
      this.activeSegmentEvents = seg.num === startSegIndex ? this.activeSegmentEvents + countInSeg : countInSeg;
      this.activeSegmentBytes = rawBuf.length;
    }
    return entries;
  }

  private readAllJournalEntries(): LoadedEventEntry[] {
    const eventsDir = path.join(this.dir, "events");
    const names = fs.readdirSync(eventsDir);
    const segmentFiles = names
      .filter(n => SEGMENT_FILE_RE.test(n))
      .sort((a, b) => Number(SEGMENT_FILE_RE.exec(a)![1]) - Number(SEGMENT_FILE_RE.exec(b)![1]));

    const entries: LoadedEventEntry[] = [];
    let lastSegIndex = 1;
    let lastSegEvents = 0;
    let lastSegBytes = 0;

    for (const segName of segmentFiles) {
      const segNum = Number(SEGMENT_FILE_RE.exec(segName)![1]);
      const fullPath = path.join(eventsDir, segName);
      const rawBuf = fs.readFileSync(fullPath);
      const rawText = rawBuf.toString("utf8");
      if (rawText.length > 0 && !rawText.endsWith("\n")) {
        throw new ServiceError(
          "CORRUPT_STORE",
          `Cannot replay events/${segName}: torn trailing journal line without newline terminator`,
        );
      }
      const lines = rawText.split("\n");
      let countInSeg = 0;
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        try {
          const event = JSON.parse(line) as EventRecord;
          entries.push({ sourceLabel: `${segName}:${i + 1}`, event });
          countInSeg++;
        } catch (err) {
          throw new ServiceError(
            "CORRUPT_STORE",
            `Cannot replay events/${segName}:${i + 1}: corrupt JSON line (${(err as Error).message})`,
          );
        }
      }
      lastSegIndex = segNum;
      lastSegEvents = countInSeg;
      lastSegBytes = rawBuf.length;
    }

    this.activeSegmentIndex = lastSegIndex;
    this.activeSegmentEvents = lastSegEvents;
    this.activeSegmentBytes = lastSegBytes;
    return entries;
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
  get bindings() {
    return this.state.bindings;
  }
  get verifications() {
    return this.state.verifications;
  }
  get adversarialReviews() {
    return this.state.adversarialReviews;
  }
  get objections() {
    return this.state.objections;
  }
  get plans() {
    return this.state.plans;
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

  checkpoint() {
    if (!this.closed) this.writeCheckpoint();
  }

  private writeCheckpoint() {
    if (this.needsRecovery) return;
    try {
      const head = this.state.events.at(-1);
      const snapshotPath = path.join(this.dir, "snapshot-head.json");
      const segPath = path.join(this.dir, "events", segmentFileName(this.activeSegmentIndex));
      let activeSegmentDigest = "";
      if (this.activeSegmentBytes > 0 && fs.existsSync(segPath)) {
        const segBuf = fs.readFileSync(segPath);
        if (segBuf.length >= this.activeSegmentBytes) {
          activeSegmentDigest = digest(segBuf.subarray(0, this.activeSegmentBytes));
        }
      }
      publishFile(
        snapshotPath,
        Buffer.from(
          JSON.stringify({
            schema: CHECKPOINT_SCHEMA,
            projectId: this.projectId,
            headSeq: this.state.events.length,
            headFingerprint: head?.fingerprint ?? "",
            activeSegmentIndex: this.activeSegmentIndex,
            activeSegmentEvents: this.activeSegmentEvents,
            activeSegmentBytes: this.activeSegmentBytes,
            activeSegmentDigest,
            state: serializeProjectState(this.state),
          }),
        ),
      );
    } catch {
      // The checkpoint is only a cache: without it the next open replays the journal.
    }
  }

  /** Late reads still work after this, but nothing is written any more: the lock is free for another process. */
  close() {
    if (this.closed) return;
    this.closed = true;
    try {
      this.writeCheckpoint();
      this.index.close();
    } finally {
      this.lock.close();
    }
  }

  /** Without the lock an event would get a sequence number that the next owner of the project also uses. */
  private assertOpen() {
    if (this.closed) {
      throw new ServiceError("PROJECT_NOT_OPEN", "Project was closed before this could be saved: " + this.root);
    }
  }

  assertHealthy() {
    if (this.needsRecovery) {
      throw new ServiceError("RECOVERY_REQUIRED", "Reopen the project to recover the committed journal");
    }
  }

  private setMeta(key: string, value: string) {
    this.index.prepare("INSERT OR REPLACE INTO projection_meta(key, value) VALUES (?, ?)").run(key, value);
  }

  private shardedObjectFile(hash: string): string {
    checkHash(hash);
    return path.join(this.dir, "objects", "sha256", hash.slice(0, 2), hash);
  }

  private resolveObjectFile(hash: string) {
    return this.shardedObjectFile(hash);
  }

  put(bytes: Buffer): string {
    const hash = digest(bytes);
    const file = this.shardedObjectFile(hash);
    if (fs.existsSync(file)) {
      if (digest(fs.readFileSync(file)) !== hash) throw Error("Corrupt local object " + hash);
    } else {
      this.assertOpen();
      publishFile(file, bytes);
    }
    return hash;
  }

  json(value: unknown): string {
    return this.put(Buffer.from(canonical(value)));
  }

  copyObject(hash: string, destination: string) {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid object digest");
    fs.copyFileSync(this.resolveObjectFile(hash), destination, fs.constants.COPYFILE_EXCL);
  }

  objectByteLength(hash: string): number {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error("Invalid object digest");
    return fs.statSync(this.resolveObjectFile(hash)).size;
  }

  /** The digests come from the journal, so an object that is not there is damage, too. */
  bytes(hash: string): Buffer {
    const file = this.resolveObjectFile(hash);
    let data: Buffer;
    try {
      data = fs.readFileSync(file);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "unknown error";
      throw new ServiceError("CORRUPT_STORE", `Unreadable local object ${hash}: ${code}`);
    }
    if (digest(data) !== hash) throw new ServiceError("CORRUPT_STORE", "Corrupt local object " + hash);
    return data;
  }

  private assertObjectPresent(hash: string, verifyBytes: boolean, label?: string) {
    const file = this.resolveObjectFile(hash);
    if (!fs.existsSync(file)) {
      throw new ServiceError(
        "CORRUPT_STORE",
        label ? `Missing local CAS object for ${label}: ${hash}` : `Missing local CAS object ${hash}`,
        { digest: hash, ...(label ? { label } : {}) },
      );
    }
    if (verifyBytes) {
      try {
        const fd = fs.openSync(file, "r");
        try {
          const sha = createHash("sha256"),
            scratch = Buffer.allocUnsafe(65536);
          let count: number;
          while ((count = fs.readSync(fd, scratch, 0, scratch.length, null)) > 0)
            sha.update(scratch.subarray(0, count));
          if (sha.digest("hex") !== hash) throw Error("SHA-256 mismatch");
        } finally {
          fs.closeSync(fd);
        }
      } catch (err) {
        if (err instanceof ServiceError) throw err;
        throw new ServiceError(
          "CORRUPT_STORE",
          label ? `Corrupt local object for ${label}: ${hash}` : `Corrupt local object ${hash}`,
          { digest: hash, ...(label ? { label } : {}) },
        );
      }
    }
  }

  private validate(e: EventRecord, verifyBytes: boolean): ResultManifest | undefined {
    if (e.seq !== this.state.events.length + 1) throw Error("Journal sequence mismatch");
    const schema: number = e.schema;
    if (!(Number.isInteger(schema) && schema >= 2)) throw Error("Unsupported event schema");
    {
      const { checksum, ...rest } = e;
      if (
        e.projectId !== this.projectId ||
        !identifier(e.eventId) ||
        !identifier(e.actor) ||
        checksum !== digest(canonical(rest))
      ) {
        throw Error("Invalid event identity or checksum");
      }
    }
    // After the checksum: only an intact record tells which build wrote it. One of schema 3 is known only where it belongs.
    if (schema > eventSchemaOf(this.state, e)) throw new UnknownEventError("event schema " + schema);
    const d = e.data;
    if (e.fingerprint !== digest(canonical({ type: e.type, data: d }))) {
      throw Error("Journal fingerprint mismatch");
    }

    let resolvedManifest: ResultManifest | undefined;
    if (e.type === "ResultCommitted") {
      const manifestHash = String(d.manifest);
      this.assertObjectPresent(manifestHash, verifyBytes, "manifest");
      const raw = verifyBytes ? this.bytes(manifestHash) : fs.readFileSync(this.resolveObjectFile(manifestHash));
      resolvedManifest = JSON.parse(raw.toString()) as ResultManifest;
      if (!resultManifestV2Schema.safeParse(resolvedManifest).success)
        throw new ServiceError("CORRUPT_STORE", "Invalid scientific manifest or provenance");
      for (const [key, hash] of manifestObjects(resolvedManifest)) this.assertObjectPresent(hash, verifyBytes, key);
      validateDomainEvent(this.state, e, resolvedManifest);
    } else {
      validateDomainEvent(this.state, e, resolvedManifest);
      for (const h of collectEventHashes(e)) {
        this.assertObjectPresent(h, verifyBytes);
      }
    }

    return resolvedManifest;
  }

  private indexEvent(e: EventRecord) {
    this.index.prepare("INSERT INTO timeline VALUES (?,?,?)").run(e.seq, e.type, e.requestId);
    this.index.prepare("UPDATE projection SET sequence=? WHERE id=1").run(e.seq);
    this.setMeta("project_id", this.projectId);
    this.setMeta("head_fingerprint", e.fingerprint);
    this.setMeta("index_schema", "v063b");
  }

  private syncGraphTablesFull() {
    this.index.exec("DELETE FROM graph_nodes; DELETE FROM graph_edges; DELETE FROM bindings;");
    let rows = 0;
    const insNode = this.index.prepare(
      "INSERT INTO graph_nodes(id, kind, label, status, freshness, updated_seq, data_json) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    for (const n of this.state.nodes.values()) {
      insNode.run(n.id, n.kind, n.label, n.status ?? null, n.freshness ?? null, n.updatedSeq, JSON.stringify(n.data));
      rows++;
    }
    const serializeEdgeData = (ed: GraphEdge): string | null => {
      const hasMeta = Boolean(ed.data || ed.scope || ed.withdrawnAt !== undefined || ed.compatibleWith?.length);
      if (!hasMeta) return null;
      return JSON.stringify({
        ...(ed.data ?? {}),
        ...(ed.scope ? { scope: ed.scope } : {}),
        ...(ed.withdrawnAt !== undefined ? { withdrawnAt: ed.withdrawnAt } : {}),
        ...(ed.compatibleWith?.length ? { compatibleWith: ed.compatibleWith } : {}),
      });
    };
    const insEdge = this.index.prepare(
      "INSERT INTO graph_edges(id, kind, from_node, to_node, created_seq, data_json) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const ed of this.state.edges.values()) {
      insEdge.run(ed.id, ed.kind, ed.from, ed.to, ed.createdSeq, serializeEdgeData(ed));
      rows++;
    }
    const insBind = this.index.prepare(
      "INSERT INTO bindings(binding_id, label, target, accepted, data_json) VALUES (?, ?, ?, ?, ?)",
    );
    for (const b of this.state.bindings.values()) {
      insBind.run(b.bindingId, b.label, b.target, b.accepted, JSON.stringify(b));
      rows++;
    }
    this.lastSyncRowsWritten = rows;
  }

  private syncGraphTablesIncremental(minSeq: number) {
    let rows = 0;
    const upsertNode = this.index.prepare(`
      INSERT INTO graph_nodes(id, kind, label, status, freshness, updated_seq, data_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        label = excluded.label,
        status = excluded.status,
        freshness = excluded.freshness,
        updated_seq = excluded.updated_seq,
        data_json = excluded.data_json
    `);
    for (const n of this.state.nodes.values()) {
      if (n.updatedSeq >= minSeq) {
        upsertNode.run(
          n.id,
          n.kind,
          n.label,
          n.status ?? null,
          n.freshness ?? null,
          n.updatedSeq,
          JSON.stringify(n.data),
        );
        rows++;
      }
    }
    // The same edge comes again when a withdrawn candidate is accepted or withdrawn once more: then the state has the new one.
    const insertEdge = this.index.prepare(`
      INSERT INTO graph_edges(id, kind, from_node, to_node, created_seq, data_json) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET created_seq = excluded.created_seq, data_json = excluded.data_json
    `);
    const hasScopeChange = this.state.events.some(ev => ev.seq >= minSeq && ev.type === "GraphScopeChanged");
    for (const ed of this.state.edges.values()) {
      if (ed.createdSeq >= minSeq || (hasScopeChange && ed.scope)) {
        const hasMeta = Boolean(ed.data || ed.scope || ed.withdrawnAt !== undefined || ed.compatibleWith?.length);
        const dataJson = hasMeta
          ? JSON.stringify({
              ...(ed.data ?? {}),
              ...(ed.scope ? { scope: ed.scope } : {}),
              ...(ed.withdrawnAt !== undefined ? { withdrawnAt: ed.withdrawnAt } : {}),
              ...(ed.compatibleWith?.length ? { compatibleWith: ed.compatibleWith } : {}),
            })
          : null;
        insertEdge.run(ed.id, ed.kind, ed.from, ed.to, ed.createdSeq, dataJson);
        rows++;
      }
    }
    // Remove superseded manifest-* mirror check rows from SQLite when VerificationRecorded replaces them
    const staleManifestRows = this.index
      .prepare("SELECT id FROM graph_nodes WHERE kind = 'check' AND id LIKE 'check:%:manifest-%'")
      .all() as Array<{ id: string }>;
    if (staleManifestRows.length > 0) {
      const delNode = this.index.prepare("DELETE FROM graph_nodes WHERE id = ?");
      const delEdge = this.index.prepare("DELETE FROM graph_edges WHERE from_node = ? OR to_node = ?");
      for (const row of staleManifestRows) {
        if (!this.state.nodes.has(row.id)) {
          delNode.run(row.id);
          delEdge.run(row.id, row.id);
          rows++;
        }
      }
    }
    const upsertBind = this.index.prepare(`
      INSERT INTO bindings(binding_id, label, target, accepted, data_json)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(binding_id) DO UPDATE SET
        label = excluded.label,
        target = excluded.target,
        accepted = excluded.accepted,
        data_json = excluded.data_json
    `);
    for (const b of this.state.bindings.values()) {
      const bindNode = this.state.nodes.get(`binding:${b.bindingId}`);
      // A decision that publishes nothing changes the binding without its node.
      const decidedSeq = b.decisionHistory.at(-1)?.seq ?? 0;
      if (!bindNode || bindNode.updatedSeq >= minSeq || decidedSeq >= minSeq) {
        upsertBind.run(b.bindingId, b.label, b.target, b.accepted, JSON.stringify(b));
        rows++;
      }
    }
    this.lastSyncRowsWritten = rows;
  }

  private appendToSegment(e: EventRecord) {
    const eventsDir = path.join(this.dir, "events");
    const lineBuf = Buffer.from(JSON.stringify(e) + "\n", "utf8");
    if (
      this.activeSegmentEvents > 0 &&
      (this.activeSegmentEvents >= this.segmentMaxEvents ||
        this.activeSegmentBytes + lineBuf.length > this.segmentMaxBytes)
    ) {
      this.activeSegmentIndex++;
      this.activeSegmentEvents = 0;
      this.activeSegmentBytes = 0;
    }
    const segPath = path.join(eventsDir, segmentFileName(this.activeSegmentIndex));
    const existed = fs.existsSync(segPath);
    const fd = fs.openSync(segPath, "a", 0o600);
    try {
      fs.writeFileSync(fd, lineBuf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!existed) syncDir(eventsDir);
    this.activeSegmentEvents++;
    this.activeSegmentBytes += lineBuf.length;
  }

  commit({ requestId, type, data }: Command) {
    this.assertHealthy();
    // The ID can come from a client unchecked. One that the SQLite index cannot store would fail after the event is in
    // the journal, and the project could not be opened again.
    if (typeof requestId !== "string") throw new ServiceError("INVALID_REQUEST", "requestId must be a string");
    const fingerprint = digest(canonical({ type, data }));
    const prior = this.state.requests.get(requestId);
    if (prior) {
      if (prior.fingerprint === fingerprint) return prior;
      throw new ServiceError("REQUEST_ID_REUSED", "Request identity conflict for " + requestId);
    }
    const original = {
      schema: eventSchemaOf(this.state, { type, data }),
      projectId: this.projectId,
      eventId: randomUUID(),
      actor: userInfo().username,
      ts: new Date().toISOString(),
      seq: this.state.events.length + 1,
      requestId,
      type,
      data,
      fingerprint,
    };
    return this.append({ ...original, checksum: digest(canonical(original)) });
  }

  private append(e: EventRecord) {
    this.assertOpen();
    const { type } = e;
    const resolvedManifest = this.validate(e, true);
    try {
      this.appendToSegment(e);
      this.boundary(type === "RunRequested" ? "intent" : "event", type);
      this.index.exec("BEGIN");
      this.indexEvent(e);
      applyDomainEvent(this.state, e, resolvedManifest);
      this.syncGraphTablesIncremental(e.seq);
      this.index.exec("COMMIT");
    } catch (error) {
      try {
        this.index.exec("ROLLBACK");
      } catch {
        // No open transaction to roll back; the original error is rethrown below.
      }
      this.needsRecovery = true;
      throw new ServiceError("RECOVERY_REQUIRED", "Reopen project after write failure: " + (error as Error).message);
    }
    this.boundary("index", type);
    this.boundary("ack", type);
    if (e.seq % 100 === 0) this.checkpoint();
    for (const listener of this.commitListeners) {
      try {
        listener(e);
      } catch {
        // A failing listener must not undo or block a commit that is already durable.
      }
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
          ...(r.bindingId === bindingId ? {} : { bindingId: r.bindingId }),
          attempt: r.candidate,
          expectedTarget: r.expectedTarget,
          expectedAccepted: r.expectedAccepted,
          ...(r.reason === undefined ? {} : { reason: r.reason }),
        },
      }),
    );
  }

  reviewBinding(value: unknown) {
    const r = bindingReviewCommand(value);
    this.checkProject(r.projectId);
    return receiptFromEvent(
      this.projectId,
      this.commit({
        requestId: r.requestId,
        type: r.decision,
        data: {
          ...(r.bindingId === bindingId ? {} : { bindingId: r.bindingId }),
          attempt: r.candidate,
          expectedTarget: r.expectedTarget,
          expectedAccepted: r.expectedAccepted,
          ...(r.reason === undefined ? {} : { reason: r.reason }),
        },
      }),
    );
  }

  /** Withdraws the decision in force on a candidate with an event of its own (#110). The decision stays in the journal. */
  withdrawDecision(value: unknown): WithdrawalReceipt {
    const w = bindingWithdrawCommand(value);
    this.checkProject(w.projectId);
    // From the journal and not from the state: a repeated request finds the same decision after its withdrawal too, so it
    // has the same fingerprint and gets the same receipt. Without such an event the validation refuses it.
    const withdrawn = this.state.events.find(e => e.eventId === w.withdrawnEventId);
    return withdrawalReceiptFromEvent(
      this.projectId,
      this.commit({
        requestId: w.requestId,
        type: "BindingDecisionWithdrawn",
        data: {
          ...(w.bindingId === bindingId ? {} : { bindingId: w.bindingId }),
          attempt: w.candidate,
          withdrawnEventId: w.withdrawnEventId,
          withdrawnSeq: withdrawn?.seq ?? null,
          previousDecision: withdrawn?.type ?? null,
          expectedTarget: w.expectedTarget,
          expectedAccepted: w.expectedAccepted,
          reason: w.reason,
        },
      }),
    );
  }

  recordVerification(requestId: string, check: VerificationCheckInput) {
    return this.commit({
      requestId,
      type: "VerificationRecorded",
      data: { checkId: check.checkId, attempt: check.targetAttempt, bindingId: check.bindingId, check },
    });
  }

  recordAdversarialReview(
    requestId: string,
    payload: {
      reviewId: string;
      attempt: string;
      bindingId?: string | null;
      origin?: "harness_dispatch" | "manual_import";
      reviewerProfileId: string;
      reviewerModel?: string | null;
      requestedModel?: string | null;
      resolvedModel?: string | null;
      modelSelectionVerified?: boolean;
      reviewerSessionId?: string | null;
      reviewerTurnId?: string | null;
      evidencePacketDigest?: string | null;
      verdict: "approve" | "request-changes" | "reject" | "inconclusive" | "invalid";
      summary: string;
      evidenceDigests?: string[] | null;
      objections?: Array<{
        objectionId: string;
        severity: "blocking" | "major" | "minor" | "note";
        category: "units" | "math" | "numerical" | "provenance" | "methodology";
        summary: string;
      }> | null;
    },
  ) {
    const summaryDigest = this.put(Buffer.from(payload.summary, "utf8"));
    return this.commit({
      requestId,
      type: "AdversarialReviewRecorded",
      data: {
        reviewId: payload.reviewId,
        attempt: payload.attempt,
        bindingId: payload.bindingId ?? bindingId,
        origin: payload.origin ?? "manual_import",
        reviewerProfileId: payload.reviewerProfileId,
        ...(payload.reviewerModel !== undefined ? { reviewerModel: payload.reviewerModel } : {}),
        ...(payload.requestedModel !== undefined ? { requestedModel: payload.requestedModel } : {}),
        ...(payload.resolvedModel !== undefined ? { resolvedModel: payload.resolvedModel } : {}),
        ...(payload.modelSelectionVerified !== undefined
          ? { modelSelectionVerified: payload.modelSelectionVerified }
          : {}),
        ...(payload.reviewerSessionId !== undefined ? { reviewerSessionId: payload.reviewerSessionId } : {}),
        ...(payload.reviewerTurnId !== undefined ? { reviewerTurnId: payload.reviewerTurnId } : {}),
        ...(payload.evidencePacketDigest ? { evidencePacketDigest: payload.evidencePacketDigest } : {}),
        verdict: payload.verdict,
        summary: payload.summary,
        summaryDigest,
        evidenceDigests: payload.evidenceDigests ?? [],
        objections: payload.objections ?? [],
      },
    });
  }

  decideObjection(requestId: string, decision: ObjectionDecision) {
    return this.commit({
      requestId,
      type: "ObjectionDecided",
      data: decision as unknown as Record<string, unknown>,
    });
  }

  graphSnapshot(): GraphSnapshot {
    this.assertHealthy();
    return buildGraphSnapshot(this.state);
  }

  queryGraph(filter: GraphFilter = {}) {
    this.assertHealthy();
    return queryGraphNodes(this.state, filter);
  }

  lineage(startIdOrDigest: string): LineageChain {
    this.assertHealthy();
    return buildLineageChain(this.state, startIdOrDigest);
  }

  compare(leftAttemptId: string, rightAttemptId: string): ComparisonReport {
    this.assertHealthy();
    const leftJob = this.state.jobs.get(leftAttemptId);
    const rightJob = this.state.jobs.get(rightAttemptId);
    let leftInput: Record<string, unknown> | undefined;
    let rightInput: Record<string, unknown> | undefined;
    if (leftJob) {
      try {
        leftInput = JSON.parse(this.bytes(leftJob.target).toString("utf8"));
      } catch {
        // No readable JSON input: the comparison shows no input diff for this side.
      }
    }
    if (rightJob) {
      try {
        rightInput = JSON.parse(this.bytes(rightJob.target).toString("utf8"));
      } catch {
        // No readable JSON input: the comparison shows no input diff for this side.
      }
    }
    return compareAttempts(this.state, leftAttemptId, rightAttemptId, leftInput, rightInput);
  }

  /** Whether the journal has an event with this request ID, so that a command with other data under it would be refused. */
  hasRequest(requestId: string): boolean {
    return this.state.requests.has(requestId);
  }

  receipt(projectId: unknown, requestId: unknown): Receipt | null {
    this.assertHealthy();
    this.checkProject(projectId);
    if (!identifier(requestId)) throw new ServiceError("INVALID_REQUEST", "Missing request ID");
    const event = this.state.requests.get(requestId);
    return event ? receiptFromEvent(this.projectId, event) : null;
  }

  subscribe(projectId: unknown, after: number, limit = 256) {
    this.assertHealthy();
    this.checkProject(projectId);
    if (!Number.isSafeInteger(after) || after < 0 || after > this.state.events.length) {
      throw new ServiceError("INVALID_REQUEST", "Cursor outside the journal");
    }
    const safeLimit = Math.max(1, Math.min(2048, Number.isSafeInteger(limit) ? limit : 256));
    const events = this.state.events.slice(after, after + safeLimit);
    const nextAfter = after + events.length;
    return {
      projectId: this.projectId,
      events,
      sequence: this.state.events.length,
      hasMore: nextAfter < this.state.events.length,
      nextAfter,
    };
  }

  finishV2(requestId: string, manifest: ResultManifestV2) {
    const parsed = resultManifestV2Schema.safeParse(manifest);
    if (!parsed.success) {
      throw new ServiceError("INVALID_REQUEST", "Invalid ResultManifest v2", parsed.error.issues);
    }
    const hash = this.json(parsed.data);
    this.boundary("object", "ResultCommitted");
    return this.commit({ requestId, type: "ResultCommitted", data: { manifest: hash } });
  }

  recordEpistemicNode(requestId: string, record: EpistemicNodeRecord) {
    return this.commit({
      requestId,
      type: "EpistemicNodeRecorded",
      data: record as unknown as Record<string, unknown>,
    });
  }

  recordReproducibilityVerification(requestId: string, record: ReproducibilityVerification) {
    return this.commit({
      requestId,
      type: "ReproducibilityVerified",
      data: record as unknown as Record<string, unknown>,
    });
  }

  staleExplanation(nodeId: string): StaleExplanation | null {
    this.assertHealthy();
    return this.state.staleReasons.get(nodeId) ?? null;
  }

  listStaleExplanations(): StaleExplanation[] {
    this.assertHealthy();
    return [...this.state.staleReasons.values()];
  }

  summary() {
    this.assertHealthy();
    return buildProjectSummary(this.state);
  }

  /** graph.artifact.get: `p` comes from a client, so every field is checked here. */
  async artifact(p: {
    attemptId?: unknown;
    artifactId?: unknown;
    part?: unknown;
    expectedDigest?: unknown;
    offset?: unknown;
    length?: unknown;
    encoding?: unknown;
  }): Promise<ArtifactContent> {
    const fail = (msg: string): never => {
      throw new ServiceError("INVALID_REQUEST", msg);
    };
    const m = typeof p.attemptId === "string" ? this.results.get(p.attemptId) : undefined;
    if (!m) throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt");
    const a = m.artifacts.find(a => a.artifactId === p.artifactId);
    const part = p.part ?? "content";
    const hash =
      a &&
      (part === "budget" && a.kind === "quantity"
        ? a.uncertaintyBudgetDigest
        : part === "generator" && a.kind === "figure"
          ? a.generatorSourceDigest
          : part === "report" && a.kind === "proof"
            ? a.reportDigest
            : part === "content"
              ? a.digest
              : part === "series" && a.kind === "figure"
                ? a.seriesDigest
                : part === "curves" && a.kind === "metrics"
                  ? a.curvesDigest
                  : part === "source" && a.kind === "proof"
                    ? a.sourceDigest
                    : null);
    if (!hash || (p.expectedDigest !== undefined && hash !== p.expectedDigest))
      throw new ServiceError("ARTIFACT_NOT_FOUND", "Unknown artifact or revision");
    if (a.packaged === false) throw new ServiceError("EXTERNAL_DATA_MISSING", "External dataset");
    const offset = p.offset ?? 0,
      length = p.length ?? 262144,
      encoding = p.encoding ?? "base64";
    if (
      typeof offset !== "number" ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      typeof length !== "number" ||
      !Number.isSafeInteger(length) ||
      length <= 0 ||
      (encoding !== "base64" && encoding !== "utf8")
    )
      return fail("Invalid byte range or encoding");
    if (length > 8 * 1024 * 1024) throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "Block exceeds 8 MiB");
    const mediaType =
      part === "content"
        ? (a.mediaType ?? "application/octet-stream")
        : part === "source"
          ? "text/plain"
          : "application/json";
    try {
      const file = await fs.promises.open(this.resolveObjectFile(hash), "r");
      try {
        const totalBytes = (await file.stat()).size;
        if (offset > totalBytes || (p.length !== undefined && length > totalBytes - offset))
          fail("Range outside object");
        const byteLength = Math.min(length, totalBytes - offset);
        if (
          encoding === "utf8" &&
          (offset || byteLength !== totalBytes || !/^(text\/|application\/json$|image\/svg\+xml$)/.test(mediaType))
        )
          fail("UTF-8 requires complete text");
        const buf = Buffer.alloc(byteLength),
          sha = createHash("sha256");
        let pos = 0;
        // Reuse one buffer. Allocating a fresh chunk on each read inflates RSS until GC.
        const scratch = Buffer.allocUnsafe(65536);
        while (true) {
          const { bytesRead } = await file.read(scratch, 0, scratch.length, pos);
          if (!bytesRead) break;
          const chunk = scratch.subarray(0, bytesRead);
          sha.update(chunk);
          const start = Math.max(pos, offset),
            end = Math.min(pos + chunk.length, offset + byteLength);
          if (end > start) chunk.copy(buf, start - offset, start - pos, end - pos);
          pos += chunk.length;
        }
        if (pos !== totalBytes || sha.digest("hex") !== hash) throw new Error("SHA-256 mismatch");
        return {
          digest: hash,
          mediaType,
          totalBytes,
          offset,
          byteLength,
          encoding,
          data: encoding === "base64" ? buf.toString("base64") : new TextDecoder("utf-8", { fatal: true }).decode(buf),
          nextOffset: offset + byteLength < totalBytes ? offset + byteLength : null,
        };
      } finally {
        await file.close();
      }
    } catch (e) {
      if (e instanceof ServiceError) throw e;
      throw new ServiceError("CORRUPT_STORE", "Unreadable or corrupt artifact " + hash);
    }
  }

  evidence(id: string) {
    const m = this.state.results.get(id);
    if (!m) throw Error("No committed result for attempt");
    const job = this.state.jobs.get(id);
    const terminal = this.state.terminals.get(id);
    const verifications = this.state.verifications.get(id) ?? [];
    const reviews = [...this.state.adversarialReviews.values()].filter(r => r.attempt === id);
    const objections = [...this.state.objections.values()].filter(o => o.targetAttempt === id);
    const safeParseJson = (hash: string) => {
      const raw = this.bytes(hash).toString("utf8");
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    };
    const staleExplanation = this.state.staleReasons.get(`attempt:${id}`);
    const reproducibilityVerifications = this.state.reproducibilityVerifications.get(id) ?? [];
    const artifactPayloads: Record<string, unknown> = Object.create(null);
    let budget = 256 * 1024;
    for (const a of m.artifacts) {
      if (
        a.packaged === false ||
        !a.mediaType ||
        !["application/json", "text/plain", "text/csv", "image/svg+xml"].includes(a.mediaType)
      )
        continue;
      const size = fs.statSync(this.resolveObjectFile(a.digest), { throwIfNoEntry: false })?.size;
      if (size === undefined) throw new ServiceError("CORRUPT_STORE", "Missing artifact");
      if (size > budget) continue;
      budget -= size;
      if (a.kind === "table" && a.blocks) continue;
      artifactPayloads[a.artifactId] =
        a.mediaType === "application/json" ? safeParseJson(a.digest) : this.bytes(a.digest).toString("utf8");
    }
    return {
      manifest: m,
      artifactPayloads,
      input: safeParseJson(m.attempt.inputRevision),
      source: this.bytes(m.attempt.source).toString("utf8"),
      environment: safeParseJson(m.attempt.environment),
      ...(staleExplanation ? { staleExplanation } : {}),
      ...(reproducibilityVerifications.length ? { reproducibilityVerifications } : {}),
      ...(job?.snapshot ? { snapshot: job.snapshot } : {}),
      ...(job?.sandbox ? { sandbox: job.sandbox } : {}),
      ...(terminal ? { terminal } : {}),
      ...(verifications.length ? { verifications } : {}),
      ...(reviews.length ? { reviews } : {}),
      ...(objections.length ? { objections } : {}),
    };
  }

  reachableHashes(): Set<string> {
    const reachable = new Set<string>();
    for (const e of this.state.events) {
      for (const h of collectEventHashes(e)) reachable.add(h);
    }
    for (const m of this.state.results.values()) {
      for (const hash of manifestObjects(m).values()) reachable.add(hash);
    }
    return reachable;
  }

  verify() {
    this.assertHealthy();
    const hashes = this.reachableHashes();
    let totalBytes = 0;
    for (const h of hashes) {
      this.assertObjectPresent(h, true);
      totalBytes += fs.statSync(this.resolveObjectFile(h)).size;
    }
    return {
      ok: true as const,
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
    if ([...reachable].reduce((n, h) => n + fs.statSync(this.resolveObjectFile(h)).size, 0) > 64 * 1024 * 1024)
      throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "Use export-dir for large projects");
    const objects = Object.fromEntries([...reachable].map(h => [h, this.bytes(h).toString("base64")]));
    if (fs.existsSync(file)) throw Error("Archive path already exists");
    publishFile(
      file,
      Buffer.from(JSON.stringify({ schema: 2, projectId: this.projectId, events: this.state.events, objects })),
    );
  }

  static restore(archive: string, root: string) {
    if (fs.existsSync(root)) throw Error("Restore destination must be new");
    const stat = fs.lstatSync(archive);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ServiceError("CORRUPT_STORE", "Archive path must be a regular file");
    }
    if (stat.size < 2) throw new ServiceError("CORRUPT_STORE", "Archive file is empty or truncated");
    const head = Buffer.alloc(Math.min(4, stat.size));
    const fd = fs.openSync(archive, "r");
    try {
      fs.readSync(fd, head, 0, head.length, 0);
    } finally {
      fs.closeSync(fd);
    }
    if (
      head.length >= 4 &&
      head[0] === 0x50 &&
      head[1] === 0x4b &&
      ((head[2] === 0x03 && head[3] === 0x04) || (head[2] === 0x05 && head[3] === 0x06))
    ) {
      throw new ServiceError(
        "INVALID_REQUEST",
        "Detected .adept ZIP64 archive; use async restoreArchive() instead of synchronous legacy JSON Project.restore()",
      );
    }
    if (stat.size > 128 * 1024 * 1024) {
      throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "Legacy JSON archive exceeds 128 MiB limit");
    }
    const data = JSON.parse(fs.readFileSync(archive, "utf8"));
    if (data.schema !== 2 || (data.schema === 2 && typeof data.projectId !== "string") || !Array.isArray(data.events)) {
      throw Error("Unsupported archive");
    }
    const staging = fs.mkdtempSync(path.join(path.dirname(path.resolve(root)), ".restore-"));
    try {
      const p = new Project(staging, undefined, data.projectId);
      try {
        for (const [hash, b64] of Object.entries(data.objects)) {
          if (typeof b64 !== "string" || p.put(Buffer.from(b64, "base64")) !== hash) {
            throw Error("Invalid archived object");
          }
        }
        for (const event of data.events) {
          try {
            p.append(event);
          } catch (error) {
            if (error instanceof UnknownEventError) throw projectTooNew(error.message);
            throw error;
          }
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
export * from "./transfer/index.ts";
