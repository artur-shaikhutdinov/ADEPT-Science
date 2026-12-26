import { attachmentRpc, importPdf } from "./libraryFiles.ts";
import { compilePaper, texStatus } from "./texRuntime.ts";
import { Zotero } from "./zotero.ts";
import { recoverDataStaging, hasActiveData } from "./data.ts";
import { setHostKey } from "./dataLinks.ts";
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
  digest,
  failureOf,
  isRpcMethod,
  parseRpcParams,
  PROTOCOL_VERSION,
  rpcMethods,
  ServiceError,
  type EventRecord,
  type ExecutionEngineId,
  type HostConfig,
  type HostRecentProject,
  type HostRestoreReport,
  type HostRestoreSkip,
  type InboxItem,
  type InboxState,
  type NormalizedTurnEvent,
  type PermissionMode,
  type ReproducibilitySpec,
  type RpcFrame,
  type RpcMethod,
  type RpcReqFrame,
  type RpcResFrame,
  type SampleProjectKind,
  type TerminalDataEvent,
  PERMISSION_RANK,
} from "../../../packages/contracts/src/index.ts";
import { pageInput, prepareLibrarySearch } from "./librarySearch.ts";
import { comparisonHandlers } from "./handlers/comparison.ts";
import { dataHandlers } from "./handlers/data.ts";
import { execHandlers } from "./handlers/exec.ts";
import { graphHandlers } from "./handlers/graph.ts";
import { harnessHandlers } from "./handlers/harness.ts";
import { profilesHandlers, type ModelCache } from "./handlers/profiles.ts";
import { projectsHandlers } from "./handlers/projects.ts";
import { reviewHandlers } from "./handlers/review.ts";
import { samplesHandlers } from "./handlers/samples.ts";
import { scienceHandlers } from "./handlers/science.ts";
import {
  findUnmapped,
  mergeUnmapped,
  type ProjectRuntime,
  type RpcCall,
  type RpcHandlers,
  type UnmappedHandlers,
  type UnmappedRule,
} from "./handlers/shared.ts";
import { settingsHandlers } from "./handlers/settings.ts";
import { threadsHandlers } from "./handlers/threads.ts";
import { workspaceHandlers } from "./handlers/workspace.ts";
import { checkedParams, type RpcParams } from "./rpc-params.ts";
import { checkMetadata, metadataRequest } from "./citationMetadata.ts";
import { Project } from "../../../packages/storage/src/index.ts";
import { loadRunKey, ScriptSupervisor } from "../../../packages/execution/src/index.ts";
import {
  HarnessManager,
  ModelHealthStore,
  OsKeychainStore,
  probeHarnessProfile,
  ProfileStore,
  type KeychainBackend,
  type ProbeEnv,
  type WireRecord,
} from "../../../packages/harness/src/index.ts";
import { ScienceWorkerClient } from "../../../packages/science/src/index.ts";
import { isLink, refuseLinks } from "../../../packages/storage/src/links.ts";
import { LogJobs } from "../../../src/jobs.ts";
import { HarnessDiagnosticsStore, HostConfigStore } from "./config.ts";
import { normalizeRootKey, ProjectRegistryStore } from "./project-registry.ts";
import { TerminalManager } from "./terminal.ts";
import { StreamHub } from "./stream-hub.ts";
import { ThreadStore } from "./threads.ts";
import { createLoopbackWsServer, MAX_FRAME_BYTES, PRE_AUTH_MAX_FRAME_BYTES, type WsPeer } from "./ws.ts";
import { sessionTokenMatches } from "./session-token.ts";

const MAX_IPC_LINE_BYTES = 16 * 1024 * 1024;

export type HostServerOptions = {
  projectFactory?: (root: string) => Project;
  staticWebDir?: string;
  daemonEntry?: string;
  keychain?: KeychainBackend;
  /** WebSocket clients that have not completed `host.hello` within this time are disconnected (#49). */
  preAuthTimeoutMs?: number;
  /**
   * Lets `review.dispatch` put a directive for a mock agent into the prompt of the reviewer. For tests, which set it here:
   * no setting, environment variable or request does.
   */
  allowTestDirective?: boolean;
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

/**
 * How long `close()` waits for the active work of all projects together. The first 2.5 s are the time a client's cancel
 * gives a run to end by itself; the rest is for the end of a killed run.
 */
const HOST_STOP_LIMIT_MS = 5000;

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
  /** Tells the script runs of this host from those that a project only claims to have. */
  private readonly runKey: Buffer;
  private readonly science = new ScienceWorkerClient();
  private readonly modelCache: ModelCache = new Map();
  private readonly projects = new Map<string, ProjectRuntime>();
  private readonly rootToId = new Map<string, string>();
  private readonly inboxSubs = new Map<string, (inbox: InboxState) => void>();
  private inboxRevision = 0;
  /** The items of `inboxRevision`, as they are sent. */
  private inboxContent = "";
  private readonly configSubs = new Map<string, (cfg: HostConfig) => void>();
  private readonly clients = new Set<ClientConn>();
  private ipcServer: net.Server | null = null;
  private wsServer: http.Server | null = null;
  private closed = false;
  private closing?: Promise<void>;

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
    this.runKey = loadRunKey(path.join(this.hostDir, "run.key"));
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

    // Last: a family gets the stores themselves, so all of them must be there.
    const settings = settingsHandlers({
      config: this.config,
      keychain: this.keychain,
      probeEnv: this.probeEnv,
      profiles: this.profiles,
      modelCache: this.modelCache,
      modelHealth: this.modelHealth,
      diagnostics: this.diagnostics,
      projects: this.projects,
      configSubs: this.configSubs,
      broadcastConfig: cfg => this.broadcastConfig(cfg),
      broadcastInbox: () => this.broadcastInbox(),
    });
    const samples = samplesHandlers({
      ...this.handlerHost,
      hostDir: this.hostDir,
      openProject: root => this.openProject(root),
    });
    const review = reviewHandlers({
      ...this.handlerHost,
      config: this.config,
      profiles: this.profiles,
      probeEnv: this.probeEnv,
      getKeychainRefsSafe: () => this.getKeychainRefsSafe(),
      allowTestDirective: options.allowTestDirective === true,
    });
    const harness = harnessHandlers({ ...this.handlerHost, broadcastInbox: () => this.broadcastInbox() });
    const profiles = profilesHandlers({
      ...this.handlerHost,
      profiles: this.profiles,
      probeEnv: this.probeEnv,
      getKeychainRefsSafe: () => this.getKeychainRefsSafe(),
      keychain: this.keychain,
      config: this.config,
      broadcastConfig: cfg => this.broadcastConfig(cfg),
      diagnostics: this.diagnostics,
      modelHealth: this.modelHealth,
      modelCache: this.modelCache,
      isStopping: () => this.closed,
    });
    const data = dataHandlers(this.handlerHost);
    this.rpcHandlers = {
      ...harness.mapped,
      ...review.mapped,
      ...this.projectMethods.mapped,
      ...this.exec.mapped,
    };
    this.unmappedHandlers = mergeUnmapped(
      this.exec.unmapped,
      this.workspace.unmapped,
      graphHandlers(this.handlerHost).unmapped,
      scienceHandlers(this.handlerHost).unmapped,
      this.projectMethods.unmapped,
      samples.unmapped,
      settings.unmapped,
      threadsHandlers(this.handlerHost).unmapped,
      harness.unmapped,
      profiles.unmapped,
      comparisonHandlers({ ...this.handlerHost, projects: this.projects }).unmapped,
      data.unmapped,
    );
    this.unmappedRules = data.rules;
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
        const { code, message, details } = failureOf(error);
        skipped.push({ root: entry.root, projectId: entry.projectId, code, message, ...(details ? { details } : {}) });
        if (code === "PROJECT_NOT_FOUND" || code === "PROJECT_MISMATCH") {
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
        const adeptDir = path.join(root, ".adept");
        const identity = path.join(adeptDir, "project.json");
        const linked = async (place: string) => (await fs.promises.lstat(place)).isSymbolicLink();
        // Nothing is read through a link. The project stays on offer, because opening it tells the user about the link.
        available =
          (await linked(adeptDir)) ||
          (await linked(identity)) ||
          JSON.parse(await fs.promises.readFile(identity, "utf8"))?.projectId === projectId;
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

  /**
   * The inbox for a client. Not every change of it comes with a broadcast, so the revision does not count changes: each
   * read compares the items with those of the last one. Both happen in one step, so a later state never has a lower one.
   */
  private readInbox(): InboxState {
    const items = this.listInbox();
    const content = JSON.stringify(items);
    if (content !== this.inboxContent) {
      this.inboxContent = content;
      this.inboxRevision++;
    }
    return { revision: this.inboxRevision, items };
  }

  private broadcastInbox() {
    if (this.inboxSubs.size === 0) return;
    const inbox = this.readInbox();
    for (const fn of this.inboxSubs.values()) {
      try {
        fn(inbox);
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
      const adeptDir = path.join(resolved, ".adept");
      const identity = path.join(adeptDir, "project.json");
      // Project looks for links as well, but only after this has read the identity.
      if (isLink(adeptDir) || isLink(identity)) refuseLinks(adeptDir);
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
    let rt: ProjectRuntime;
    try {
      rt = this.startRuntime(project, resolved);
    } catch (error) {
      // Else the project would stay locked until the host restarts.
      project.close();
      throw error;
    }
    this.projects.set(project.projectId, rt);
    this.rootToId.set(key, project.projectId);
    if (remember) this.registry.recordOpen(resolved, project.projectId, this.sampleKindOf(resolved));
    this.broadcastInbox();
    return rt;
  }

  /**
   * Everything that works on an open project. It reads files that can be damaged or come from somebody else, so each step
   * can throw. Then the caller closes the project, and nothing else is left: no step starts a process or a timer.
   */
  private startRuntime(project: Project, resolved: string): ProjectRuntime {
    setHostKey(project, this.runKey);
    recoverDataStaging(project);
    const supervisor = new ScriptSupervisor(project, resolved, this.runKey);
    supervisor.reconcile();
    const scienceMcpPath = resolveAppAsset("dist/science-mcp.mjs");
    const harness = new HarnessManager(project, this.profiles, this.probeEnv, {
      scienceMcpPath,
      modelHealth: this.modelHealth,
      keychain: this.keychain,
      getPolicy: () => this.config.get(),
      onModelsDiscovered: (profile, discovered) => {
        // The profile may have been removed, or replaced, while its session started.
        if (discovered.models.length > 1 && this.profiles.get(profile.id) === profile) {
          this.modelCache.set(profile.id, { fetchedAt: Date.now(), result: discovered });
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
        ev.type === "ApprovalResolved" ||
        ev.type === "PlanProposed" ||
        ev.type === "PlanDecided"
      ) {
        this.broadcastInbox();
      } else if (ev.type === "ApprovalRequested") {
        // The harness answers some requests by itself, right after this event. They never wait for the user, so a client
        // must not get a list with them: it would show a card with buttons for a moment.
        queueMicrotask(() => {
          try {
            this.broadcastInbox();
          } catch {
            // A project was closed or needs recovery; the next inbox update has the list.
          }
        });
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

    return {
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

  /** What the handler modules may use of this host; each names the parts it needs. */
  private readonly handlerHost = {
    requireProject: (id: unknown) => this.requireProject(id),
    science: this.science,
  };
  private readonly projectMethods = projectsHandlers({
    ...this.handlerHost,
    openProject: (root, options) => this.openProject(root, options),
    closeProject: id => this.closeProject(id),
    listProjectsSummary: () => this.listProjectsSummary(),
    listRecentProjects: () => this.listRecentProjects(),
    setRecentAvailability: (root, id, available) => this.setRecentAvailability(root, id, available),
    restoreReport: () => this.restoreReport,
    registryError: () => this.registry.error,
    readInbox: () => this.readInbox(),
    inboxSubs: this.inboxSubs,
    resolveAppAsset,
  });
  private readonly exec = execHandlers(this.handlerHost);
  private readonly workspace = workspaceHandlers(this.handlerHost);

  /** The methods of the RPC method map (R2, #62). Their params are checked before the handler runs. */
  private readonly rpcHandlers: RpcHandlers;
  /** The methods of `handlers/` that are not in the map yet. */
  private readonly unmappedHandlers: UnmappedHandlers;
  /** What takes a method that has no name in `unmappedHandlers`, in this order. */
  private readonly unmappedRules: readonly UnmappedRule[];

  private callMapped<M extends RpcMethod>(method: M, call: RpcCall) {
    const { params, meta } = call.req;
    // PROJECT_NOT_OPEN comes before INVALID_REQUEST: the web client keeps a review for a closed project in its outbox and
    // sends it again later, but drops one that the host calls invalid.
    if ("projectId" in rpcMethods[method].params.shape) this.requireProject(meta?.projectId ?? params?.projectId);
    const handler: RpcHandlers[M] = this.rpcHandlers[method];
    return handler(parseRpcParams(method, params, meta), call);
  }

  private async dispatch(conn: ClientConn, req: RpcReqFrame): Promise<unknown> {
    if (this.closed) throw new ServiceError("TRANSPORT_ERROR", "The host is stopping");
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
    const handler = findUnmapped(this.unmappedHandlers, this.unmappedRules, req.method, p);
    if (handler) return handler({ conn, method: req.method, p, projectId, requestId });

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
    if (req.method === "library.search" && p.limit !== undefined) {
      const input = checkedParams(pageInput, p);
      const project = this.requireProject(projectId).project;
      if (input.search.trim()) await prepareLibrarySearch(project);
      return paperRpc(project, req.method, input);
    }
    if (req.method === "citation.verify") {
      const { citationId, expectedRevision, provider } = checkedParams(metadataRequest, p);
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
      default:
        throw new ServiceError("INVALID_REQUEST", "Unsupported host method: " + req.method);
    }
  }

  /** Stops the host. Every call returns the same promise, which ends when the lock is released. */
  close(): Promise<void> {
    return (this.closing ??= this.stop());
  }

  private async stop() {
    this.closed = true;
    // No new connection from here on; the servers have closed when the last connection has ended.
    const serversClosed = [this.ipcServer, this.wsServer].map(
      server => new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve())),
    );
    for (const c of [...this.clients]) c.close();
    this.clients.clear();
    // The last output and the outcome of a run go into the journal, so the runs end while the projects are open.
    const deadline = performance.now() + HOST_STOP_LIMIT_MS;
    await Promise.all(
      [...this.projects.values()].flatMap(rt => [
        rt.supervisor.cancelAllForHostStop(deadline),
        rt.jobs.cancelForHostStop(deadline),
      ]),
    );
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
    await Promise.all(serversClosed);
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
