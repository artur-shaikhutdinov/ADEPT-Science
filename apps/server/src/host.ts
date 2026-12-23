import { attachmentRpc, importPdf } from "./libraryFiles.ts";
import { compilePaper, texStatus } from "./texRuntime.ts";
import { oscillatorInputs } from "../../../packages/science/src/worker.ts";
import { Zotero } from "./zotero.ts";
import { paperLab } from "./paperLab.ts";
import { gallery } from "./gallery.ts";
import {
  compareTables,
  prepareComparison,
  source as tableSource,
  recoverDataStaging,
  hasActiveData,
  moveSnapshot,
  dataRpc,
  rerunCalibration,
  sampleCalibration,
} from "./data.ts";
import { affectsPaperInbox, paperInbox } from "./paperInbox.ts";
import { paperRpc } from "./paper.ts";
import { researchRpc } from "./manuscript.ts";
import * as fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  assertManifestV2ProvenanceInvariants,
  bindingId as defaultBindingId,
  canonical,
  deduplicateScientificChecks,
  digest,
  failureOf,
  isRpcMethod,
  MAX_STATISTICAL_RERUN_RUNS,
  normalizeResultManifest,
  parseRpcParams,
  PROTOCOL_VERSION,
  provenance,
  reviewObjectionInputSchema,
  rpcMethods,
  ServiceError,
  SUPPORTED_EXECUTION_ENGINES,
  SUPPORTED_STATISTICAL_METHODS,
  type AuthSourceKind,
  type EventRecord,
  type ExecutionEngineId,
  type HostConfig,
  type HostRecentProject,
  type HostRestoreReport,
  type HostRestoreSkip,
  type InboxItem,
  type KeychainRefStatus,
  type KeychainStatus,
  type NormalizedTurnEvent,
  type PermissionMode,
  type ComparisonAttemptSide,
  type CellExecution,
  type ScientificCheckIdentity,
  type ReproducibilitySpec,
  type ReproducibilityVerification,
  type ReviewDispatchResult,
  type RpcEvtFrame,
  type RpcFrame,
  type RpcMethod,
  type RpcParamsOf,
  type RpcReqFrame,
  type RpcResFrame,
  type RpcResultOf,
  type SampleProjectKind,
  type TerminalDataEvent,
  PERMISSION_RANK,
} from "../../../packages/contracts/src/index.ts";
import {
  comparisonBlocker,
  SAMPLE_PROGRESS_TOPIC,
  sampleProgressIdSchema,
  type SampleKind,
  type SampleProgress,
} from "../../../packages/contracts/src/browser.ts";
import { pageInput, prepareLibrarySearch } from "./librarySearch.ts";
import { snapshotEvidence, refreshComparisonSide } from "./paper.ts";
import {
  lookupSnapshot,
  replaySnapshot,
  snapshotInput,
  storeSnapshot,
  type ComparisonReport,
} from "./comparisonSnapshot.ts";
import { field } from "../../../packages/harness/src/json-field.ts";
import { forwardParams, type RpcParams } from "./rpc-params.ts";
import { checkMetadata, metadataRequest } from "./citationMetadata.ts";
import { previewImpact } from "../../../packages/domain/src/impact.ts";
import { z } from "zod";
import { Project } from "../../../packages/storage/src/index.ts";
import { runSandboxedScriptOnce, sandboxedRunError, ScriptSupervisor } from "../../../packages/execution/src/index.ts";
import {
  discoverHarnessModels,
  HarnessManager,
  ModelHealthStore,
  OsKeychainStore,
  probeHarnessProfile,
  ProfileStore,
  resolveCodexAccountKey,
  validateEnvRef,
  type KeychainBackend,
  type ProbeEnv,
  type WireRecord,
} from "../../../packages/harness/src/index.ts";
import { resolveMockAgentScript, runHarnessConformance } from "../../../packages/harness-conformance/src/index.ts";
import { runOscillatorWorkflow, ScienceWorkerClient } from "../../../packages/science/src/index.ts";
import { LogJobs } from "../../../src/jobs.ts";
import { HarnessDiagnosticsStore, HostConfigStore, type HostConfigPatch } from "./config.ts";
import { normalizeRootKey, ProjectRegistryStore } from "./project-registry.ts";
import { TerminalManager } from "./terminal.ts";
import { StreamHub } from "./stream-hub.ts";
import { ThreadStore } from "./threads.ts";
import { getGitStatus, getTurnDiff, listWorkspaceFiles, readWorkspaceFile } from "./workspace.ts";
import { createLoopbackWsServer, MAX_FRAME_BYTES, PRE_AUTH_MAX_FRAME_BYTES, type WsPeer } from "./ws.ts";
import { sessionTokenMatches } from "./session-token.ts";

const MAX_IPC_LINE_BYTES = 16 * 1024 * 1024;

const blindReviewResponseSchema = z.object({
  verdict: z.enum(["approve", "request-changes", "reject"]),
  summary: z.string().trim().min(1).max(8192),
  objections: z.array(reviewObjectionInputSchema).max(20).default([]),
});

function extractFirstJsonObject(raw: string): unknown | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** One handler per method of the RPC method map, with checked params and a result of the declared type. */
type RpcHandlers = {
  [M in RpcMethod]: (params: RpcParamsOf<M>, call: RpcCall) => RpcResultOf<M> | Promise<RpcResultOf<M>>;
};

/** Where the params came from: the request as it was sent, and the client that sent it. */
type RpcCall = { conn: ClientConn; req: RpcReqFrame };

export type HostServerOptions = {
  projectFactory?: (root: string) => Project;
  staticWebDir?: string;
  daemonEntry?: string;
  keychain?: KeychainBackend;
  /** WebSocket clients that have not completed `host.hello` within this time are disconnected (#49). */
  preAuthTimeoutMs?: number;
};

const DEFAULT_PRE_AUTH_TIMEOUT_MS = 5000;
/** WebSocket close code for every pre-auth rejection (RFC 6455 §7.4.1: policy violation). */
const WS_POLICY_VIOLATION = 1008;

function resolveAppAsset(relPath: string): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(here, "..", relPath),
    path.resolve(here, "../../..", relPath),
    path.resolve(process.cwd(), relPath),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return candidates[0];
}

export function resolveHostDir(explicit?: string): string {
  if (explicit) return path.resolve(explicit);
  if (process.env.ADEPT_HOST_DIR) return path.resolve(process.env.ADEPT_HOST_DIR);
  if (process.env.ADEPT_HOME) return path.resolve(process.env.ADEPT_HOME, "host");
  return path.join(os.homedir(), ".adept", "host");
}

export function hostIpcAddress(hostDir: string): string {
  const real = fs.existsSync(hostDir) ? fs.realpathSync(hostDir) : path.resolve(hostDir);
  const key = digest((process.platform === "win32" ? real.toLowerCase() : real) + "|" + os.userInfo().username).slice(
    0,
    32,
  );
  return process.platform === "win32"
    ? `\\\\.\\pipe\\adept-host-${key}`
    : path.join(os.tmpdir(), `adept-host-${key}.sock`);
}

export type OpenProjectOptions = {
  /** Fail with PROJECT_NOT_FOUND instead of creating the root or `.adept` when `.adept/project.json` is missing. */
  mustExist?: boolean;
  /** Open only this project: implies mustExist, and another ID on disk fails with PROJECT_MISMATCH. */
  expectedProjectId?: string;
};

/**
 * Time budget for reopening remembered projects before the daemon listens. ensureHost waits 30 s for IPC, and
 * one more open may start just before the budget runs out (a cold 20 000-event replay took about 9 s).
 */
const RESTORE_BUDGET_MS = 15_000;

/** How long a cached `available` of a closed recent is used before it is checked again in the background. */
const RECENT_RECHECK_MS = 15_000;

/** Host-managed sample folders under `<hostDir>/samples`, by sample kind. */
const SAMPLE_DIRS: Record<SampleProjectKind, string> = {
  oscillator: "oscillator",
  manuscript: "linked-manuscript-lab",
  gallery: "scientific-artifact-gallery",
};

type ProjectRuntime = {
  projectId: string;
  root: string;
  project: Project;
  supervisor: ScriptSupervisor;
  harness: HarnessManager;
  terminals: TerminalManager;
  streams: StreamHub;
  threads: ThreadStore;
  jobs: LogJobs;
  demoBusy: boolean;
  /** Running requests of `WRITES_AFTER_WAIT`. */
  lateWrites: number;
  unsubCommit: () => void;
  unsubHarnessEvent: () => void;
  unsubHarnessWire: () => void;
  unsubTerminalData: () => void;
  journalSubs: Map<string, (e: EventRecord) => void>;
  harnessEventSubs: Map<string, (ev: NormalizedTurnEvent) => void>;
  harnessWireSubs: Map<string, (rec: WireRecord) => void>;
  terminalSubs: Map<string, (ev: TerminalDataEvent) => void>;
};

/**
 * Requests that wait for a script or the network and then write to the project, and that no other busy check knows. The
 * project stays open until they end. All have a time limit, unlike the start of an agent, which is not in the list.
 */
const WRITES_AFTER_WAIT = new Set([
  "project.rerunVerify",
  "science.oscillator.run",
  "comparison.snapshot.create",
  "library.attachment.import",
  "zotero.pdf.import",
  "zotero.sync.apply",
]);

type ClientConn = {
  clientId: string;
  transport: "ipc" | "ws";
  authenticated: boolean;
  send: (frame: RpcFrame) => void;
  /** Ends the connection; a WebSocket uses `code` as its close code (default 1000). */
  close: (code?: number) => void;
  cleanups: Map<string, () => void>;
  onAuthenticated?: () => void;
};

// What a comparison reads from each of its two sides: an artifact of a run, or a dataset revision as a table.
type CompareResource = {
  kind: string;
  value?: unknown;
  semanticId?: string;
  seriesDigest?: string;
  xAxis?: { semanticId?: string };
  yAxis?: { semanticId?: string };
  columns?: { id: string; type: string; semanticId?: string }[];
  [key: string]: unknown;
};
type CompareSide = { artifact: CompareResource; status: ComparisonAttemptSide | null };
const isOscillatorSeries = (id: string): id is "x" | "reference" | "residual" =>
  id === "x" || id === "reference" || id === "residual";
// A sample project that is being opened, shared by every caller that asks for it meanwhile.
type SampleOpen = {
  promise: Promise<{ projectId: string; root: string; alreadyInitialized?: boolean }>;
  last: Omit<SampleProgress, "sample"> | null;
  listeners: Set<(frame: Omit<SampleProgress, "sample">) => void>;
};

export class HostServer {
  readonly hostDir: string;
  readonly hostId: string;
  readonly token: string;
  readonly ipcEndpoint: string;
  readonly daemonEntry: string;
  wsUrl = "";
  httpUrl = "";
  wsPort = 0;

  private readonly lock: DatabaseSync;
  private readonly profiles: ProfileStore;
  private readonly modelHealth: ModelHealthStore;
  private readonly config: HostConfigStore;
  private readonly diagnostics: HarnessDiagnosticsStore;
  private readonly registry: ProjectRegistryStore;
  private restoreReport: HostRestoreReport = { at: null, skipped: [] };
  /** `available` of closed recents, keyed by root key and projectId; filled off the event loop (FUN-03). */
  private readonly recentAvailability = new Map<string, { available: boolean; checkedAt: number }>();
  private readonly recentProbes = new Set<string>();
  private readonly texRuns = new Map<string, AbortController>();
  private readonly zotero: Zotero;
  private readonly keychain: KeychainBackend;
  private readonly probeEnv: ProbeEnv;
  private readonly options: HostServerOptions;
  private readonly science = new ScienceWorkerClient();
  private readonly modelCache = new Map<
    string,
    { fetchedAt: number; result: Awaited<ReturnType<typeof discoverHarnessModels>> }
  >();
  private readonly projects = new Map<string, ProjectRuntime>();
  private readonly rootToId = new Map<string, string>();
  private readonly inboxSubs = new Map<string, (items: InboxItem[]) => void>();
  private readonly configSubs = new Map<string, (cfg: HostConfig) => void>();
  /**
   * UX-01: the open of each sample kind that is in flight. A second caller awaits the same promise instead of racing it,
   * gets the last progress frame at once and every later one (one listener per caller that asked for progress).
   */
  private readonly sampleOpens = new Map<SampleKind, SampleOpen>();
  private readonly clients = new Set<ClientConn>();
  private ipcServer: net.Server | null = null;
  private wsServer: http.Server | null = null;
  private closed = false;

  constructor(hostDir?: string, probeEnv: ProbeEnv = {}, options: HostServerOptions = {}) {
    this.hostDir = resolveHostDir(hostDir);
    this.probeEnv = probeEnv;
    this.options = options;
    fs.mkdirSync(this.hostDir, { recursive: true });

    this.lock = new DatabaseSync(path.join(this.hostDir, "host.lock.sqlite"));
    try {
      this.lock.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE");
    } catch (e) {
      this.lock.close();
      throw e;
    }

    this.hostId = randomUUID();
    this.token = randomBytes(32).toString("hex");
    this.ipcEndpoint = hostIpcAddress(this.hostDir);
    this.daemonEntry = path.resolve(options.daemonEntry ?? fileURLToPath(import.meta.url));
    this.profiles = new ProfileStore(this.hostDir);
    this.modelHealth = new ModelHealthStore(path.join(this.hostDir, "model-health.json"));
    this.config = new HostConfigStore(this.hostDir);
    this.diagnostics = new HarnessDiagnosticsStore(this.hostDir);
    this.registry = new ProjectRegistryStore(this.hostDir);
    this.zotero = new Zotero(
      new OsKeychainStore(path.join(this.hostDir, "bibliography")),
      fetch,
      path.join(this.hostDir, "zotero-receipts.sqlite"),
    );
    this.keychain = options.keychain ?? new OsKeychainStore(this.hostDir);
  }

  async listen(): Promise<{ ipcEndpoint: string; wsUrl: string; httpUrl: string; wsPort: number; hostId: string }> {
    if (process.platform !== "win32" && fs.existsSync(this.ipcEndpoint)) {
      fs.unlinkSync(this.ipcEndpoint);
    }

    const ws = await createLoopbackWsServer(peer => this.attachWsClient(peer), {
      staticWebDir: this.options.staticWebDir,
    });
    this.wsServer = ws.server;
    this.wsUrl = ws.url;
    this.httpUrl = ws.httpUrl;
    this.wsPort = ws.port;

    await new Promise<void>((resolve, reject) => {
      const srv = net.createServer(sock => this.attachIpcClient(sock));
      this.ipcServer = srv;
      srv.on("error", reject);
      srv.listen(this.ipcEndpoint, () => {
        if (process.platform !== "win32") fs.chmodSync(this.ipcEndpoint, 0o600);
        resolve();
      });
    });

    fs.writeFileSync(path.join(this.hostDir, "session.key"), this.token, { mode: 0o600 });
    fs.writeFileSync(path.join(this.hostDir, "endpoint"), this.ipcEndpoint, { mode: 0o600 });
    fs.writeFileSync(
      path.join(this.hostDir, "ws.json"),
      JSON.stringify({
        url: this.wsUrl,
        httpUrl: this.httpUrl,
        port: this.wsPort,
        pid: process.pid,
        hostId: this.hostId,
        daemonEntry: this.daemonEntry,
      }),
      { mode: 0o600 },
    );

    return {
      ipcEndpoint: this.ipcEndpoint,
      wsUrl: this.wsUrl,
      httpUrl: this.httpUrl,
      wsPort: this.wsPort,
      hostId: this.hostId,
    };
  }

  private attachIpcClient(sock: net.Socket) {
    sock.setEncoding("utf8");
    const conn: ClientConn = {
      clientId: randomUUID(),
      transport: "ipc",
      authenticated: false,
      send: frame => {
        if (!sock.destroyed) sock.write(JSON.stringify(frame) + "\n");
      },
      close: () => sock.destroy(),
      cleanups: new Map(),
    };
    this.clients.add(conn);
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      if (buf.length > MAX_IPC_LINE_BYTES) {
        sock.destroy();
        return;
      }
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (line) void this.handleRawFrame(conn, line);
      }
    });
    sock.on("close", () => this.detachClient(conn));
    sock.on("error", () => this.detachClient(conn));
  }

  private attachWsClient(peer: WsPeer) {
    // Pre-authentication window (#49): small frames only, `host.hello` only, and a deadline.
    peer.setMaxMessageBytes(PRE_AUTH_MAX_FRAME_BYTES);
    const helloDeadline = setTimeout(() => {
      if (!conn.authenticated) peer.close(WS_POLICY_VIOLATION);
    }, this.options.preAuthTimeoutMs ?? DEFAULT_PRE_AUTH_TIMEOUT_MS);
    helloDeadline.unref?.();
    const conn: ClientConn = {
      clientId: randomUUID(),
      transport: "ws",
      authenticated: false,
      send: frame => peer.sendText(JSON.stringify(frame)),
      close: code => peer.close(code ?? 1000),
      cleanups: new Map(),
      onAuthenticated: () => {
        clearTimeout(helloDeadline);
        peer.setMaxMessageBytes(MAX_FRAME_BYTES);
      },
    };
    this.clients.add(conn);
    peer.onMessage(text => void this.handleRawFrame(conn, text));
    peer.onClose(() => {
      clearTimeout(helloDeadline);
      this.detachClient(conn);
    });
  }

  private detachClient(conn: ClientConn) {
    if (!this.clients.has(conn)) return;
    this.clients.delete(conn);
    for (const fn of conn.cleanups.values()) {
      try {
        fn();
      } catch {
        // A cleanup that throws must not stop the others when a client disconnects.
      }
    }
    conn.cleanups.clear();
    // Release ThreadLeases owned by the disconnected client; revoke approvals only when no leases remain.
    let changed = false;
    for (const rt of this.projects.values()) {
      const revoked = rt.harness.releaseClientLeases(conn.clientId, "Owning client disconnected");
      if (revoked.length > 0) changed = true;
    }
    if (changed) this.broadcastInbox();
  }

  private async handleRawFrame(conn: ClientConn, raw: string) {
    // Before a successful host.hello a WebSocket client may send nothing but host.hello (#49). Every pre-auth
    // rejection closes with 1008 (policy violation), so the client can tell it from a normal close; an oversized
    // pre-auth frame keeps 1009 (message too big) from the frame parser.
    const preAuthWs = conn.transport === "ws" && !conn.authenticated;
    let frame: RpcFrame;
    try {
      frame = JSON.parse(raw) as RpcFrame;
    } catch {
      conn.close(preAuthWs ? WS_POLICY_VIOLATION : undefined);
      return;
    }
    if (preAuthWs && (frame.kind !== "req" || frame.method !== "host.hello" || typeof frame.id !== "string")) {
      if (frame.kind === "req" && typeof frame.id === "string") {
        const failure = failureOf(new ServiceError("UNAUTHORIZED", "Send host.hello with a valid token first"));
        conn.send({ kind: "res", id: frame.id, ok: false, failure });
      }
      conn.close(WS_POLICY_VIOLATION);
      return;
    }
    if (frame.kind === "ping") {
      conn.send({ kind: "pong", ts: frame.ts });
      return;
    }
    if (frame.kind !== "req" || typeof frame.id !== "string" || typeof frame.method !== "string") {
      return;
    }
    try {
      const result = await this.holdProject(conn, frame);
      const res: RpcResFrame = { kind: "res", id: frame.id, ok: true, result };
      conn.send(res);
    } catch (err) {
      const res: RpcResFrame = { kind: "res", id: frame.id, ok: false, failure: failureOf(err) };
      conn.send(res);
      // A failed host.hello (wrong token or protocol) ends an unauthenticated WebSocket connection.
      if (preAuthWs && !conn.authenticated) conn.close(WS_POLICY_VIOLATION);
    }
  }

  /** Dispatches the request. A project it writes to after a wait counts as active until the request ends. */
  private async holdProject(conn: ClientConn, req: RpcReqFrame): Promise<unknown> {
    const id = req.meta?.projectId ?? req.params?.projectId;
    const rt =
      WRITES_AFTER_WAIT.has(req.method) && typeof id === "string"
        ? (this.projects.get(id) ?? this.projects.get(this.rootToId.get(this.normalizeRootKey(id)) ?? ""))
        : undefined;
    if (!rt) return await this.dispatch(conn, req);
    rt.lateWrites++;
    try {
      return await this.dispatch(conn, req);
    } finally {
      rt.lateWrites--;
    }
  }

  private normalizeRootKey(root: string): string {
    return normalizeRootKey(root);
  }

  private sampleKindOf(root: string): SampleProjectKind | undefined {
    const key = this.normalizeRootKey(root);
    for (const [kind, dir] of Object.entries(SAMPLE_DIRS) as Array<[SampleProjectKind, string]>) {
      if (this.normalizeRootKey(path.join(this.hostDir, "samples", dir)) === key) return kind;
    }
    return undefined;
  }

  /**
   * Reopens the projects that were open when the previous host stopped (FUN-03). Call it once, after the
   * constructor (the host lock is held) and before `listen()`, so no client can see a half-restored list.
   * It never creates a root or `.adept` and never waits on a writer lock: every failure drops the entry from
   * the reopen set, keeps it in recents and is reported in `restore.skipped`. Samples are opened as they are,
   * without rerunning or reseeding their workflows. Leases, approvals and harness sessions are not restored.
   */
  restoreProjects(options: { budgetMs?: number } = {}): HostRestoreReport {
    if (this.restoreReport.at) return this.restoreReport;
    const budgetMs = options.budgetMs ?? RESTORE_BUDGET_MS;
    const started = performance.now();
    const skipped: HostRestoreSkip[] = [];
    for (const entry of this.registry.openEntries()) {
      // A cold replay of a large journal can take seconds; once the budget is spent the remaining projects
      // are skipped (kept in recents) so the daemon still answers ensureHost within its startup deadline.
      if (performance.now() - started >= budgetMs) {
        skipped.push({
          root: entry.root,
          projectId: entry.projectId,
          code: "RESOURCE_LIMIT_EXCEEDED",
          message: `Not reopened: restoring projects took longer than ${Math.round(budgetMs / 1000)} s`,
        });
        continue;
      }
      try {
        this.openProject(entry.root, { mustExist: true, expectedProjectId: entry.projectId }, false);
      } catch (error) {
        const failure = failureOf(error);
        skipped.push({ root: entry.root, projectId: entry.projectId, code: failure.code, message: failure.message });
        if (failure.code === "PROJECT_NOT_FOUND" || failure.code === "PROJECT_MISMATCH") {
          this.setRecentAvailability(entry.root, entry.projectId, false);
        }
      }
    }
    this.registry.dropOpen(skipped);
    this.restoreReport = { at: new Date().toISOString(), skipped };
    return this.restoreReport;
  }

  private recentKey(root: string, projectId: string) {
    return `${this.normalizeRootKey(root)}|${projectId}`;
  }

  private setRecentAvailability(root: string, projectId: string, available: boolean) {
    this.recentAvailability.set(this.recentKey(root, projectId), { available, checkedAt: Date.now() });
  }

  /**
   * Checks asynchronously whether a closed recent can be reopened: `.adept/project.json` exists and holds the
   * remembered projectId. It runs on the libuv thread pool, so a root on an unreachable network or removable
   * drive never blocks the host; host.projects.list only reads the cached result.
   */
  private probeRecent(root: string, projectId: string) {
    const key = this.recentKey(root, projectId);
    if (this.recentProbes.has(key) || this.closed) return;
    this.recentProbes.add(key);
    void (async () => {
      let available = false;
      try {
        const raw = await fs.promises.readFile(path.join(root, ".adept", "project.json"), "utf8");
        available = JSON.parse(raw)?.projectId === projectId;
      } catch {
        available = false;
      }
      this.recentAvailability.set(key, { available, checkedAt: Date.now() });
    })().finally(() => this.recentProbes.delete(key));
  }

  private listRecentProjects(): HostRecentProject[] {
    const now = Date.now();
    return this.registry.recentEntries().map(entry => {
      const rt = this.projects.get(entry.projectId);
      const isOpen = Boolean(rt && this.normalizeRootKey(rt.root) === this.normalizeRootKey(entry.root));
      if (isOpen) return { ...entry, available: true, isOpen };
      const cached = this.recentAvailability.get(this.recentKey(entry.root, entry.projectId));
      if (!cached || now - cached.checkedAt > RECENT_RECHECK_MS) this.probeRecent(entry.root, entry.projectId);
      // Until the first check finishes an entry is offered; reopening it still requires the same projectId.
      return { ...entry, available: cached?.available ?? true, isOpen };
    });
  }

  private requireProject(projectIdOrRoot: unknown): ProjectRuntime {
    if (typeof projectIdOrRoot !== "string" || !projectIdOrRoot.trim()) {
      throw new ServiceError("INVALID_REQUEST", "projectId is required");
    }
    const byId = this.projects.get(projectIdOrRoot);
    if (byId) return byId;
    const mapped = this.rootToId.get(this.normalizeRootKey(projectIdOrRoot));
    if (mapped) {
      const rt = this.projects.get(mapped);
      if (rt) return rt;
    }
    throw new ServiceError("PROJECT_NOT_OPEN", "Project is not open in host: " + projectIdOrRoot);
  }

  private readonly paperProject = (id: string) => this.projects.get(id)?.project;

  private inboxFor(rt: ProjectRuntime) {
    const items = [
      ...rt.project.pendingInboxItems(),
      ...paperInbox(
        rt.project,
        this.paperProject,
        JSON.stringify([...this.projects.values()].map(x => [x.projectId, x.project.events.length])),
      ),
    ];
    if (rt.root !== path.join(this.hostDir, "samples", "scientific-artifact-gallery")) return items;
    return items.filter(
      item =>
        item.kind !== "review" ||
        !item.targetAttemptId ||
        rt.project.results.get(item.targetAttemptId)?.metadata?.educational !== true,
    );
  }

  private listProjectsSummary() {
    return [...this.projects.values()].map(rt => ({
      projectId: rt.projectId,
      root: rt.root,
      linkedManuscriptLab: rt.root === path.join(this.hostDir, "samples", "linked-manuscript-lab"),
      sequence: rt.project.events.length,
      activeRuns: rt.supervisor.hasActive(),
      activeTurns: rt.harness.hasActiveTurns(),
      pendingInboxCount: this.inboxFor(rt).length,
    }));
  }

  private listInbox(): InboxItem[] {
    const items: InboxItem[] = [];
    for (const rt of this.projects.values()) {
      items.push(...this.inboxFor(rt));
    }
    return items;
  }

  private broadcastInbox() {
    if (this.inboxSubs.size === 0) return;
    const items = this.listInbox();
    for (const fn of this.inboxSubs.values()) {
      try {
        fn(items);
      } catch {
        // A subscriber that throws must not stop the others; it gets the next inbox update.
      }
    }
  }

  private broadcastConfig(cfg: HostConfig) {
    if (this.configSubs.size === 0) return;
    for (const fn of this.configSubs.values()) {
      try {
        fn(cfg);
      } catch {
        // A subscriber that throws must not stop the others; it gets the next config update.
      }
    }
  }

  private getKeychainRefsSafe(): Set<string> {
    try {
      return new Set(this.keychain.listRefs());
    } catch {
      return new Set();
    }
  }

  private invalidateProfilesForEnvRef(envRef: string) {
    for (const prof of this.profiles.list()) {
      if (prof.envRefs.includes(envRef)) {
        this.modelCache.delete(prof.id);
        this.modelHealth.invalidateProfile(prof.id);
        this.diagnostics.invalidateProfile(prof.id, `Credential ${envRef} changed`);
      }
    }
  }

  private buildKeychainStatus(): KeychainStatus {
    const probe = this.keychain.probe();
    const storedRefs = new Set<string>();
    if (probe.available) {
      try {
        for (const r of this.keychain.listRefs()) storedRefs.add(r);
      } catch {
        // An unreadable keychain lists no stored keys: the status then shows the keys as missing.
      }
    }
    const env = this.probeEnv.env ?? process.env;
    const refToProfiles = new Map<string, string[]>();
    for (const prof of this.profiles.list()) {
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

  openProject(root: string, options: OpenProjectOptions = {}, remember = true): ProjectRuntime {
    const resolved = path.resolve(root);
    const key = this.normalizeRootKey(resolved);
    const existingId = this.rootToId.get(key);
    if (existingId && this.projects.has(existingId)) {
      if (options.expectedProjectId && options.expectedProjectId !== existingId) {
        throw new ServiceError("PROJECT_MISMATCH", "Another project is open in this directory: " + resolved);
      }
      return this.projects.get(existingId)!;
    }
    // With mustExist the identity on disk decides which project may open; it is checked again under the
    // writer lock (Project's expectedProjectId), so a folder that changes meanwhile is neither created nor guessed.
    let expectedId = options.expectedProjectId;
    if (options.mustExist && expectedId === undefined) {
      const identity = path.join(resolved, ".adept", "project.json");
      if (!fs.existsSync(identity)) {
        throw new ServiceError("PROJECT_NOT_FOUND", "No ADEPT project in this directory: " + resolved);
      }
      try {
        expectedId = String(JSON.parse(fs.readFileSync(identity, "utf8"))?.projectId ?? "");
      } catch (error) {
        throw new ServiceError("CORRUPT_STORE", "Project identity cannot be read: " + (error as Error).message);
      }
    }
    if (expectedId === undefined) fs.mkdirSync(resolved, { recursive: true });
    let project: Project;
    try {
      project = this.options.projectFactory
        ? this.options.projectFactory(resolved)
        : new Project(
            resolved,
            undefined,
            undefined,
            expectedId === undefined ? {} : { expectedProjectId: expectedId },
          );
    } catch (err) {
      if (err instanceof ServiceError) throw err;
      const msg = (err as Error).message || "";
      if (/database is (locked|busy)/i.test(msg)) {
        throw new ServiceError("PROJECT_LOCKED", "Project is locked by another writer: " + resolved);
      }
      throw err;
    }
    if (expectedId !== undefined && project.projectId !== expectedId) {
      project.close();
      throw new ServiceError(
        "PROJECT_MISMATCH",
        `Directory now holds another project (expected ${expectedId}): ${resolved}`,
      );
    }
    if (this.projects.has(project.projectId)) {
      project.close();
      throw new ServiceError("PROJECT_ID_CONFLICT", "Another open directory has the same project ID");
    }
    try {
      recoverDataStaging(project);
    } catch (error) {
      project.close();
      throw error;
    }
    const supervisor = new ScriptSupervisor(project, resolved);
    supervisor.reconcile();
    const scienceMcpPath = resolveAppAsset("dist/science-mcp.mjs");
    const harness = new HarnessManager(project, this.profiles, this.probeEnv, {
      scienceMcpPath,
      modelHealth: this.modelHealth,
      keychain: this.keychain,
      getPolicy: () => this.config.get(),
      onModelsDiscovered: (pid, discovered) => {
        if (discovered.models.length > 1) {
          this.modelCache.set(pid, { fetchedAt: Date.now(), result: discovered });
        }
      },
      onLiveTurnCompleted: info => {
        const prof = this.profiles.get(info.profileId);
        if (!prof) return;
        const probe = probeHarnessProfile(prof, {
          ...this.probeEnv,
          keychainRefs: this.getKeychainRefsSafe(),
          checkVersion: false,
        });
        this.diagnostics.recordLiveTurn({
          profileId: prof.id,
          cliVersion: probe.cliVersion,
          executablePath: probe.cliPath,
          executableDigest: probe.executableDigest ?? null,
          transport: probe.effectiveTransport,
          accountKey: info.accountKey,
          model: info.model,
        });
      },
    });
    const terminals = new TerminalManager(project.projectId, resolved);
    const threads = new ThreadStore(project.projectId, project.dir);
    const jobs = new LogJobs(project.dir);

    const journalSubs = new Map<string, (e: EventRecord) => void>();
    const harnessEventSubs = new Map<string, (ev: NormalizedTurnEvent) => void>();
    const harnessWireSubs = new Map<string, (rec: WireRecord) => void>();
    const terminalSubs = new Map<string, (ev: TerminalDataEvent) => void>();

    const unsubCommit = project.onCommit(ev => {
      for (const fn of journalSubs.values()) {
        try {
          fn(ev);
        } catch {
          // A subscriber that throws must not stop the others or the commit, which is already written.
        }
      }
      if (
        affectsPaperInbox(ev.type) ||
        ev.type === "ApprovalRequested" ||
        ev.type === "ApprovalResolved" ||
        ev.type === "PlanProposed" ||
        ev.type === "PlanDecided"
      ) {
        this.broadcastInbox();
      }
    });
    const unsubHarnessEvent = harness.onEvent(ev => {
      for (const fn of harnessEventSubs.values()) {
        try {
          fn(ev);
        } catch {
          // A subscriber that throws must not stop the others or the harness session.
        }
      }
    });
    const streams = new StreamHub(project.dir);
    const unsubHarnessWire = harness.onWire(rec => {
      streams.append(`wire-${rec.sessionId}`, JSON.stringify(rec) + "\n");
      for (const fn of harnessWireSubs.values()) {
        try {
          fn(rec);
        } catch {
          // A subscriber that throws must not stop the others; the record is already in the wire stream.
        }
      }
    });
    const unsubTerminalData = terminals.onData(ev => {
      streams.append(`term-${ev.terminalId}`, ev.data);
      for (const fn of terminalSubs.values()) {
        try {
          fn(ev);
        } catch {
          // A subscriber that throws must not stop the others; the data is already in the terminal stream.
        }
      }
    });

    const rt: ProjectRuntime = {
      projectId: project.projectId,
      root: resolved,
      project,
      supervisor,
      harness,
      terminals,
      streams,
      threads,
      jobs,
      demoBusy: false,
      lateWrites: 0,
      unsubCommit,
      unsubHarnessEvent,
      unsubHarnessWire,
      unsubTerminalData,
      journalSubs,
      harnessEventSubs,
      harnessWireSubs,
      terminalSubs,
    };
    this.projects.set(project.projectId, rt);
    this.rootToId.set(key, project.projectId);
    if (remember) this.registry.recordOpen(resolved, project.projectId, this.sampleKindOf(resolved));
    this.broadcastInbox();
    return rt;
  }

  async closeProject(projectIdOrRoot: string) {
    const rt = this.requireProject(projectIdOrRoot);
    if (
      hasActiveData(rt.project) ||
      rt.demoBusy ||
      rt.lateWrites > 0 ||
      rt.supervisor.hasActive() ||
      rt.harness.hasActiveTurns() ||
      ["running", "cancelling"].includes(rt.jobs.status()?.state || "")
    ) {
      throw new ServiceError("ATTEMPT_ACTIVE", "Active runs or harness turns must finish or be cancelled first");
    }
    rt.unsubCommit();
    rt.unsubHarnessEvent();
    rt.unsubHarnessWire();
    rt.unsubTerminalData();
    rt.journalSubs.clear();
    rt.harnessEventSubs.clear();
    rt.harnessWireSubs.clear();
    rt.terminalSubs.clear();
    rt.terminals.closeAll();
    await rt.harness.closeAll();
    await rt.streams.close();
    rt.project.close();
    this.projects.delete(rt.projectId);
    this.rootToId.delete(this.normalizeRootKey(rt.root));
    this.registry.recordClose(rt.root, rt.projectId);
    this.recentAvailability.delete(this.recentKey(rt.root, rt.projectId));
    this.broadcastInbox();
    return { closed: rt.projectId };
  }

  /** The methods of the RPC method map (R2, #62). Their params are checked before the handler runs. */
  private readonly rpcHandlers: RpcHandlers = {
    "host.projects.list": () => {
      const registryError = this.registry.error;
      return {
        projects: this.listProjectsSummary(),
        recent: this.listRecentProjects(),
        restore: this.restoreReport,
        ...(registryError ? { registryError } : {}),
      };
    },
    "host.projects.open": ({ root, mustExist, expectedProjectId }) => {
      let rt: ProjectRuntime;
      try {
        rt = this.openProject(root, { mustExist: mustExist === true, expectedProjectId });
      } catch (error) {
        // A recent that turned out to be gone or replaced is shown as unavailable from now on.
        const code = failureOf(error).code;
        if (expectedProjectId && (code === "PROJECT_NOT_FOUND" || code === "PROJECT_MISMATCH")) {
          this.setRecentAvailability(root, expectedProjectId, false);
        }
        throw error;
      }
      return {
        projectId: rt.projectId,
        root: rt.root,
        sequence: rt.project.events.length,
        summary: rt.project.summary(),
      };
    },
    "host.projects.close": ({ projectId }) => this.closeProject(projectId),
    "harness.approval.list": ({ projectId, threadId, sessionId }) => ({
      approvals: this.requireProject(projectId).harness.listApprovals({
        ...(threadId ? { threadId } : {}),
        ...(sessionId ? { sessionId } : {}),
      }),
    }),
    "harness.approval.decide": ({ projectId, requestId, approvalId, decision, reason }) =>
      this.requireProject(projectId).harness.decideApproval({
        approvalId,
        decision,
        ...(requestId ? { requestId } : {}),
        ...(reason ? { reason } : {}),
      }),
    "harness.plan.list": ({ projectId, sessionId, threadId }) => ({
      plans: this.requireProject(projectId).harness.listPlans(sessionId ?? undefined, threadId ?? undefined),
    }),
    "harness.plan.approve": ({ projectId, planId, ...given }, { conn }) => {
      const { harness } = this.requireProject(projectId);
      const approved = harness.approvePlan(planId, {
        expectedRevision: given.expectedRevision ?? undefined,
        expectedDigest: given.expectedDigest ?? undefined,
        approvedBy: given.approvedBy ?? undefined,
        reason: given.reason ?? undefined,
        sessionId: given.sessionId || undefined,
      });
      if (approved.approvalScope) harness.acquireLease(approved.approvalScope.sessionId, conn.clientId);
      this.broadcastInbox();
      return approved;
    },
    "harness.plan.reject": ({ projectId, planId, reason }) => {
      const rejected = this.requireProject(projectId).harness.rejectPlan(planId, reason ?? undefined);
      this.broadcastInbox();
      return rejected;
    },
    "harness.plan.revise": ({ projectId, planId, steps, summary, title }) => {
      const { harness } = this.requireProject(projectId);
      const revised = harness.revisePlan(planId, steps, summary ?? undefined, title ?? undefined);
      this.broadcastInbox();
      return revised;
    },
    "review.submit": ({ projectId, ...command }, { req }) => {
      const rt = this.requireProject(projectId);
      // The command names its project and request itself: here `params` win over `meta`, and another project in them is
      // refused instead of ignored.
      const own = req.params ?? {};
      return rt.project.reviewBinding({
        ...command,
        projectId: own.projectId ?? rt.projectId,
        requestId: own.requestId ?? command.requestId,
      });
    },
    "review.record": ({ projectId, requestId, origin, ...review }) => {
      if (origin === "harness_dispatch") {
        throw new ServiceError(
          "INVALID_REQUEST",
          "Client RPC review.record cannot assert origin 'harness_dispatch'; use review.dispatch instead",
        );
      }
      return this.requireProject(projectId).project.recordAdversarialReview(requestId || `review/${review.reviewId}`, {
        ...review,
        origin: "manual_import",
      });
    },
    "review.packet.preview": ({ projectId, attempt, bindingId }) => {
      const { project } = this.requireProject(projectId);
      const bId = bindingId?.trim() || defaultBindingId;
      const built = this.buildFrozenEvidencePacket(project, attempt, bId);
      return {
        attemptId: attempt,
        bindingId: bId,
        digest: built.digest,
        artifactDigest: built.packet.artifactDigest,
        sourceDigest: built.packet.sourceDigest,
        inputRevision: built.packet.inputRevision,
        sourceLength: built.sourceLength,
        sourceTruncated: built.sourceTruncated,
        maxSourceChars: built.maxSourceChars,
        checksCount: built.packet.checks.length,
        includedSections: built.includedSections,
        excludedSections: built.excludedSections,
      };
    },
    "review.dispatch": (params, { conn }) => this.dispatchReview(params, conn),
    "review.objection.decide": ({ projectId, requestId, resolvedByAttempt, ...decision }) =>
      this.requireProject(projectId).project.decideObjection(
        requestId || `objection/${decision.objectionId}/${decision.status}`,
        { ...decision, ...(resolvedByAttempt ? { resolvedByAttempt } : {}) },
      ),
    "exec.run.start": ({ projectId, spec, workspaceRoot }) =>
      this.requireProject(projectId).supervisor.start(spec, workspaceRoot ?? undefined),
    "exec.run.status": ({ projectId, attemptId }) => this.requireProject(projectId).supervisor.status(attemptId),
    "exec.run.logs": ({ projectId, attemptId, stream, byteOffset, maxBytes }) =>
      this.requireProject(projectId).supervisor.logs(
        attemptId,
        stream ?? undefined,
        byteOffset ?? undefined,
        maxBytes ?? undefined,
      ),
    "exec.run.cancel": ({ projectId, attemptId }) => this.requireProject(projectId).supervisor.cancel(attemptId),
  };

  private callMapped<M extends RpcMethod>(method: M, call: RpcCall) {
    const { params, meta } = call.req;
    // PROJECT_NOT_OPEN comes before INVALID_REQUEST: the web client keeps a review for a closed project in its outbox and
    // sends it again later, but drops one that the host calls invalid.
    if ("projectId" in rpcMethods[method].params.shape) this.requireProject(meta?.projectId ?? params?.projectId);
    const handler: RpcHandlers[M] = this.rpcHandlers[method];
    return handler(parseRpcParams(method, params, meta), call);
  }

  private async dispatchReview(
    params: RpcParamsOf<"review.dispatch">,
    conn: ClientConn,
  ): Promise<ReviewDispatchResult> {
    const rt = this.requireProject(params.projectId);
    const cfg = this.config.get();
    const cmd = {
      ...params,
      reviewerProfileId: params.reviewerProfileId || cfg.reviewerHarness,
      // null asks for the reviewer's default model.
      reviewerModel: params.reviewerModel === undefined ? cfg.reviewerModelPin : params.reviewerModel,
    };
    const prof = this.profiles.get(cmd.reviewerProfileId);
    if (!prof) {
      throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown reviewer profile: " + cmd.reviewerProfileId);
    }
    const probe = probeHarnessProfile(prof, {
      ...this.probeEnv,
      keychainRefs: this.getKeychainRefsSafe(),
      checkVersion: false,
    });
    if (probe.cliStatus === "missing") {
      throw new ServiceError(
        "HARNESS_UNAVAILABLE",
        `Reviewer harness '${prof.name}' CLI is not installed on this machine`,
      );
    }
    if (probe.authStatus === "needs-login") {
      throw new ServiceError(
        "HARNESS_UNAVAILABLE",
        `Reviewer harness '${prof.name}' requires authentication before dispatching a blind review (${probe.authHint})`,
      );
    }

    const built = this.buildFrozenEvidencePacket(rt.project, cmd.attempt, cmd.bindingId);
    if (cmd.expectedPacketDigest && cmd.expectedPacketDigest !== built.digest) {
      throw new ServiceError(
        "REVIEW_CONFLICT",
        "EvidencePacket changed since preview; please re-confirm before dispatching",
        { expectedPacketDigest: cmd.expectedPacketDigest, currentPacketDigest: built.digest },
      );
    }
    const evidencePacket = built.packet;
    const evidencePacketDigest = built.digest;

    const sess = await rt.harness.startSession({
      profileId: prof.id,
      model: cmd.reviewerModel ?? null,
      permissionMode: "supervised",
      isBlindReview: true,
      ownerClientId: conn.clientId,
      allowUnverifiedAuth: !prof.builtin && probe.authStatus === "unknown",
    });

    const blindPrompt = [
      "[ADEPT_BLIND_REVIEW]",
      ...(cmd.testDirective ? [cmd.testDirective] : []),
      "You are an independent blind scientific reviewer auditing a frozen evidence packet.",
      "Do NOT call any tools or modify files. Reply with ONLY a strict JSON object matching:",
      '{"verdict":"approve"|"request-changes"|"reject","summary":"<1-2 sentence audit>","objections":[{"objectionId":"<id>","severity":"blocking"|"major"|"minor"|"note","category":"units"|"math"|"numerical"|"provenance"|"methodology","summary":"<text>"}]}',
      "Frozen EvidencePacket:",
      JSON.stringify(evidencePacket),
    ].join("\n");

    const reviewId = `rev-${prof.id.replace(/[^a-z0-9_-]/gi, "-")}-${randomUUID().slice(0, 8)}`;
    let reviewerTurnId = `turn-failed-${randomUUID().slice(0, 8)}`;
    let verdict: "approve" | "request-changes" | "reject" | "inconclusive" | "invalid" = "invalid";
    let summary = "";
    let objections: Array<{
      objectionId: string;
      severity: "blocking" | "major" | "minor" | "note";
      category: "units" | "math" | "numerical" | "provenance" | "methodology";
      summary: string;
    }> = [];

    let turnTimer: NodeJS.Timeout | undefined;
    try {
      const turn = await Promise.race([
        rt.harness.sendTurn({
          sessionId: sess.sessionId,
          prompt: blindPrompt,
          ...(cmd.reviewerModel ? { pinnedModel: cmd.reviewerModel } : {}),
          ownerClientId: conn.clientId,
          awaitCompletion: true,
        }),
        new Promise<never>((_, rej) => {
          turnTimer = setTimeout(() => rej(new Error("Blind reviewer turn timed out (60s)")), 60_000);
        }),
      ]);
      reviewerTurnId = turn.turnId;
      const turnOutcome = "outcome" in turn ? turn.outcome : "failed";
      const turnError = "error" in turn ? turn.error : undefined;
      const turnText = "text" in turn ? turn.text : "";

      if (turnOutcome === "cancelled") {
        verdict = "inconclusive";
        summary = "Blind review turn was cancelled before producing a verdict.";
        objections = [
          {
            objectionId: `obj-cancelled-${randomUUID().slice(0, 8)}`,
            severity: "blocking",
            category: "provenance",
            summary,
          },
        ];
      } else if (turnOutcome === "failed" || turnOutcome === "stop_unconfirmed") {
        verdict = "invalid";
        summary = `Blind review turn failed: ${turnError || "unknown error"}`;
        objections = [
          {
            objectionId: `obj-failed-${randomUUID().slice(0, 8)}`,
            severity: "blocking",
            category: "provenance",
            summary,
          },
        ];
      } else {
        const rawObj = extractFirstJsonObject(String(turnText || ""));
        const validated = blindReviewResponseSchema.safeParse(rawObj);
        if (validated.success) {
          verdict = validated.data.verdict;
          summary = validated.data.summary;
          objections = validated.data.objections.map((o, idx) => ({
            ...o,
            objectionId: `${reviewId}-${o.objectionId || `obj-${idx + 1}`}`,
          }));
        } else {
          // Fail closed: malformed or unknown verdict is NEVER coerced to approve.
          verdict = "invalid";
          summary = "Blind reviewer response failed structured schema validation (fail-closed).";
          objections = [
            {
              objectionId: `obj-invalid-${randomUUID().slice(0, 8)}`,
              severity: "blocking",
              category: "provenance",
              summary,
            },
          ];
        }
      }
    } catch (err) {
      verdict = "inconclusive";
      summary = `Blind review execution failed: ${(err as Error).message}`;
      objections = [
        {
          objectionId: `obj-err-${randomUUID().slice(0, 8)}`,
          severity: "blocking",
          category: "provenance",
          summary,
        },
      ];
    } finally {
      // Without this the process stays alive for a minute after a turn that finished in time.
      clearTimeout(turnTimer);
    }

    const reqId = cmd.requestId || `review-dispatch/${reviewId}`;
    rt.project.recordAdversarialReview(reqId, {
      reviewId,
      attempt: cmd.attempt,
      bindingId: cmd.bindingId,
      origin: "harness_dispatch",
      reviewerProfileId: prof.id,
      reviewerModel: sess.resolvedModel ?? cmd.reviewerModel ?? sess.model ?? null,
      requestedModel: sess.requestedModel ?? cmd.reviewerModel ?? null,
      resolvedModel: sess.resolvedModel ?? null,
      modelSelectionVerified: sess.modelSelectionVerified ?? false,
      reviewerSessionId: sess.sessionId,
      reviewerTurnId,
      evidencePacketDigest,
      verdict,
      summary,
      evidenceDigests: [evidencePacketDigest, built.packet.artifactDigest, built.packet.sourceDigest],
      objections,
    });

    return {
      reviewId,
      attempt: cmd.attempt,
      bindingId: cmd.bindingId,
      origin: "harness_dispatch",
      reviewerProfileId: prof.id,
      requestedModel: sess.requestedModel ?? cmd.reviewerModel ?? null,
      resolvedModel: sess.resolvedModel ?? null,
      modelSelectionVerified: sess.modelSelectionVerified ?? false,
      reviewerSessionId: sess.sessionId,
      reviewerTurnId,
      evidencePacketDigest,
      sourceTruncated: built.sourceTruncated,
      verdict,
      summary,
      objections,
    };
  }

  private async dispatch(conn: ClientConn, req: RpcReqFrame): Promise<unknown> {
    const p: RpcParams = req.params ?? {};
    const projectId = req.meta?.projectId ?? p.projectId;
    const requestId = req.meta?.requestId ?? p.requestId;

    if (req.method === "host.hello") {
      if (p.protocolVersion !== PROTOCOL_VERSION) {
        throw new ServiceError("PROTOCOL_UNSUPPORTED", `Unsupported protocol version: ${String(p.protocolVersion)}`, {
          supported: [PROTOCOL_VERSION],
        });
      }
      if (!sessionTokenMatches(p.token, this.token)) {
        throw new ServiceError("UNAUTHORIZED", "Invalid host session token");
      }
      conn.authenticated = true;
      conn.onAuthenticated?.();
      return {
        protocolVersion: PROTOCOL_VERSION,
        hostId: this.hostId,
        pid: process.pid,
        serverVersion: "0.0.1",
        features: ["push", "ws", "ipc", "sandbox", "acp", "inbox", "terminal", "workspace", "science", "graph"],
        projects: this.listProjectsSummary(),
      };
    }

    if (!conn.authenticated) {
      throw new ServiceError("UNAUTHORIZED", "Send host.hello with a valid token first");
    }

    if (isRpcMethod(req.method)) return await this.callMapped(req.method, { conn, req });

    if (req.method === "graph.artifact.lineage") {
      const project = this.requireProject(projectId).project;
      const m = project.results.get(p.attemptId);
      if (!m?.artifacts.some(a => a.artifactId === p.artifactId && a.digest === p.digest))
        throw new ServiceError("ARTIFACT_NOT_FOUND", "Unknown artifact");
      return project.lineage("artifact:" + encodeURIComponent(p.attemptId) + ":" + encodeURIComponent(p.artifactId));
    }
    if (req.method === "comparison.cancel")
      return dataRpc(this.requireProject(projectId).project, "data.operation.cancel", p);
    if (req.method === "graph.artifacts.list" || req.method === "graph.artifact.describe") {
      const project = this.requireProject(projectId).project;
      const items = [];
      for (const [attemptId, m] of project.results) {
        if (p.attemptId && attemptId !== p.attemptId) continue;
        for (const a of m.artifacts) {
          if (req.method === "graph.artifact.describe") {
            if (attemptId === p.attemptId && a.artifactId === p.artifactId && a.digest === p.digest)
              return { artifact: a, lineage: project.lineage(attemptId) };
            continue;
          }
          items.push({
            projectId: project.projectId,
            attemptId,
            inputRevision: m.attempt.inputRevision,
            artifactId: a.artifactId,
            digest: a.digest,
            label: a.label,
            kind: a.kind,
          });
        }
      }
      if (req.method === "graph.artifact.describe") throw new ServiceError("ARTIFACT_NOT_FOUND", "Unknown artifact");
      const offset = Math.max(0, Number(p.offset) || 0);
      return { items: items.slice(offset, offset + 200), total: items.length };
    }
    if (["comparison.page", "comparison.export", "comparison.release"].includes(req.method))
      return compareTables(this.requireProject(projectId).project, [], req.method, p, conn.transport === "ipc");
    if (req.method === "comparison.snapshot.list") {
      return this.requireProject(projectId)
        .project.events.filter(e => e.type === "ComparisonSnapshotCreated")
        .map(e => ({ snapshotId: e.data.digest, sequence: e.seq, label: e.data.label }));
    }
    if (req.method === "comparison.snapshot.sources") {
      const { report } = lookupSnapshot(this.requireProject(projectId).project, p);
      const sides = report.refs.map((ref, index) => {
        const binding = report.evidence?.[index]?.binding;
        if (!binding) return { state: "unresolved" };
        const rt = this.projects.get(ref.projectId);
        if (!rt || rt.project.projectId !== ref.projectId) return { state: "missing_source" };
        return refreshComparisonSide(rt.project, binding);
      });
      return { sides };
    }
    if (req.method === "comparison.snapshot.get" || req.method === "comparison.snapshot.verify") {
      const snapshot = lookupSnapshot(this.requireProject(projectId).project, p);
      return req.method === "comparison.snapshot.get"
        ? snapshot
        : { snapshotId: snapshot.snapshotId, integrity: "verified" };
    }
    if (
      ["graph.compare.v2", "comparison.prepare", "comparison.resolve", "comparison.snapshot.create"].includes(
        req.method,
      )
    ) {
      const owner = this.requireProject(projectId).project;
      const input = req.method === "comparison.snapshot.create" ? snapshotInput.parse(p) : null;
      if (input) {
        const prior = replaySnapshot(owner, requestId, input);
        if (prior) return prior;
      }
      const refs = input?.refs ?? p.refs;
      if (!Array.isArray(refs) || refs.length !== 2) throw new ServiceError("INVALID_REQUEST", "Select two resources");
      const projects = refs.map(ref => {
        const project = this.requireProject(ref.projectId).project;
        if (project.projectId !== ref.projectId) throw new ServiceError("PROJECT_MISMATCH", "Use project ID");
        return project;
      });
      const sides = projects.map((project, i): CompareSide | null => {
        const ref = refs[i];
        if (ref.datasetId) return null;
        const m = project.results.get(ref.attemptId);
        const artifact = m?.artifacts.find(a => a.artifactId === ref.artifactId && a.digest === ref.digest);
        if (!m || !artifact || ref.inputRevision !== m.attempt.inputRevision)
          throw new ServiceError("ARTIFACT_NOT_FOUND", "Resource changed");
        return { artifact, status: project.compare(ref.attemptId, ref.attemptId).left };
      });
      for (const [i, side] of sides.entries())
        if (!side) {
          const d = tableSource(projects[i], refs[i]);
          if (d.schemaDigest !== refs[i].schemaDigest)
            throw new ServiceError("INVALID_REQUEST", "Dataset schema mismatch");
          sides[i] = { artifact: { ...d, kind: "table" }, status: null };
        }
      // Every side is set now: the loop above filled in each dataset.
      const present = sides.filter(s => s !== null);
      const identity = (ref: RpcParams) =>
        JSON.stringify(
          ref.datasetId
            ? [ref.projectId, "dataset", ref.datasetId, ref.revision]
            : [ref.projectId, "artifact", ref.attemptId, ref.artifactId],
        );
      if (identity(refs[0]) === identity(refs[1]))
        throw new ServiceError("INVALID_REQUEST", "Select distinct resources");
      const [a, b] = present.map(s => s.artifact);
      const blocker = comparisonBlocker(present.map(s => s.status));
      const allowed = !blocker;
      const report: ComparisonReport = {
        schema: "adept.comparison.v2",
        ownerProjectId: owner.projectId,
        refs,
        sequence: projects.map(x => x.events.length),
        statuses: present.map(s => s.status),
        allowed,
      };
      if (blocker) report.reason = blocker;
      if (a.kind === b.kind && a.kind === "quantity" && allowed) {
        if (a.value == null || b.value == null) report.reason = "missing_value";
        else if (!(a.semanticId && a.semanticId === b.semanticId) && !p.confirmed) report.reason = "confirm_semantics";
        else
          report.quantity = (
            await this.science.call<{ items: NonNullable<ComparisonReport["quantity"]>[] }>("quantity.compare", {
              pairs: [[a, b]],
            })
          ).items[0];
      }
      if (allowed && p.query && [a.kind, b.kind].includes("figure") && [a.kind, b.kind].includes("table")) {
        const i = a.kind === "figure" ? 0 : 1;
        const fig = i === 0 ? a : b,
          table = i === 0 ? b : a;
        const { seriesId, x, y, confirmAxes } = p.query;
        if (!fig.seriesDigest || !fig.xAxis || !fig.yAxis || !seriesId || x === y || !confirmAxes)
          throw new ServiceError("INVALID_REQUEST", "Confirm numeric axes and select a series");
        for (const [id, axis] of [
          [x, fig.xAxis],
          [y, fig.yAxis],
        ]) {
          const col = table.columns?.find(c => c.id === id);
          if (
            !col ||
            !["integer", "number"].includes(col.type) ||
            (col.semanticId && axis.semanticId && col.semanticId !== axis.semanticId)
          )
            throw new ServiceError("INVALID_REQUEST", "Incompatible axis or column");
        }
        const pair = (name: string, id: unknown) => (i === 0 ? [name, id] : [id, name]);
        report.query = { seriesId, x, y, confirmAxes: true, keys: [pair("x", x)], columns: [pair("y", y)] };
        report.seriesDigest = fig.seriesDigest;
        report.axes = [fig.xAxis, fig.yAxis];
        report.table = await prepareComparison(owner, projects, { ...p, query: report.query });
      }
      if (a.kind === "table" && b.kind === "table" && allowed && p.query) {
        report.columns = [a.columns, b.columns];
        report.query = p.query;
        report.table = await prepareComparison(owner, projects, p);
      }
      if (input) {
        try {
          if (projects.some((project, i) => project.events.length !== report.sequence[i]))
            throw Error("Source changed during comparison");
          report.evidence = input.refs.map((ref, i) =>
            "attemptId" in ref ? snapshotEvidence(projects[i], ref) : null,
          );
          return storeSnapshot(owner, requestId!, input, report);
        } finally {
          if (report.table?.token) await compareTables(owner, [], "comparison.release", { token: report.table.token });
        }
      }
      return report;
    }
    if (req.method === "plot.convertAxes") {
      const pairs = ["xAxis", "yAxis"].flatMap(k =>
        [0, 1].map(value => [
          { unit: String(p.left[k].unit), value: 0 },
          { unit: String(p.right[k].unit), value },
        ]),
      );
      const { items } = await this.science.call<{ items: { unitsCompatible?: boolean; convertedRight: number }[] }>(
        "quantity.compare",
        { pairs },
      );
      if (items.some(a => !a.unitsCompatible)) return null;
      return [0, 2].map(i => ({
        offset: items[i].convertedRight,
        scale: items[i + 1].convertedRight - items[i].convertedRight,
      }));
    }
    if (req.method.startsWith("library.attachment.")) {
      const project = this.requireProject(projectId).project;
      if (req.method === "library.attachment.import") {
        if (conn.transport !== "ipc" || !requestId)
          throw new ServiceError("UNAUTHORIZED", "Local PDF import requires a request ID");
        if (typeof p.file !== "string" || !fs.lstatSync(p.file).isFile()) throw Error("Expected regular file");
        return importPdf(
          project,
          fs.createReadStream(p.file),
          { citationId: p.citationId, expectedRevision: p.expectedRevision },
          requestId,
        );
      }
      return attachmentRpc(project, req.method, p);
    }
    if (req.method === "tex.status") return texStatus();
    if (req.method === "manuscript.export" && conn.transport !== "ipc")
      throw new ServiceError("UNAUTHORIZED", "Local export only");
    const publishPdf = req.method === "manuscript.export" && p.manuscriptId && p.includePdf === true;
    if (req.method === "tex.compile" || req.method === "tex.cancel" || publishPdf) {
      const project = this.requireProject(projectId).project;
      const key = project.projectId;
      if (publishPdf && (!requestId || project.events.some(e => e.requestId === requestId)))
        return paperRpc(project, req.method, p, requestId, undefined, undefined, this.paperProject);
      if (req.method === "tex.cancel") {
        const run = this.texRuns.get(key);
        run?.abort();
        return { cancelled: Boolean(run) };
      }
      if (this.texRuns.has(key)) throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "TeX already active");
      const operation = new AbortController();
      this.texRuns.set(key, operation);
      try {
        const getSource = () =>
          paperRpc(
            project,
            "manuscript.export.source",
            {
              manuscriptId: p.manuscriptId,
              baseDigest: p.baseDigest,
              expectedRevision: p.expectedRevision,
              mode: p.mode ?? "final",
              format: "tex",
            },
            undefined,
            undefined,
            undefined,
            this.paperProject,
          );
        const doc = getSource();
        const result = await compilePaper(doc.content, operation.signal);
        if (getSource().sha256 !== doc.sha256) throw new ServiceError("REVIEW_CONFLICT", "Document changed");
        if (publishPdf)
          return paperRpc(
            project,
            req.method,
            p,
            requestId,
            { ...result, sourceDigest: doc.sha256 },
            undefined,
            this.paperProject,
          );
        return {
          revision: doc.revision,
          kit: result.kit,
          sourceDigest: doc.sha256,
          digest: result.hash,
          pdf: result.bytes.toString("base64"),
        };
      } finally {
        this.texRuns.delete(key);
      }
    }
    if (req.method.startsWith("zotero.")) {
      if (conn.transport !== "ipc") throw new ServiceError("UNAUTHORIZED", "Trusted local connection required");
      if (req.method === "zotero.status") return this.zotero.status();
      if (req.method === "zotero.connect") return this.zotero.connect(p.key);
      return this.zotero.rpc(this.requireProject(projectId).project, req.method, p, requestId);
    }
    if (req.method === "project.exportDirectory" || req.method === "project.importDirectory") {
      if (conn.transport !== "ipc") throw new ServiceError("UNAUTHORIZED", "Local only");
      if (req.method === "project.importDirectory") return moveSnapshot(p.src, p.dest);
      const project = this.requireProject(projectId).project;
      return moveSnapshot(project.dir, p.dest, project);
    }
    if (/^(dataset\.|table\.|plot\.|data\.|science\.calibration\.run$|calibration\.preview$)/.test(req.method))
      return dataRpc(this.requireProject(projectId).project, req.method, p, requestId, conn.transport === "ipc");
    if (req.method === "library.search" && p.limit !== undefined) {
      const input = pageInput.parse(p);
      const project = this.requireProject(projectId).project;
      if (input.search.trim()) await prepareLibrarySearch(project);
      return paperRpc(project, req.method, input);
    }
    if (req.method === "citation.verify") {
      const { citationId, expectedRevision, provider } = metadataRequest.parse(p);
      const project = this.requireProject(projectId).project;
      const read = () => paperRpc(project, "citation.get", { citationId });
      const source = read();
      if (source.revision !== expectedRevision) throw new ServiceError("INVALID_REQUEST", "Citation revision changed");
      const result = await checkMetadata(source, provider);
      if (read().revision !== expectedRevision) throw new ServiceError("INVALID_REQUEST", "Citation revision changed");
      return result;
    }
    if (
      /^(citation|library|publication|manuscript\.(document|revision|draft|binding)|graph\.(branch|deadEnd))\./.test(
        req.method,
      ) ||
      req.method === "manuscript.validate" ||
      (req.method.startsWith("manuscript.") && p.manuscriptId)
    )
      return paperRpc(
        this.requireProject(projectId).project,
        req.method,
        p,
        requestId,
        undefined,
        undefined,
        this.paperProject,
      );
    if (req.method.startsWith("graph.epistemic.") || req.method.startsWith("manuscript.")) {
      return researchRpc(this.requireProject(projectId).project, req.method, p, requestId);
    }
    switch (req.method) {
      case "host.ping":
        return { pid: process.pid, hostId: this.hostId, rss: process.memoryUsage.rss() };
      case "host.info":
        return {
          hostId: this.hostId,
          pid: process.pid,
          hostDir: this.hostDir,
          ipcEndpoint: this.ipcEndpoint,
          wsUrl: this.wsUrl,
          httpUrl: this.httpUrl,
          daemonEntry: this.daemonEntry,
          projects: this.listProjectsSummary(),
          inboxCount: this.listInbox().length,
        };
      case "host.config.get":
        return this.config.get();
      case "host.config.update": {
        // update() checks the merged config against hostConfigSchema and refuses "full" as the default.
        const patch = forwardParams<HostConfigPatch>(p.patch ?? p);
        const expectedRevision = typeof p.expectedRevision === "number" ? p.expectedRevision : undefined;
        const result = this.config.update(patch, {
          expectedRevision,
          trustedLocal: conn.transport === "ipc",
        });
        if (result.ceilingLowered) {
          let anyRevoked = false;
          for (const rt of this.projects.values()) {
            const res = rt.harness.onPolicyCeilingChanged(result.config.maxPermissionCeiling);
            if (res.revokedApprovals.length > 0) anyRevoked = true;
          }
          if (anyRevoked) this.broadcastInbox();
        }
        this.broadcastConfig(result.config);
        return result.config;
      }
      case "host.config.migrateLocalStorage": {
        const languages: Partial<HostConfig["languages"]> = {
          ...(p.uiLang === "en" || p.uiLang === "ru" ? { ui: p.uiLang } : {}),
          ...(p.agentLang === "en" || p.agentLang === "ru" ? { agent: p.agentLang } : {}),
          ...(p.manuscriptLang === "en" || p.manuscriptLang === "ru" ? { manuscript: p.manuscriptLang } : {}),
          ...(p.languages && typeof p.languages === "object" ? p.languages : {}),
        };
        const res = this.config.migrateFromLocalStorage({
          ...(typeof p.reviewerHarness === "string" ? { reviewerHarness: p.reviewerHarness } : {}),
          ...(typeof p.reviewerModelPin === "string" || p.reviewerModelPin === null
            ? { reviewerModelPin: p.reviewerModelPin }
            : {}),
          ...(Object.keys(languages).length > 0 ? { languages } : {}),
        });
        if (res.migrated) {
          this.broadcastConfig(res.config);
        }
        return res;
      }
      case "host.config.subscribe": {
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
        this.configSubs.set(streamId, listener);
        conn.cleanups.set(streamId, () => this.configSubs.delete(streamId));
        return { streamId, config: this.config.get() };
      }
      case "host.config.unsubscribe": {
        const streamId = String(p.streamId || "");
        const fn = conn.cleanups.get(streamId);
        if (fn) {
          fn();
          conn.cleanups.delete(streamId);
        }
        return { unsubscribed: Boolean(fn) };
      }
      case "keychain.status":
        return this.buildKeychainStatus();
      case "keychain.setLocal": {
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
        this.keychain.set(envRef, value);
        this.invalidateProfilesForEnvRef(envRef);
        return { saved: true, envRef, status: this.buildKeychainStatus() };
      }
      case "keychain.deleteLocal": {
        if (conn.transport !== "ipc") {
          throw new ServiceError(
            "UNAUTHORIZED",
            "Secrets cannot be deleted over WebSocket; use the desktop app or 'adept secret delete <ENV_REF>'",
          );
        }
        const envRef = validateEnvRef(String(p.envRef || ""));
        const deleted = this.keychain.delete(envRef);
        this.invalidateProfilesForEnvRef(envRef);
        const env = this.probeEnv.env ?? process.env;
        const inEnv = typeof env[envRef] === "string" && env[envRef]!.trim().length > 0;
        const fallbackWarning = inEnv
          ? `Environment variable ${envRef} is still set in your shell and will be used as fallback.`
          : null;
        return { deleted, envRef, fallbackWarning, status: this.buildKeychainStatus() };
      }
      case "host.sample.open": {
        const kind = typeof p.kind === "string" && p.kind.trim() ? p.kind.trim() : "oscillator";
        if (kind !== "oscillator" && kind !== "gallery" && kind !== "manuscript") {
          throw new ServiceError("INVALID_REQUEST", "Unsupported sample project kind: " + kind);
        }
        // UX-01 (#80): optional progress for the caller only. Not journaled; only the result below means ready.
        if (p.progressId !== undefined && !sampleProgressIdSchema.safeParse(p.progressId).success) {
          throw new ServiceError("INVALID_REQUEST", "progressId must be 1-64 characters of [A-Za-z0-9_-]");
        }
        const progressId = p.progressId as string | undefined;
        // This caller's frames go to its own connection only, under its own progressId.
        const listener = progressId
          ? (frame: Omit<SampleProgress, "sample">) =>
              conn.send({
                kind: "evt",
                streamId: progressId,
                topic: SAMPLE_PROGRESS_TOPIC,
                provisional: true,
                payload: { sample: kind, ...frame } satisfies SampleProgress,
              })
          : null;
        // A second caller while a sample is opening (another window, a retry after reconnect) joins the same open
        // instead of racing it: the oscillator would otherwise return a partial summary, the others a failed rename.
        let entry = this.sampleOpens.get(kind);
        if (entry) {
          if (listener) {
            entry.listeners.add(listener);
            if (entry.last) listener(entry.last);
          }
        } else {
          const fresh: SampleOpen = {
            promise: Promise.resolve({ projectId: "", root: "" }),
            last: null,
            listeners: new Set(listener ? [listener] : []),
          };
          const progress = (frame: Omit<SampleProgress, "sample">) => {
            fresh.last = frame;
            for (const send of fresh.listeners) {
              try {
                send(frame);
              } catch {
                // A caller that went away must not stop the open for the others.
              }
            }
          };
          fresh.promise = (async () => {
            if (kind === "manuscript") {
              const root = path.join(this.hostDir, "samples", "linked-manuscript-lab");
              progress({ stage: "preparing", step: 0, totalSteps: 1, sequence: 0 });
              await paperLab(root, this.science);
              const rt = this.openProject(root);
              return { projectId: rt.projectId, root };
            }
            if (kind === "gallery") {
              const root = path.join(this.hostDir, "samples", "scientific-artifact-gallery");
              progress({ stage: "preparing", step: 0, totalSteps: 1, sequence: 0 });
              await gallery(root, this.science);
              const rt = this.openProject(root);
              return { projectId: rt.projectId, root };
            }
            const sampleRoot = path.join(this.hostDir, "samples", "oscillator");
            const rt = this.openProject(sampleRoot);
            const markerPath = path.join(rt.project.dir, "sample-project.json");
            if (!fs.existsSync(markerPath)) {
              fs.writeFileSync(
                markerPath,
                JSON.stringify({ schema: 2, kind: "oscillator", managedByHost: true }, null, 2),
              );
            }
            rt.project.assertHealthy();
            progress({ stage: "preparing", step: 0, totalSteps: 4, sequence: rt.project.events.length });
            const beforeSum = rt.project.summary();
            const oscillatorReady = ["R1", "R2", "unit-error"].every(id => beforeSum.attempts.some(a => a.id === id));
            const alreadyInitialized = oscillatorReady && rt.project.results.has("CAL1");
            const marker = JSON.parse(fs.readFileSync(markerPath, "utf8"));
            if (!marker.managedByHost || marker.kind !== "oscillator")
              throw new ServiceError("INVALID_REQUEST", "Unmanaged sample");
            const needsWork = !oscillatorReady || Boolean(p.rerun) || (!alreadyInitialized && marker.schema === 2);
            if (needsWork && rt.demoBusy) {
              throw new ServiceError("ATTEMPT_ACTIVE", "An experiment is already running in the sample project");
            }
            if (oscillatorReady && !alreadyInitialized && marker.schema === 2 && !rt.demoBusy) {
              rt.demoBusy = true;
              try {
                progress({
                  stage: "calibration",
                  attemptId: "CAL1",
                  step: 4,
                  totalSteps: 4,
                  sequence: rt.project.events.length,
                });
                await sampleCalibration(rt.project);
              } finally {
                rt.demoBusy = false;
              }
            }
            if ((!oscillatorReady || Boolean(p.rerun)) && !rt.demoBusy) {
              rt.demoBusy = true;
              try {
                progress({ stage: "run", attemptId: "R1", step: 1, totalSteps: 4, sequence: rt.project.events.length });
                await runOscillatorWorkflow(
                  rt.project,
                  { attemptId: "R1", stiffnessNm: 4, updateTarget: true },
                  this.science,
                );
                const sumAfterR1 = rt.project.summary();
                const r1Attempt = sumAfterR1.attempts.find(a => a.id === "R1");
                const r1Decided = Boolean(
                  r1Attempt && r1Attempt.review !== "pending" && r1Attempt.review !== undefined,
                );
                if (!sumAfterR1.accepted && !r1Decided) {
                  rt.project.reviewBinding({
                    projectId: rt.projectId,
                    requestId: "demo/accept-R1",
                    bindingId: defaultBindingId,
                    candidate: "R1",
                    decision: "Accepted",
                    expectedAccepted: null,
                    expectedTarget: sumAfterR1.target,
                  });
                }
                progress({
                  stage: "run",
                  attemptId: "unit-error",
                  step: 2,
                  totalSteps: 4,
                  sequence: rt.project.events.length,
                });
                await runOscillatorWorkflow(
                  rt.project,
                  { attemptId: "unit-error", stiffnessNm: 4, seedUnitError: true, updateTarget: false },
                  this.science,
                );
                progress({ stage: "run", attemptId: "R2", step: 3, totalSteps: 4, sequence: rt.project.events.length });
                await runOscillatorWorkflow(
                  rt.project,
                  { attemptId: "R2", stiffnessNm: 9, updateTarget: true },
                  this.science,
                );
                progress({
                  stage: "calibration",
                  attemptId: "CAL1",
                  step: 4,
                  totalSteps: 4,
                  sequence: rt.project.events.length,
                });
                await sampleCalibration(rt.project);
              } finally {
                rt.demoBusy = false;
              }
            }
            return { projectId: rt.projectId, root: rt.root, alreadyInitialized };
          })();
          this.sampleOpens.set(kind, fresh);
          // Cleared when the open ends either way, so a failed open never blocks the next one.
          void fresh.promise.then(
            () => this.sampleOpens.get(kind) === fresh && this.sampleOpens.delete(kind),
            () => this.sampleOpens.get(kind) === fresh && this.sampleOpens.delete(kind),
          );
          entry = fresh;
        }
        let opened: { projectId: string; root: string; alreadyInitialized?: boolean };
        try {
          opened = await entry.promise;
        } finally {
          if (listener) entry.listeners.delete(listener);
        }
        if (kind !== "oscillator") return { projectId: opened.projectId, root: opened.root };
        const rt = this.requireProject(opened.projectId);
        return {
          projectId: rt.projectId,
          root: rt.root,
          sequence: rt.project.events.length,
          summary: rt.project.summary(),
          sampleMarker: true,
          alreadyInitialized: Boolean(opened.alreadyInitialized),
        };
      }
      case "host.inbox.list":
        return { items: this.listInbox() };
      case "host.inbox.subscribe": {
        const streamId = randomUUID();
        const push = (items: InboxItem[]) => {
          const evt: RpcEvtFrame = { kind: "evt", streamId, topic: "host.inbox", payload: { items } };
          conn.send(evt);
        };
        this.inboxSubs.set(streamId, push);
        conn.cleanups.set(streamId, () => this.inboxSubs.delete(streamId));
        return { streamId, items: this.listInbox() };
      }
      case "host.shutdown": {
        for (const rt of this.projects.values()) {
          if (
            hasActiveData(rt.project) ||
            rt.demoBusy ||
            rt.lateWrites > 0 ||
            rt.supervisor.hasActive() ||
            rt.harness.hasActiveTurns() ||
            ["running", "cancelling"].includes(rt.jobs.status()?.state || "")
          ) {
            throw new ServiceError("ATTEMPT_ACTIVE", "Active work must finish or be cancelled before shutdown");
          }
        }
        setImmediate(() => void this.close());
        return { stopping: true };
      }

      // --- Project Convenience & Parity ---
      case "project.inspect": {
        const rt = this.requireProject(projectId);
        rt.project.assertHealthy();
        return rt.project.summary();
      }
      case "project.demo": {
        const rt = this.requireProject(projectId);
        rt.project.assertHealthy();
        const markerPath = path.join(rt.project.dir, "sample-project.json");
        let validSampleMarker = false;
        if (fs.existsSync(markerPath)) {
          try {
            const parsed = JSON.parse(fs.readFileSync(markerPath, "utf8")) as Record<string, unknown>;
            validSampleMarker =
              parsed?.kind === "oscillator" && (parsed?.managedByHost === true || parsed?.testFixture === true);
          } catch {
            validSampleMarker = false;
          }
        }
        if (!validSampleMarker) {
          throw new ServiceError(
            "INVALID_REQUEST",
            "Sample demo cannot write into a non-sample research project; use host.sample.open instead",
          );
        }
        if (rt.demoBusy) throw new ServiceError("ATTEMPT_ACTIVE", "An experiment is already running");
        rt.demoBusy = true;
        try {
          await runOscillatorWorkflow(
            rt.project,
            { attemptId: "R1", stiffnessNm: 4, updateTarget: true },
            this.science,
          );
          const sumAfterR1 = rt.project.summary();
          if (!sumAfterR1.accepted) {
            rt.project.reviewBinding({
              projectId: rt.projectId,
              requestId: "demo/accept-R1",
              bindingId: defaultBindingId,
              candidate: "R1",
              decision: "Accepted",
              expectedAccepted: null,
              expectedTarget: sumAfterR1.target,
            });
          }
          await runOscillatorWorkflow(
            rt.project,
            { attemptId: "unit-error", stiffnessNm: 4, seedUnitError: true, updateTarget: false },
            this.science,
          );
          await runOscillatorWorkflow(
            rt.project,
            { attemptId: "R2", stiffnessNm: 9, updateTarget: true },
            this.science,
          );
          return rt.project.summary();
        } finally {
          rt.demoBusy = false;
        }
      }
      case "project.export": {
        const rt = this.requireProject(projectId);
        rt.project.assertHealthy();
        const dest = String(p.dest || "");
        if (!dest) throw new ServiceError("INVALID_REQUEST", "dest path is required");
        rt.project.archive(dest);
        return { exported: dest };
      }
      case "project.notebook": {
        const assetPath = resolveAppAsset("fixtures/notebook.json");
        const raw = fs.readFileSync(assetPath, "utf8");
        // The notebook trace that ships with the app.
        const trace: CellExecution[] = JSON.parse(raw);
        return trace.map(e => ({ id: e.executionId, ...provenance(trace, e.executionId) }));
      }
      case "project.evidence":
      case "graph.evidence.get": {
        const project = this.requireProject(projectId).project;
        const id = String(p.attemptId || p.resultId || "");
        const ev = project.evidence(id);
        const fig = ev.manifest.artifacts.find(a => a.kind === "figure" && a.mediaType === "image/svg+xml");
        return {
          ...ev,
          svg: fig ? ev.artifactPayloads[fig.artifactId] : undefined,
          lineage: project.lineage(id),
        };
      }
      case "graph.artifact.get":
        return this.requireProject(projectId).project.artifact(p);
      case "workspace.files.list": {
        const rt = this.requireProject(projectId);
        return { files: listWorkspaceFiles(rt.root, typeof p.dir === "string" ? p.dir : "") };
      }
      case "workspace.files.read": {
        const rt = this.requireProject(projectId);
        return readWorkspaceFile(rt.root, String(p.path || ""));
      }
      case "workspace.git.status": {
        const rt = this.requireProject(projectId);
        return getGitStatus(rt.root);
      }
      case "workspace.diff.turn": {
        const rt = this.requireProject(projectId);
        return getTurnDiff(rt.root, typeof p.path === "string" ? p.path : undefined);
      }

      // --- Interactive Terminal (V-05) ---
      case "terminal.open": {
        const rt = this.requireProject(projectId);
        return rt.terminals.open({
          ...(typeof p.cwd === "string" ? { cwd: p.cwd } : {}),
          ...(typeof p.cols === "number" ? { cols: p.cols } : {}),
          ...(typeof p.rows === "number" ? { rows: p.rows } : {}),
        });
      }
      case "terminal.list": {
        const rt = this.requireProject(projectId);
        return { terminals: rt.terminals.list() };
      }
      case "terminal.input": {
        const rt = this.requireProject(projectId);
        return rt.terminals.input(String(p.terminalId || ""), String(p.data ?? ""));
      }
      case "terminal.resize": {
        const rt = this.requireProject(projectId);
        return rt.terminals.resize(String(p.terminalId || ""), Number(p.cols ?? 80), Number(p.rows ?? 24));
      }
      case "terminal.close": {
        const rt = this.requireProject(projectId);
        return rt.terminals.close(String(p.terminalId || ""));
      }
      case "terminal.subscribe": {
        const rt = this.requireProject(projectId);
        const filterTerm = typeof p.terminalId === "string" ? p.terminalId : null;
        const streamId = randomUUID();
        const fn = (ev: TerminalDataEvent) => {
          if (filterTerm && ev.terminalId !== filterTerm) return;
          conn.send({
            kind: "evt",
            streamId,
            topic: "terminal.data",
            seq: ev.seq,
            provisional: true,
            payload: ev,
          });
        };
        rt.terminalSubs.set(streamId, fn);
        conn.cleanups.set(streamId, () => rt.terminalSubs.delete(streamId));
        const initial = filterTerm ? rt.terminals.getBuffer(filterTerm) : { buffer: "", seq: 0 };
        return { streamId, ...initial };
      }

      // --- Log Jobs (P0/V-07 Benchmark Compatibility) ---
      case "jobs.load": {
        const rt = this.requireProject(projectId);
        return rt.jobs.start(Number(p.count ?? 100000), Number(p.delay ?? 5));
      }
      case "jobs.status": {
        const rt = this.requireProject(projectId);
        return rt.jobs.status();
      }
      case "jobs.lines": {
        const rt = this.requireProject(projectId);
        return rt.jobs.lines(String(p.jobId || ""), Number(p.from ?? 0), Number(p.limit ?? 2000));
      }
      case "jobs.cancel": {
        const rt = this.requireProject(projectId);
        return rt.jobs.cancel(String(p.jobId || ""));
      }

      // --- Out-of-Journal StreamHub (T3 CommandOutputHub pattern) ---
      case "stream.read": {
        const rt = this.requireProject(projectId);
        const sid = String(p.streamId || "");
        if (!sid) throw new ServiceError("INVALID_REQUEST", "streamId is required");
        return rt.streams.readTail(sid, typeof p.maxChars === "number" ? p.maxChars : 64 * 1024);
      }
      case "stream.subscribe": {
        const rt = this.requireProject(projectId);
        const targetStream = String(p.streamId || "");
        if (!targetStream) throw new ServiceError("INVALID_REQUEST", "streamId is required");
        const subId = randomUUID();
        const unsub = rt.streams.subscribe(targetStream, ev => {
          conn.send({ kind: "evt", streamId: subId, topic: "stream.chunk", provisional: true, payload: ev });
        });
        conn.cleanups.set(subId, unsub);
        const initial = rt.streams.readTail(targetStream, typeof p.maxChars === "number" ? p.maxChars : 64 * 1024);
        return { subscriptionId: subId, ...initial };
      }

      // --- Journal & Review ---
      case "journal.subscribe": {
        const rt = this.requireProject(projectId);
        const after = typeof p.afterSequence === "number" ? p.afterSequence : 0;
        const streamId = randomUUID();

        // Live-first subscription (T3 ws.ts pattern): buffer any live commits during multi-page catch-up
        // so zero events are dropped past 256 or across the catch-up/live boundary.
        let catchingUp = true;
        const catchupQueue: EventRecord[] = [];
        let lastSent = after;
        const listener = (ev: EventRecord) => {
          if (catchingUp) {
            catchupQueue.push(ev);
            return;
          }
          if (ev.seq <= lastSent) return;
          lastSent = ev.seq;
          conn.send({
            kind: "evt",
            streamId,
            topic: "journal.event",
            seq: ev.seq,
            payload: ev,
          });
        };
        rt.journalSubs.set(streamId, listener);
        conn.cleanups.set(streamId, () => rt.journalSubs.delete(streamId));

        const firstPage = rt.project.subscribe(rt.projectId, after, 256);
        lastSent = firstPage.events.at(-1)?.seq ?? after;
        let cursor = firstPage.nextAfter;
        const trailingPages: EventRecord[] = [];
        let pageHasMore = firstPage.hasMore;
        while (pageHasMore) {
          const next = rt.project.subscribe(rt.projectId, cursor, 256);
          for (const ev of next.events) {
            if (ev.seq > lastSent) {
              lastSent = ev.seq;
              trailingPages.push(ev);
            }
          }
          cursor = next.nextAfter;
          pageHasMore = next.hasMore;
        }
        catchingUp = false;

        if (trailingPages.length > 0 || catchupQueue.length > 0) {
          setImmediate(() => {
            if (!rt.journalSubs.has(streamId)) return;
            for (const ev of trailingPages) {
              conn.send({ kind: "evt", streamId, topic: "journal.event", seq: ev.seq, payload: ev });
            }
            for (const ev of catchupQueue) {
              if (ev.seq <= lastSent) continue;
              lastSent = ev.seq;
              conn.send({ kind: "evt", streamId, topic: "journal.event", seq: ev.seq, payload: ev });
            }
          });
        }

        return {
          streamId,
          projectId: rt.projectId,
          events: firstPage.events,
          sequence: firstPage.sequence,
          hasMore: firstPage.hasMore,
          nextAfter: firstPage.nextAfter,
          ...(p.includeSnapshot ? { snapshot: rt.project.summary() } : {}),
        };
      }
      case "journal.unsubscribe":
      case "stream.unsubscribe":
      case "harness.events.unsubscribe":
      case "harness.wire.unsubscribe":
      case "terminal.unsubscribe": {
        const streamId = String(p.streamId || p.subscriptionId || "");
        const fn = conn.cleanups.get(streamId);
        if (fn) {
          fn();
          conn.cleanups.delete(streamId);
        }
        return { unsubscribed: Boolean(fn) };
      }
      case "thread.list": {
        const rt = this.requireProject(projectId);
        return { threads: rt.threads.list(Boolean(p.includeArchived)) };
      }
      case "thread.history": {
        const rt = this.requireProject(projectId);
        return rt.threads.history(String(p.threadId || ""));
      }
      case "thread.create": {
        const rt = this.requireProject(projectId);
        return rt.threads.create({
          ...(typeof p.title === "string" ? { title: p.title } : {}),
          ...(p.triage ? { triage: p.triage } : {}),
        });
      }
      case "thread.update": {
        const rt = this.requireProject(projectId);
        return rt.threads.update(String(p.threadId || ""), {
          ...(typeof p.title === "string" ? { title: p.title } : {}),
          ...(p.triage ? { triage: p.triage } : {}),
          ...(Array.isArray(p.items) ? { items: p.items } : {}),
        });
      }
      case "thread.archive": {
        const rt = this.requireProject(projectId);
        return rt.threads.archive(String(p.threadId || ""));
      }
      case "thread.restore": {
        const rt = this.requireProject(projectId);
        return rt.threads.restore(String(p.threadId || ""), p.triage);
      }
      case "journal.receipt": {
        const rt = this.requireProject(projectId);
        return rt.project.receipt(rt.projectId, p.requestId);
      }
      case "journal.verify": {
        const rt = this.requireProject(projectId);
        return rt.project.verify();
      }
      // --- Research Graph & Provenance (V-04) ---
      case "graph.impact": {
        const { nodeId } = z.strictObject({ nodeId: z.string().min(1).max(1024) }).parse(p);
        const graph = this.requireProject(projectId).project.graphSnapshot();
        if (!graph.nodes.some(n => n.id === nodeId)) throw new ServiceError("INVALID_REQUEST", "Unknown graph node");
        return { projectId, sequence: graph.sequence, nodeId, affected: previewImpact(graph, nodeId) };
      }
      case "graph.snapshot": {
        const rt = this.requireProject(projectId);
        return rt.project.graphSnapshot();
      }
      case "graph.query": {
        const rt = this.requireProject(projectId);
        return {
          nodes: rt.project.queryGraph({
            ...(p.kind ? { kind: p.kind } : {}),
            ...(p.freshness ? { freshness: p.freshness } : {}),
            ...(p.status ? { status: p.status } : {}),
            ...(p.bindingId ? { bindingId: p.bindingId } : {}),
          }),
        };
      }
      case "graph.node.get": {
        const rt = this.requireProject(projectId);
        const snap = rt.project.graphSnapshot();
        const nodeId = String(p.nodeId || "");
        const node = snap.nodes.find(n => n.id === nodeId);
        if (!node) throw new ServiceError("INVALID_REQUEST", "Unknown graph node: " + nodeId);
        const edges = snap.edges.filter(e => e.from === nodeId || e.to === nodeId);
        return { node, edges };
      }
      case "graph.lineage.get": {
        const rt = this.requireProject(projectId);
        return rt.project.lineage(String(p.nodeId || p.bindingId || p.digest || p.attemptId || ""));
      }
      case "graph.compare": {
        const rt = this.requireProject(projectId);
        const report = rt.project.compare(String(p.leftId || ""), String(p.rightId || ""));
        const rows = (report.scalarDiffs ?? []).filter(r => !r.reason || r.reason === "conversion_required");
        if (rows.length) {
          const pairs = rows.map(r => [
            // A row without a reason has a quantity on both sides, so both results exist.
            rt.project.results.get(p.leftId)?.artifacts.find(a => a.artifactId === r.leftId),
            rt.project.results.get(p.rightId)?.artifacts.find(a => a.artifactId === r.rightId),
          ]);
          try {
            const { items } = await this.science.call<{ items: Record<string, unknown>[] }>("quantity.compare", {
              pairs,
            });
            rows.forEach((r, i) =>
              Object.assign(r, { reason: undefined, delta: null, ratio: null, unitsCompatible: false }, items[i]),
            );
          } catch {
            for (const r of rows)
              Object.assign(r, {
                reason: "conversion_unavailable",
                delta: null,
                ratio: null,
                unitsCompatible: false,
              });
          }
          const q = report.primaryComparison;
          report.primaryDelta = q?.delta ?? null;
          report.primaryRatio = q?.ratio ?? null;
          report.primaryUnit = q?.deltaUnit ?? q?.leftUnit ?? null;
          report.unitsCompatible = !!q?.unitsCompatible;
        }
        return report;
      }

      // --- Science Worker (V-04) ---
      case "science.env":
        return await this.science.environment();
      case "science.cas.verify":
        return p.mode === "oscillator"
          ? await this.science.verifyOscillatorCas(p)
          : await this.science.verifyIdentityCas({
              lhs: String(p.lhs || "0"),
              rhs: String(p.rhs || "0"),
              symbols: Array.isArray(p.symbols) ? p.symbols.map(String) : undefined,
              ...(p.assumptions && typeof p.assumptions === "object" ? { assumptions: p.assumptions } : {}),
            });
      case "science.units.check":
        return await this.science.checkUnits(p);
      case "science.oscillator.editStiffness": {
        const project = this.requireProject(projectId).project;
        const { expectedTarget, stiffnessNm } = p;
        if (
          !requestId ||
          !Number.isFinite(stiffnessNm) ||
          stiffnessNm <= 0 ||
          typeof expectedTarget !== "string" ||
          !/^[a-f0-9]{64}$/.test(expectedTarget)
        )
          throw new ServiceError("INVALID_REQUEST", "Positive stiffness, target digest and request ID required");
        const prior = project.events.find(e => e.requestId === requestId);
        if (prior) {
          if (
            prior.type !== "TargetChanged" ||
            prior.data.previous !== expectedTarget ||
            prior.data.stiffnessNm !== stiffnessNm
          )
            throw new ServiceError("REQUEST_ID_REUSED", "Different oscillator edit");
          return { target: prior.data.target };
        }
        if (project.target !== expectedTarget) throw new ServiceError("REVIEW_CONFLICT", "Oscillator inputs changed");
        const previous = JSON.parse(project.bytes(expectedTarget).toString());
        if (!Number.isFinite(previous.stiffnessNm))
          throw new ServiceError("INVALID_REQUEST", "Expected oscillator inputs");
        const target = project.json(oscillatorInputs({ ...previous, stiffnessNm }));
        project.commit({ requestId, type: "TargetChanged", data: { target, previous: expectedTarget, stiffnessNm } });
        return { target };
      }
      case "science.oscillator.run": {
        const rt = this.requireProject(projectId);
        return await runOscillatorWorkflow(
          rt.project,
          {
            attemptId: String(p.attemptId || ""),
            ...(p.bindingId ? { bindingId: String(p.bindingId) } : {}),
            ...(p.massKg !== undefined ? { massKg: Number(p.massKg) } : {}),
            stiffnessNm: Number(p.stiffnessNm ?? 4),
            ...(p.displacementM !== undefined ? { displacementM: Number(p.displacementM) } : {}),
            ...(p.velocityMs !== undefined ? { velocityMs: Number(p.velocityMs) } : {}),
            ...(p.toleranceM !== undefined ? { toleranceM: Number(p.toleranceM) } : {}),
            seedUnitError: Boolean(p.seedUnitError),
            updateTarget: p.updateTarget !== false,
          },
          this.science,
        );
      }
      case "science.verify.record": {
        const rt = this.requireProject(projectId);
        const reqId = requestId || `verify/${p.check?.checkId || randomUUID()}`;
        return rt.project.recordVerification(reqId, p.check);
      }
      case "science.metrology.propagate":
        return await this.science.propagateUncertainty(forwardParams(p));
      case "science.metrology.fit":
        return await this.science.calibrationFit(forwardParams(p));
      case "science.metrology.auditUnits":
        return await this.science.auditUnits({ source: String(p.source || "") });
      case "project.rerunVerify": {
        const rt = this.requireProject(projectId);
        const attemptId = String(p.attemptId || "");
        if (!attemptId) {
          throw new ServiceError("INVALID_REQUEST", "attemptId is required for project.rerunVerify");
        }
        if (rt.project.results.get(attemptId)?.execution?.engineId === "adept.science.calibration")
          return rerunCalibration(rt.project, attemptId, requestId || randomUUID());
        return await this.rerunVerifyAttempt(rt.project, attemptId, requestId);
      }

      // --- Execution ---
      case "exec.sandbox.probe": {
        const rt = this.requireProject(projectId);
        return rt.supervisor.probe();
      }

      // --- Harnesses ---
      case "harness.catalog.list":
        return { profiles: this.profiles.list() };
      case "harness.profile.register":
        return this.profiles.register(p.profile ?? p);
      case "harness.profile.remove":
        return { removed: this.profiles.remove(String(p.profileId || "")) };
      case "harness.profile.probe": {
        const checkVersion = p.checkVersion !== false;
        const keychainRefs = this.getKeychainRefsSafe();
        if (p.profileId) {
          const prof = this.profiles.get(String(p.profileId));
          if (!prof) throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown profile: " + p.profileId);
          return probeHarnessProfile(prof, { ...this.probeEnv, keychainRefs, checkVersion });
        }
        return {
          results: this.profiles
            .list()
            .map(prof => probeHarnessProfile(prof, { ...this.probeEnv, keychainRefs, checkVersion })),
        };
      }
      case "harness.diagnostics.list": {
        const keychainRefs = this.getKeychainRefsSafe();
        const homeDir = this.probeEnv.homeDir ?? os.homedir();
        const byProfile: Record<string, unknown> = {};
        for (const prof of this.profiles.list()) {
          const probe = probeHarnessProfile(prof, { ...this.probeEnv, keychainRefs, checkVersion: false });
          const accountKey = prof.id === "codex" ? resolveCodexAccountKey(homeDir) : "default";
          byProfile[prof.id] = this.diagnostics.evaluate(prof.id, {
            cliVersion: probe.cliVersion,
            executableDigest: probe.executableDigest ?? null,
            accountKey,
          });
        }
        return { diagnostics: byProfile };
      }
      case "harness.conformance.run": {
        const pid = String(p.profileId || "");
        const prof = this.profiles.get(pid);
        if (!prof) throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown profile: " + pid);
        const keychainRefs = this.getKeychainRefsSafe();
        const probe = probeHarnessProfile(prof, { ...this.probeEnv, keychainRefs, checkVersion: true });
        const homeDir = this.probeEnv.homeDir ?? os.homedir();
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
        const record = this.diagnostics.recordConformance({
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
      }
      case "harness.live.probe": {
        const pid = String(p.profileId || "");
        const prof = this.profiles.get(pid);
        if (!prof) throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown profile: " + pid);
        const rt = this.requireProject(projectId);
        const keychainRefs = this.getKeychainRefsSafe();
        const probe = probeHarnessProfile(prof, { ...this.probeEnv, keychainRefs, checkVersion: true });
        const homeDir = this.probeEnv.homeDir ?? os.homedir();
        const accountKey = prof.id === "codex" ? resolveCodexAccountKey(homeDir) : "default";
        const modelPin = typeof p.model === "string" && p.model.trim() ? p.model.trim() : null;
        const sess = await rt.harness.startSession({
          profileId: prof.id,
          model: modelPin,
          permissionMode: "supervised",
          ownerClientId: conn.clientId,
          allowUnverifiedAuth: !prof.builtin && probe.authStatus === "unknown",
        });
        let probeTimer: NodeJS.Timeout | undefined;
        const turn = await Promise.race([
          rt.harness.sendTurn({
            sessionId: sess.sessionId,
            prompt: "ADEPT live probe: reply with OK only.",
            ...(modelPin ? { pinnedModel: modelPin } : {}),
            ownerClientId: conn.clientId,
            awaitCompletion: true,
          }),
          new Promise<never>((_, rej) => {
            probeTimer = setTimeout(() => rej(new Error("Live probe timed out (45s)")), 45_000);
          }),
        ]).finally(() => clearTimeout(probeTimer)); // Without this the process stays alive until the timeout.
        // With awaitCompletion the turn has finished; sendTurn returns the "running" shape only without it.
        if (!("outcome" in turn)) throw new ServiceError("HARNESS_UNAVAILABLE", "Live probe turn did not finish");
        const verified = turn.outcome === "completed" && String(turn.text || "").trim().length > 0;
        const resolvedModel = turn.resolvedModel ?? sess.resolvedModel ?? turn.effectiveModel ?? null;
        const record = this.diagnostics.recordLive({
          profileId: prof.id,
          cliVersion: probe.cliVersion,
          executablePath: probe.cliPath,
          executableDigest: probe.executableDigest ?? null,
          transport: probe.effectiveTransport,
          accountKey,
          verified,
          model: resolvedModel,
          error: turn.error ?? null,
        });
        return {
          verified,
          outcome: turn.outcome,
          resolvedModel,
          modelSelectionVerified: Boolean(turn.modelSelectionVerified),
          diagnostic: record,
        };
      }
      case "harness.models.resetHealth": {
        const pid = String(p.profileId || "");
        if (!pid) throw new ServiceError("INVALID_REQUEST", "profileId is required");
        this.modelHealth.invalidateProfile(pid);
        this.modelCache.delete(pid);
        return { reset: true, profileId: pid };
      }
      case "harness.models.list": {
        const refresh = Boolean(p.refresh);
        const SUCCESS_TTL_MS = 5 * 60 * 1000;
        const FAILURE_TTL_MS = 15 * 1000;
        const now = Date.now();
        const homeDir = this.probeEnv.homeDir ?? os.homedir();
        if (p.profileId) {
          const pid = String(p.profileId);
          const prof = this.profiles.get(pid);
          if (!prof) throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown profile: " + pid);
          const accountKey = prof.id === "codex" ? resolveCodexAccountKey(homeDir) : "default";
          const healthSnap = this.modelHealth.getSnapshot(prof.id, accountKey, now);
          const cached = this.modelCache.get(pid);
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
          const res = await discoverHarnessModels(prof, this.probeEnv, process.cwd(), healthSnap, {
            keychain: this.keychain,
            policy: this.config.get(),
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
          this.modelCache.set(pid, { fetchedAt: now, result: res });
          return res;
        }
        const byProfile: Record<string, unknown> = {};
        for (const [k, v] of this.modelCache.entries()) byProfile[k] = v.result;
        return { byProfile };
      }
      case "harness.session.start": {
        const rt = this.requireProject(projectId);
        return await rt.harness.startSession({
          sessionId: p.sessionId,
          requestId,
          profileId: String(p.profileId || ""),
          model: p.model ?? null,
          permissionMode: p.permissionMode,
          parentSessionId: p.parentSessionId ?? null,
          cwd: p.cwd,
          ownerClientId: conn.clientId,
          allowUnverifiedAuth: Boolean(p.allowUnverifiedAuth),
          ...(typeof p.resumeThreadId === "string" && p.resumeThreadId ? { resumeThreadId: p.resumeThreadId } : {}),
        });
      }
      case "harness.session.list": {
        const rt = this.requireProject(projectId);
        return { sessions: rt.harness.listSessions() };
      }
      case "harness.turn.send": {
        const rt = this.requireProject(projectId);
        const rawPrompt = String(p.prompt || "");
        const agentLang = p.agentLang === "en" || p.agentLang === "ru" ? p.agentLang : null;
        const manuscriptLang = p.manuscriptLang === "en" || p.manuscriptLang === "ru" ? p.manuscriptLang : null;
        let languageDirective: string | undefined;
        if (agentLang) {
          const msNote =
            manuscriptLang === "en"
              ? " Write manuscript/LaTeX text in English (EN)."
              : manuscriptLang === "ru"
                ? " Пиши текст рукописи и LaTeX на русском языке (RU)."
                : "";
          languageDirective =
            agentLang === "en"
              ? `[ADEPT Language Policy: Reply to the user strictly in English (EN), regardless of the language of the user's message.${msNote}]`
              : `[ADEPT Language Policy: Отвечай пользователю строго на русском языке (RU), независимо от языка сообщения пользователя.${msNote}]`;
        }
        return await rt.harness.sendTurn({
          sessionId: String(p.sessionId || ""),
          turnId: p.turnId,
          requestId,
          ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
          ...(typeof p.taskId === "string" && p.taskId ? { taskId: p.taskId } : {}),
          prompt: rawPrompt,
          ...(languageDirective ? { languageDirective } : {}),
          ...(p.mode === "plan" || p.mode === "research" || p.mode === "review" ? { mode: p.mode } : {}),
          ...(p.mutating === true ? { mutating: true } : {}),
          ...(typeof p.approvedPlanId === "string" && p.approvedPlanId ? { approvedPlanId: p.approvedPlanId } : {}),
          ...(typeof p.approvedPlanRevision === "number" ? { approvedPlanRevision: p.approvedPlanRevision } : {}),
          ...(typeof p.approvedPlanDigest === "string" && p.approvedPlanDigest
            ? { approvedPlanDigest: p.approvedPlanDigest }
            : {}),
          pinnedModel: p.pinnedModel,
          ownerClientId: conn.clientId,
          awaitCompletion: p.awaitCompletion !== false,
        });
      }
      case "harness.turn.queue": {
        const rt = this.requireProject(projectId);
        const rawPrompt = String(p.prompt || "");
        const agentLang = p.agentLang === "en" || p.agentLang === "ru" ? p.agentLang : null;
        const manuscriptLang = p.manuscriptLang === "en" || p.manuscriptLang === "ru" ? p.manuscriptLang : null;
        const languageDirective = agentLang
          ? agentLang === "en"
            ? `[ADEPT Language Policy: Reply to the user strictly in English (EN), regardless of the language of the user's message.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
            : `[ADEPT Language Policy: Отвечай пользователю строго на русском языке (RU), независимо от языка сообщения пользователя.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
          : undefined;
        return await rt.harness.queueTurn({
          sessionId: String(p.sessionId || ""),
          turnId: p.turnId,
          requestId,
          ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
          ...(typeof p.taskId === "string" && p.taskId ? { taskId: p.taskId } : {}),
          prompt: rawPrompt,
          ...(languageDirective ? { languageDirective } : {}),
          ...(p.mode === "plan" || p.mode === "research" || p.mode === "review" ? { mode: p.mode } : {}),
          ...(p.mutating === true ? { mutating: true } : {}),
          ...(typeof p.approvedPlanId === "string" && p.approvedPlanId ? { approvedPlanId: p.approvedPlanId } : {}),
          ...(typeof p.approvedPlanRevision === "number" ? { approvedPlanRevision: p.approvedPlanRevision } : {}),
          ...(typeof p.approvedPlanDigest === "string" && p.approvedPlanDigest
            ? { approvedPlanDigest: p.approvedPlanDigest }
            : {}),
          pinnedModel: p.pinnedModel,
          ownerClientId: conn.clientId,
          awaitCompletion: Boolean(p.awaitCompletion),
        });
      }
      case "harness.turn.steer": {
        const rt = this.requireProject(projectId);
        const rawPrompt = String(p.prompt || "");
        const agentLang = p.agentLang === "en" || p.agentLang === "ru" ? p.agentLang : null;
        const manuscriptLang = p.manuscriptLang === "en" || p.manuscriptLang === "ru" ? p.manuscriptLang : null;
        const languageDirective = agentLang
          ? agentLang === "en"
            ? `[ADEPT Language Policy: Reply to the user strictly in English (EN), regardless of the language of the user's message.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
            : `[ADEPT Language Policy: Отвечай пользователю строго на русском языке (RU), независимо от языка сообщения пользователя.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
          : undefined;
        return await rt.harness.steerTurn({
          sessionId: String(p.sessionId || ""),
          turnId: p.turnId,
          requestId,
          ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
          ...(typeof p.taskId === "string" && p.taskId ? { taskId: p.taskId } : {}),
          prompt: rawPrompt,
          ...(languageDirective ? { languageDirective } : {}),
          ...(p.mode === "plan" || p.mode === "research" || p.mode === "review" ? { mode: p.mode } : {}),
          ...(p.mutating === true ? { mutating: true } : {}),
          ...(typeof p.approvedPlanId === "string" && p.approvedPlanId ? { approvedPlanId: p.approvedPlanId } : {}),
          ...(typeof p.approvedPlanRevision === "number" ? { approvedPlanRevision: p.approvedPlanRevision } : {}),
          ...(typeof p.approvedPlanDigest === "string" && p.approvedPlanDigest
            ? { approvedPlanDigest: p.approvedPlanDigest }
            : {}),
          pinnedModel: p.pinnedModel,
          ownerClientId: conn.clientId,
          awaitCompletion: p.awaitCompletion !== false,
        });
      }
      case "harness.turn.interrupt":
      case "harness.turn.cancel": {
        const rt = this.requireProject(projectId);
        return await rt.harness.cancelTurn(
          String(p.sessionId || ""),
          p.turnId,
          typeof p.timeoutMs === "number" ? p.timeoutMs : 4000,
        );
      }
      case "harness.lease.acquire": {
        const rt = this.requireProject(projectId);
        return rt.harness.acquireLease(String(p.sessionId || ""), conn.clientId);
      }
      case "harness.lease.release": {
        const rt = this.requireProject(projectId);
        return rt.harness.releaseLease(String(p.sessionId || ""), conn.clientId);
      }
      case "harness.events.subscribe": {
        const rt = this.requireProject(projectId);
        const filterSession = typeof p.sessionId === "string" ? p.sessionId : null;
        const streamId = randomUUID();
        const fn = (ev: NormalizedTurnEvent) => {
          if (filterSession && ev.sessionId !== filterSession) return;
          conn.send({ kind: "evt", streamId, topic: "harness.event", provisional: true, payload: ev });
        };
        rt.harnessEventSubs.set(streamId, fn);
        conn.cleanups.set(streamId, () => rt.harnessEventSubs.delete(streamId));
        return { streamId };
      }
      case "harness.wire.read": {
        const rt = this.requireProject(projectId);
        return {
          records: rt.harness.readWire(String(p.sessionId || ""), Number(p.afterSeq ?? 0), Number(p.limit ?? 200)),
        };
      }
      case "harness.wire.subscribe": {
        const rt = this.requireProject(projectId);
        const filterSession = typeof p.sessionId === "string" ? p.sessionId : null;
        const streamId = randomUUID();
        const fn = (rec: WireRecord) => {
          if (filterSession && rec.sessionId !== filterSession) return;
          conn.send({ kind: "evt", streamId, topic: "harness.wire", provisional: true, payload: rec });
        };
        rt.harnessWireSubs.set(streamId, fn);
        conn.cleanups.set(streamId, () => rt.harnessWireSubs.delete(streamId));
        return { streamId };
      }
      default:
        throw new ServiceError("INVALID_REQUEST", "Unsupported host method: " + req.method);
    }
  }

  private async rerunVerifyAttempt(project: Project, attemptId: string, requestId?: string) {
    let ev: ReturnType<Project["evidence"]>;
    try {
      ev = project.evidence(attemptId);
    } catch {
      throw new ServiceError("ATTEMPT_NOT_FOUND", `No committed result for attempt '${attemptId}'`);
    }
    const norm = normalizeResultManifest(ev.manifest);
    if (ev.manifest.schema === 2) {
      try {
        assertManifestV2ProvenanceInvariants(ev.manifest);
      } catch (err) {
        throw new ServiceError(
          "REPRODUCIBILITY_FAILED",
          err instanceof Error ? err.message : "ResultManifest v2 provenance mismatch",
          err instanceof ServiceError ? err.failure.details : undefined,
        );
      }
      const actualSourceDigest = digest(Buffer.from(String(ev.source || ""), "utf8"));
      if (actualSourceDigest !== ev.manifest.sourceDigest) {
        throw new ServiceError(
          "REPRODUCIBILITY_FAILED",
          `Source digest mismatch during rerun-verify: expected ${ev.manifest.sourceDigest.slice(0, 12)}, got ${actualSourceDigest.slice(0, 12)}`,
        );
      }
    }
    const spec = norm.reproducibility;
    const engineId = ev.manifest.execution?.engineId;
    if (!spec || !engineId || !SUPPORTED_EXECUTION_ENGINES.includes(engineId) || spec.criterion === "unavailable")
      throw new ServiceError("INVALID_REQUEST", "No verified execution metadata for this run");
    if (
      engineId === "adept.science.oscillator" &&
      digest(fs.readFileSync(this.science.workerPath)) !== ev.manifest.sourceDigest
    )
      throw new ServiceError("REPRODUCIBILITY_FAILED", "Installed worker differs from the recorded source");
    // P0-2: Validate statistical spec strictly before executing (no silent clamping, no unknown methods)
    let runsRequested = 1;
    if (spec.criterion === "statistical") {
      if (!spec.statistical) {
        throw new ServiceError("INVALID_REQUEST", "Statistical reproducibility requires statistical specification");
      }
      if (!(SUPPORTED_STATISTICAL_METHODS as readonly string[]).includes(spec.statistical.method)) {
        throw new ServiceError(
          "INVALID_REQUEST",
          `Unsupported statistical equivalence method: '${spec.statistical.method}' (supported: ${SUPPORTED_STATISTICAL_METHODS.join(", ")})`,
        );
      }
      if (
        !Number.isInteger(spec.statistical.runs) ||
        spec.statistical.runs < 2 ||
        spec.statistical.runs > MAX_STATISTICAL_RERUN_RUNS
      ) {
        throw new ServiceError(
          "INVALID_REQUEST",
          `Statistical runs must be an integer between 2 and ${MAX_STATISTICAL_RERUN_RUNS} (requested: ${spec.statistical.runs})`,
        );
      }
      runsRequested = spec.statistical.runs;
    }

    // P1-3: Verify actual live environment digest against expected environmentDigest
    const expectedEnvironmentDigest = spec.environmentDigest || norm.environmentDigest;
    const currentEnv =
      engineId === "adept.script.node"
        ? { runtime: "node", version: process.version }
        : await this.science.environment();
    const observedEnvironmentDigest = digest(canonical(currentEnv));
    const environmentMatched = observedEnvironmentDigest === expectedEnvironmentDigest;

    const observedValues: number[] = [];
    const observedDigests: string[] = [];
    let runsExecuted = 0;
    let runsValid = 0;
    let runsFailed = 0;
    let sandboxDriver: string | undefined;
    /** Resource-scope outcomes of the reruns (SEC-06), added to the verification details. */
    const sandboxNotes = new Set<string>();
    const stagingRoot = path.join(project.dir, "runtime", "rerun");
    const entrypointName =
      ev.manifest.schema === 2 && ev.manifest.execution?.entrypoint
        ? path.basename(ev.manifest.execution.entrypoint)
        : undefined;
    const scalarRequired =
      spec.criterion === "statistical" || (spec.criterion === "numerical" && norm.primaryValue !== null);

    const executeOnce = async (
      runIndex: number,
    ): Promise<{ valid: boolean; value: number | null; outDigest: string; error?: string }> => {
      if (engineId === "adept.science.oscillator") {
        // The recorded input of the run; a field that is missing or not a number takes the oscillator default.
        const num = (key: string) => {
          const v = field(ev.input, key);
          return typeof v === "number" ? v : undefined;
        };
        const res = await this.science.solveOscillator({
          massKg: num("massKg") ?? num("mass_kg") ?? 1,
          stiffnessNm: num("stiffnessNm") ?? num("stiffness_n_per_m") ?? 4,
          displacementM: num("displacementM") ?? 1,
          velocityMs: num("velocityMs") ?? 0,
          toleranceM: num("toleranceM") ?? 1e-6,
          seedUnitError: Boolean(field(ev.input, "seedUnitError")),
        });
        sandboxDriver = "science-worker-isolated";
        return {
          valid:
            Number.isFinite(res.period) &&
            res.checks.every(c => c.passed) &&
            ev.manifest.artifacts.every(a => {
              if (a.kind !== "figure" || !a.seriesDigest) return true;
              // The adept.plot.v1 file that the oscillator run wrote.
              const plot = JSON.parse(project.bytes(a.seriesDigest).toString()) as {
                series: { id: string; x: number[]; y: number[] }[];
              };
              return plot.series.every(r => {
                if (!isOscillatorSeries(r.id)) return false;
                const expected = res.samples[r.id];
                return (
                  r.x.length === res.samples.t.length &&
                  r.y.length === r.x.length &&
                  r.x.every((t, i) => Math.abs(t - res.samples.t[i]) <= 1e-9 && Math.abs(r.y[i] - expected[i]) <= 1e-9)
                );
              });
            }),
          value: Number.isFinite(res.period) ? res.period : null,
          outDigest: digest(canonical({ value: res.period, unit: "s" })),
        };
      }

      // P0-3: Execute script strictly through V-02 OS sandbox driver with scrubbed env
      const runtime = engineId === "adept.script.node" ? "node" : "python";
      const runRes = await runSandboxedScriptOnce({
        runtime,
        source: String(ev.source || ""),
        inputJson: ev.input ?? {},
        stagingRoot,
        entrypointName,
        extraEnv: {
          ADEPT_RERUN_INDEX: String(runIndex),
          ADEPT_SEEDS_JSON: JSON.stringify(spec.seeds ?? {}),
        },
      });
      sandboxDriver = runRes.sandbox.driver;

      // P1-3: Independently compute SHA-256 over actual raw stdout bytes (NEVER trust script-reported digest)
      const outDigest = digest(runRes.stdout);
      // Kept for valid runs too: a clean exit after hitting the process cap may have degraded results.
      if (runRes.resourceNote) sandboxNotes.add(runRes.resourceNote);
      const error = sandboxedRunError(runRes);
      if (error) return { valid: false, value: null, outDigest, error };

      const trimmed = runRes.stdout.toString("utf8").trim();
      let parsedVal: number | null = null;
      try {
        const parsed = JSON.parse(trimmed);
        if (typeof parsed === "number" && Number.isFinite(parsed)) {
          parsedVal = parsed;
        } else if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          if (typeof parsed.value === "number" && Number.isFinite(parsed.value)) {
            parsedVal = parsed.value;
          }
        }
      } catch {
        const num = Number(trimmed);
        if (trimmed && Number.isFinite(num)) parsedVal = num;
      }

      const valid = scalarRequired ? parsedVal !== null : true;
      return { valid, value: parsedVal, outDigest };
    };

    for (let i = 0; i < runsRequested; i++) {
      runsExecuted++;
      try {
        const r = await executeOnce(i);
        observedDigests.push(r.outDigest);
        if (r.valid) {
          runsValid++;
          if (r.value !== null) observedValues.push(r.value);
        } else {
          runsFailed++;
        }
      } catch {
        runsFailed++;
      }
    }

    const originalValue = norm.primaryValue;
    const originalDigest = norm.primaryArtifactDigest;
    const observedDigest = observedDigests[0];
    let observedValue: number | null = observedValues.length > 0 ? observedValues[0] : null;
    let maxAbsDiff: number | null = null;
    let maxRelDiff: number | null = null;
    let pValue: number | null | undefined;
    let ciLow: number | null | undefined;
    let ciHigh: number | null | undefined;
    let passed = false;
    let details = "";

    if (spec.criterion === "bitwise") {
      if (!environmentMatched) {
        passed = false;
        details = `Bitwise reproduction failed: environmentDigest mismatch (expected ${expectedEnvironmentDigest.slice(0, 12)}, observed ${observedEnvironmentDigest.slice(0, 12)})`;
      } else if (runsFailed > 0 || !observedDigest) {
        passed = false;
        details = `Bitwise reproduction failed: sandboxed rerun failed (${runsFailed}/${runsRequested} failed)`;
      } else {
        const digestMatch = observedDigest === originalDigest;
        const valueMatch = originalValue === null || observedValue === null ? true : observedValue === originalValue;
        passed = digestMatch && valueMatch;
        if (originalValue !== null && observedValue !== null) {
          maxAbsDiff = Math.abs(observedValue - originalValue);
          maxRelDiff = originalValue !== 0 ? maxAbsDiff / Math.abs(originalValue) : null;
        }
        details = passed
          ? `Bitwise reproduction matched digest ${observedDigest.slice(0, 12)} in sandbox (${sandboxDriver})`
          : `Bitwise mismatch: expected digest ${originalDigest.slice(0, 12)}, got ${observedDigest.slice(0, 12)}`;
      }
    } else if (spec.criterion === "numerical") {
      const atol = spec.atol ?? 1e-9;
      const rtol = spec.rtol ?? 1e-9;
      if (runsFailed > 0) {
        passed = false;
        details = `Numerical reproduction failed: rerun produced invalid or failed output (${runsFailed}/${runsRequested} failed)`;
      } else if (originalValue === null || observedValue === null) {
        passed = Boolean(observedDigest && observedDigest === originalDigest);
        details = passed
          ? "Numerical rerun matched artifact digest (non-scalar result)"
          : "Numerical rerun failed: missing scalar value and digest mismatch";
      } else {
        maxAbsDiff = Math.abs(observedValue - originalValue);
        maxRelDiff = originalValue !== 0 ? maxAbsDiff / Math.abs(originalValue) : null;
        const limit = atol + rtol * Math.abs(originalValue);
        passed = maxAbsDiff <= limit;
        details = passed
          ? `Numerical reproduction passed (|Δ|=${maxAbsDiff.toExponential(3)} <= ${limit.toExponential(3)}, sandbox=${sandboxDriver})`
          : `Numerical reproduction failed (|Δ|=${maxAbsDiff.toExponential(3)} > ${limit.toExponential(3)}; expected ${originalValue}, got ${observedValue})`;
      }
    } else {
      // P0-2: Authentic statistical equivalence via Student-t TOST or CI equivalence; fail closed on incomplete samples
      const stat = spec.statistical!;
      const allowPartial = Boolean(stat.allowPartialSamples);
      if (originalValue === null) {
        passed = false;
        details = "Statistical reproduction failed: original attempt has no numeric reference value";
      } else if ((!allowPartial && (runsFailed > 0 || runsValid < runsRequested)) || observedValues.length < 2) {
        passed = false;
        details = `Statistical reproduction failed: incomplete sample (${runsValid}/${runsRequested} valid, ${runsFailed} failed)`;
      } else {
        const eq = await this.science.verifyStatisticalEquivalence({
          method: stat.method,
          samples: observedValues,
          referenceValue: originalValue,
          equivalenceMargin: stat.equivalenceMargin,
          confidenceLevel: stat.confidenceLevel,
        });
        observedValue = eq.mean;
        maxAbsDiff = Math.abs(eq.mean - originalValue);
        maxRelDiff = originalValue !== 0 ? maxAbsDiff / Math.abs(originalValue) : null;
        pValue = eq.pValue;
        ciLow = eq.ciLow;
        ciHigh = eq.ciHigh;
        passed = eq.passed;
        const pInfo = eq.pValue !== null ? `, p=${eq.pValue.toExponential(3)}` : "";
        details = passed
          ? `Statistical equivalence passed (${eq.method}, n=${eq.n}/${runsRequested}, CI=[${eq.ciLow.toFixed(6)}, ${eq.ciHigh.toFixed(6)}]${pInfo})`
          : `Statistical equivalence failed (${eq.method}, n=${eq.n}/${runsRequested}, CI=[${eq.ciLow.toFixed(6)}, ${eq.ciHigh.toFixed(6)}]${pInfo}, margin=±${stat.equivalenceMargin})`;
      }
    }

    if (sandboxNotes.size) details += `; sandbox: ${[...sandboxNotes].join("; ")}`;

    const verificationId = `repro-${attemptId}-${randomUUID().slice(0, 8)}`;
    const record: ReproducibilityVerification = {
      verificationId,
      attemptId,
      criterion: spec.criterion,
      passed,
      runsRequested,
      runsExecuted,
      runsValid,
      runsFailed,
      ...(spec.criterion === "statistical" && spec.statistical ? { method: spec.statistical.method } : {}),
      ...(pValue !== undefined ? { pValue } : {}),
      ...(ciLow !== undefined ? { ciLow } : {}),
      ...(ciHigh !== undefined ? { ciHigh } : {}),
      environmentMatched,
      expectedEnvironmentDigest,
      observedEnvironmentDigest,
      ...(sandboxDriver ? { sandboxDriver } : {}),
      observedValue,
      originalValue,
      maxAbsDiff,
      maxRelDiff,
      ...(observedDigest ? { observedDigest } : {}),
      originalDigest,
      details,
      verifiedAt: new Date().toISOString(),
    };
    project.recordReproducibilityVerification(requestId || `rerun-verify/${verificationId}`, record);

    if (!passed) {
      throw new ServiceError("REPRODUCIBILITY_FAILED", details, record);
    }
    return record;
  }

  private buildFrozenEvidencePacket(project: Project, attemptId: string, bindingId: string) {
    const ev = project.evidence(attemptId);
    const norm = normalizeResultManifest(ev.manifest, bindingId);
    const maxSourceChars = 16_000;
    const rawSource = String(ev.source || "");
    const sourceTruncated = rawSource.length > maxSourceChars;
    // Unified scientific check deduplication shared with Inspector & ComparisonPanel
    const dedupChecks = deduplicateScientificChecks<ScientificCheckIdentity>(
      ev.manifest.checks ?? [],
      ev.verifications ?? [],
    );
    const packet = {
      schema: norm.schema,
      attemptId,
      bindingId,
      artifactDigest: norm.primaryArtifactDigest,
      sourceDigest: norm.sourceDigest,
      inputRevision: ev.manifest.attempt.inputRevision,
      environmentDigest: norm.environmentDigest,

      primaryValue: norm.primaryValue,
      primaryUnit: norm.primaryUnit,
      primaryLabel: norm.primaryLabel,
      inputs: ev.input,
      environment: ev.environment,
      checks: dedupChecks,
      sourceCode: rawSource.slice(0, maxSourceChars),
      conventions: { unitSystem: "SI" },
    };
    const digest = project.json(packet);
    return {
      packet,
      digest,
      sourceLength: rawSource.length,
      sourceTruncated,
      maxSourceChars,
      includedSections: ["inputs", "source", "environment", "results", "checks"],
      excludedSections: ["authorChatHistory", "siblingReviews", "siblingObjections"],
    };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    for (const c of [...this.clients]) c.close();
    this.clients.clear();
    for (const rt of [...this.projects.values()]) {
      rt.unsubCommit();
      rt.unsubHarnessEvent();
      rt.unsubHarnessWire();
      rt.unsubTerminalData();
      rt.terminals.closeAll();
      await rt.harness.closeAll().catch(() => {});
      await rt.streams.close().catch(() => {});
      try {
        rt.project.close();
      } catch {
        // Shutting down: a project that fails to close releases its files when the process exits.
      }
    }
    this.projects.clear();
    this.rootToId.clear();
    await new Promise<void>(resolve => {
      if (!this.ipcServer) return resolve();
      this.ipcServer.close(() => resolve());
    });
    await new Promise<void>(resolve => {
      if (!this.wsServer) return resolve();
      this.wsServer.close(() => resolve());
    });
    try {
      this.zotero.close();
    } catch {
      // Shutting down: the process exits next and the OS releases the database.
    }
    try {
      this.lock.close();
    } catch {
      // Shutting down: the process exits next and the OS releases the lock file.
    }
  }
}
