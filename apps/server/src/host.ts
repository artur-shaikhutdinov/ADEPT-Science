import { Zotero } from "./zotero.ts";
import { kernelBusy, stopKernel } from "./kernel.ts";
import { leanBusy, stopLean } from "./lean.ts";
import { worktreeBusy } from "./worktrees.ts";
import { skillBusy } from "./skills.ts";
import { environmentManager } from "./environment-manager.ts";
import { cancelDataForHostStop, recoverDataStaging, hasActiveData } from "./data.ts";
import {
  assertProjectWritable,
  getProjectReadOnlyState,
  refreshProjectReadOnlyState,
  setHostKey,
} from "./dataLinks.ts";
import { TransferCoordinator } from "./project-transfer.ts";
import { affectsPaperInbox, paperInbox } from "./paperInbox.ts";
import * as fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import {
  appFile,
  builtFile,
  digest,
  failureOf,
  isRpcMethod,
  keepHelpersIn,
  logFailure,
  parseRpcParams,
  PROTOCOL_VERSION,
  resolveHostDir,
  rpcMethods,
  ServiceError,
  TRANSFER_PROGRESS_TOPIC,
  type ChatsSaving,
  type EventRecord,
  type HostConfig,
  type HostRecentProject,
  type HostRestoreReport,
  type HostRestoreSkip,
  type InboxItem,
  type InboxState,
  type NormalizedTurnEvent,
  type RpcFrame,
  type RpcMethod,
  type RpcReqFrame,
  type RpcResFrame,
  type SampleProjectKind,
  type TerminalDataEvent,
  type WireRecord,
  WS_HOST_FAILED,
} from "../../../packages/contracts/src/index.ts";
import { comparisonHandlers } from "./handlers/comparison.ts";
import { dataHandlers } from "./handlers/data.ts";
import { execHandlers } from "./handlers/exec.ts";
import { graphHandlers } from "./handlers/graph.ts";
import { harnessHandlers } from "./handlers/harness.ts";
import { libraryHandlers } from "./handlers/library.ts";
import { cancelTexForHostStop, manuscriptHandlers } from "./handlers/manuscript.ts";
import { profilesHandlers, type ModelCache } from "./handlers/profiles.ts";
import { projectsHandlers } from "./handlers/projects.ts";
import { reviewHandlers } from "./handlers/review.ts";
import { samplesHandlers } from "./handlers/samples.ts";
import { scienceHandlers } from "./handlers/science.ts";
import type { ProjectRuntime, RpcCall, RpcHandlers } from "./handlers/shared.ts";
import { settingsHandlers } from "./handlers/settings.ts";
import { threadsHandlers } from "./handlers/threads.ts";
import { workspaceHandlers } from "./handlers/workspace.ts";
import { zoteroHandlers } from "./handlers/zotero.ts";
import type { RpcParams } from "./rpc-params.ts";
import { Project } from "../../../packages/storage/src/index.ts";
import {
  isInside,
  loadRunKey,
  ScriptSupervisor,
  type GitRunnerOptions,
  type GitSandboxProbeResult,
} from "../../../packages/execution/src/index.ts";
import {
  HarnessManager,
  ModelHealthStore,
  OsKeychainStore,
  probeHarnessProfile,
  ProfileStore,
  type KeychainBackend,
  type ProbeEnv,
} from "../../../packages/harness/src/index.ts";
import { ScienceWorkerClient } from "../../../packages/science/src/index.ts";
import { isLink, refuseLinks } from "../../../packages/storage/src/links.ts";
import { LogJobs } from "../../../src/jobs.ts";
import { HarnessDiagnosticsStore, HostConfigStore } from "./config.ts";
import { normalizeRootKey, ProjectRegistryStore } from "./project-registry.ts";
import { ProjectTrustStore } from "./project-trust.ts";
import { TerminalManager } from "./terminal.ts";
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
  /** Optional OS git sandbox probe override (tests, #53). */
  gitSandboxProbe?: () => GitSandboxProbeResult;
  /** The port of the WebSocket. If it is taken, or not given, the host takes any that is free. */
  wsPort?: number;
};

/**
 * True only when `dir` does not exist yet or is an empty real directory (no files, no `.git`, no `.adept`).
 * Pre-existing non-empty directories (foreign repos, unzipped archives, imported projects) return false so they
 * start untrusted (#53).
 */
function isFreshEmptyDir(dir: string): boolean {
  try {
    if (!fs.existsSync(dir)) return true;
    const stat = fs.lstatSync(dir);
    if (!stat.isDirectory()) return false;
    return fs.readdirSync(dir).length === 0;
  } catch {
    return false;
  }
}

const DEFAULT_PRE_AUTH_TIMEOUT_MS = 5000;
/** WebSocket close code for every pre-auth rejection (RFC 6455 §7.4.1: policy violation). */
const WS_POLICY_VIOLATION = 1008;

export { resolveHostDir };

export function hostIpcAddress(hostDir: string): string {
  const real = fs.existsSync(hostDir) ? fs.realpathSync(hostDir) : path.resolve(hostDir);
  const key = digest((process.platform === "win32" ? real.toLowerCase() : real) + "|" + os.userInfo().username).slice(
    0,
    32,
  );
  if (process.platform === "win32") return `\\\\.\\pipe\\adept-host-${key}`;
  const name = `adept-host-${key}.sock`;
  const runtimeDir = privateRuntimeDir();
  const socket = runtimeDir && path.join(runtimeDir, name);
  return socket && Buffer.byteLength(socket) <= SOCKET_PATH_LIMIT ? socket : path.join(os.tmpdir(), name);
}

/**
 * The folder that Linux makes for each user who logs in, or undefined. No other user can reach a socket there, or put one
 * in its place, unlike in the temporary folder. Not every process of the user knows it: a client takes the address from
 * the file `endpoint` of the running host and not from here.
 */
function privateRuntimeDir(): string | undefined {
  const dir = process.env.XDG_RUNTIME_DIR;
  if (process.platform !== "linux" || !dir || !path.isAbsolute(dir)) return undefined;
  try {
    const stat = fs.lstatSync(dir);
    const own = stat.isDirectory() && stat.uid === process.getuid!() && (stat.mode & 0o777) === 0o700;
    return own ? path.resolve(dir) : undefined;
  } catch {
    return undefined;
  }
}

/** How many bytes the path of a socket may have, without the zero at its end. Windows has named pipes instead. */
const SOCKET_PATH_LIMIT = process.platform === "linux" ? 107 : 103;

/** How often the host looks whether its socket is still there. */
const SOCKET_CHECK_MS = 5000;

/** The system says only EINVAL for such a path. */
function checkSocketPath(socket: string) {
  const size = Buffer.byteLength(socket);
  if (process.platform === "win32" || size <= SOCKET_PATH_LIMIT) return;
  throw new Error(
    `The path of the temporary folder is too long for the socket of the ADEPT host: ${socket} has ${size} bytes, ` +
      `and this system allows ${SOCKET_PATH_LIMIT}. Set TMPDIR to a folder with a shorter path.`,
  );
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
  "project.exportDirectory",
  "science.oscillator.run",
  "science.lean.check",
  "comparison.snapshot.create",
  "library.attachment.import",
  "zotero.pdf.import",
  "zotero.sync.apply",
  "worktree.create",
  "worktree.apply",
  "worktree.restore",
  "worktree.remove",
  "worktree.git.confirm",
  "skill.pin",
  "skill.copy",
  "skill.runUnits",
]);

/**
 * How long `close()` waits for the active work of all projects together. The first 2.5 s are the time a client's cancel
 * gives a run to end by itself; the rest is for the end of a killed run.
 */
const HOST_STOP_LIMIT_MS = 5000;

/**
 * Project-scoped RPC methods permitted while a project is in read-only `EXTERNAL_DATA_MISSING` mode
 * (inspection, viewing, export, verification, close, trust management, and verified local dataset rebind).
 * Any project-scoped method outside this allowlist fails closed with `EXTERNAL_DATA_MISSING`.
 */
const READ_ONLY_PROJECT_METHODS = new Set<RpcMethod>([
  "host.projects.close",
  "host.projects.trust.set",
  "project.inspect",
  "project.export",
  "project.exportDirectory",
  "journal.subscribe",
  "journal.receipt",
  "journal.verify",
  "dataset.list",
  "dataset.history",
  "dataset.get",
  "table.describe",
  "dataset.verify",
  "dataset.relink",
  // Checked inside data.ts after `local_only` validation so WS path errors keep `INVALID_REQUEST`.
  "dataset.import.begin",
  "dataset.import.preview",
  "dataset.import.cancel",
  "table.query",
  "table.statistics",
  "plot.query",
  "plot.nearest",
  "calibration.preview",
  "data.export",
  "data.operation.get",
  "data.operation.cancel",
  "graph.artifacts.list",
  "graph.artifact.describe",
  "graph.artifact.lineage",
  "graph.artifact.get",
  "project.evidence",
  "graph.evidence.get",
  "graph.impact",
  "graph.snapshot",
  "graph.query",
  "graph.node.get",
  "graph.lineage.get",
  "graph.compare",
  "graph.compare.v2",
  "graph.epistemic.list",
  "graph.epistemic.get",
  "graph.epistemic.history",
  "comparison.prepare",
  "comparison.resolve",
  "comparison.cancel",
  "comparison.page",
  "comparison.export",
  "comparison.release",
  "comparison.snapshot.list",
  "comparison.snapshot.get",
  "comparison.snapshot.verify",
  "comparison.snapshot.sources",
  "library.search",
  "citation.list",
  "citation.get",
  "citation.history",
  "citation.exportBibTeX",
  "citation.import.preview",
  "library.attachment.list",
  "library.attachment.materials",
  "library.attachment.open",
  "library.attachment.verify",
  "publication.list",
  "publication.get",
  "manuscript.document.list",
  "manuscript.document.get",
  "manuscript.validate",
  "manuscript.impact",
  "manuscript.binding.list",
  "manuscript.revision.list",
  "manuscript.revision.get",
  "manuscript.revision.diff",
  "manuscript.draft.get",
  "manuscript.export.source",
  "manuscript.list",
  "manuscript.get",
  "manuscript.history",
  "manuscript.export.preview",
  "tex.cancel",
  "notebook.session",
  "environment.list",
  "notebook.runs",
  "notebook.result",
  "notebook.history",
  "notebook.read",
  "notebook.cancel",
  "notebook.discard",
  "science.lean.latest",
  "thread.list",
  "thread.history",
  "workspace.files.list",
  "workspace.files.read",
  "workspace.git.status",
  "workspace.diff.turn",
  "worktree.list",
  "worktree.preview",
  "worktree.diff",
  "worktree.checkpoints",
  "worktree.git.preview",
  "skill.list",
  "skill.pins",
  "skill.policies",
  "harness.approval.list",
  "harness.plan.list",
  "harness.events.subscribe",
  "harness.session.list",
  "harness.session.close",
  "harness.wire.read",
  "harness.wire.subscribe",
  "terminal.list",
  "terminal.close",
  "review.packet.preview",
  "exec.run.status",
  "exec.run.logs",
  "exec.run.cancel",
  "exec.sandbox.probe",
  "jobs.status",
  "jobs.lines",
  "jobs.cancel",
  "zotero.search",
  "zotero.collections",
  "zotero.changes",
  "zotero.material.list",
  "zotero.pdf.list",
  "zotero.sync.preview",
  "zotero.sync.cancel",
  "zotero.sync.receipt",
]);

/** Whether the project has work that closing it would break off. The user has to wait for it or cancel it first. */
const isBusy = (rt: ProjectRuntime) =>
  kernelBusy(rt.project) ||
  leanBusy(rt.project) ||
  worktreeBusy(rt.project) ||
  skillBusy(rt.project) ||
  hasActiveData(rt.project) ||
  rt.demoBusy ||
  rt.lateWrites > 0 ||
  rt.texRun !== null ||
  rt.supervisor.hasActive() ||
  rt.harness.hasActiveTurns() ||
  ["running", "cancelling"].includes(rt.jobs.status()?.state || "");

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
  readonly daemonEntry: string;
  ipcEndpoint = "";
  wsUrl = "";
  httpUrl = "";
  wsPort = 0;

  private readonly lock: DatabaseSync;
  private readonly profiles: ProfileStore;
  private readonly modelHealth: ModelHealthStore;
  private readonly config: HostConfigStore;
  private readonly diagnostics: HarnessDiagnosticsStore;
  private readonly registry: ProjectRegistryStore;
  private readonly trust: ProjectTrustStore;
  private readonly envManager = environmentManager();
  private readonly transfers: TransferCoordinator;
  private restoreReport: HostRestoreReport = { at: null, skipped: [] };
  /** `available` of closed recents, keyed by root key and projectId; filled off the event loop (FUN-03). */
  private readonly recentAvailability = new Map<string, { available: boolean; checkedAt: number }>();
  private readonly recentProbes = new Set<string>();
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
  private socketCheck?: NodeJS.Timeout;
  /** The private folder of the user, if the socket lies there. */
  private runtimeDir?: string;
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

    keepHelpersIn(this.hostDir);
    this.hostId = randomUUID();
    this.token = randomBytes(32).toString("hex");
    this.daemonEntry = path.resolve(options.daemonEntry ?? fileURLToPath(import.meta.url));
    this.runKey = loadRunKey(path.join(this.hostDir, "run.key"));
    this.profiles = new ProfileStore(this.hostDir);
    this.modelHealth = new ModelHealthStore(path.join(this.hostDir, "model-health.json"));
    this.config = new HostConfigStore(this.hostDir);
    this.diagnostics = new HarnessDiagnosticsStore(this.hostDir);
    this.registry = new ProjectRegistryStore(this.hostDir);
    this.trust = new ProjectTrustStore(this.hostDir);
    this.zotero = new Zotero(
      new OsKeychainStore(path.join(this.hostDir, "bibliography")),
      fetch,
      path.join(this.hostDir, "zotero-receipts.sqlite"),
    );
    this.keychain = options.keychain ?? new OsKeychainStore(this.hostDir);
    this.transfers = new TransferCoordinator({
      hostDir: this.hostDir,
      requireProject: id => this.requireProject(id),
      findProjectById: id => this.projects.get(id),
      openProject: (root, opts, remember) => this.openProject(root, opts, remember),
      closeProject: id => this.closeProject(id),
      broadcastProgress: progress => {
        for (const c of this.clients) {
          if (!c.authenticated) continue;
          try {
            c.send({
              kind: "evt",
              streamId: progress.operationId,
              topic: TRANSFER_PROGRESS_TOPIC,
              provisional: true,
              payload: progress,
            });
          } catch {
            // A disconnected client must not interrupt progress delivery to other clients.
          }
        }
      },
      isHostClosing: () => this.closed,
    });
    this.projectMethods = projectsHandlers({
      getHostDir: () => this.hostDir,
      ...this.handlerHost,
      openProject: (root, opts) => this.openProject(root, opts),
      closeProject: id => this.closeProject(id),
      setProjectTrust: (id, trusted) => this.setProjectTrust(id, trusted),
      listProjectsSummary: () => this.listProjectsSummary(),
      listRecentProjects: () => this.listRecentProjects(),
      setRecentAvailability: (root, id, available) => this.setRecentAvailability(root, id, available),
      restoreReport: () => this.restoreReport,
      registryError: () => this.registry.error,
      readInbox: () => this.readInbox(),
      inboxSubs: this.inboxSubs,
      resolveAppAsset: appFile,
      manageEnvironment: this.envManager,
      transfers: this.transfers,
    });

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
    const harness = harnessHandlers({
      ...this.handlerHost,
      hostDir: this.hostDir,
      broadcastInbox: () => this.broadcastInbox(),
    });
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
    this.rpcHandlers = {
      ...this.hostMethods,
      ...harness.mapped,
      ...threadsHandlers(this.handlerHost).mapped,
      ...review.mapped,
      ...this.projectMethods.mapped,
      ...samples.mapped,
      ...this.exec.mapped,
      ...workspaceHandlers({ ...this.handlerHost, hostDir: this.hostDir, gitSandboxProbe: options.gitSandboxProbe })
        .mapped,
      ...settings.mapped,
      ...profiles.mapped,
      ...graphHandlers(this.handlerHost).mapped,
      ...scienceHandlers({ ...this.handlerHost, hostDir: this.hostDir }).mapped,
      ...dataHandlers(this.handlerHost).mapped,
      ...comparisonHandlers({ ...this.handlerHost, projects: this.projects }).mapped,
      ...libraryHandlers(this.handlerHost).mapped,
      ...zoteroHandlers({ ...this.handlerHost, zotero: this.zotero }).mapped,
      ...manuscriptHandlers({ ...this.handlerHost, paperProject: this.paperProject }).mapped,
    };
  }

  /** Opens the ports. If it fails, one of them can be open and the lock is still held: call `close()`. */
  async listen(): Promise<{ ipcEndpoint: string; wsUrl: string; httpUrl: string; wsPort: number; hostId: string }> {
    this.transfers.recoverOnStartup();
    const ws = await createLoopbackWsServer(peer => this.attachWsClient(peer), {
      staticWebDir: this.options.staticWebDir,
      port: this.options.wsPort,
    });
    this.wsServer = ws.server;
    this.wsUrl = ws.url;
    this.httpUrl = ws.httpUrl;
    this.wsPort = ws.port;
    this.attachTransferHttpRoutes(ws.server, ws.port);

    await this.openSocket();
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
    // Last: a client with the new key also finds the new address and the new ID.
    fs.writeFileSync(path.join(this.hostDir, "session.key"), this.token, { mode: 0o600 });
    if (process.platform !== "win32") {
      this.socketCheck = setInterval(() => void this.restoreSocket(), SOCKET_CHECK_MS).unref();
    }

    return {
      ipcEndpoint: this.ipcEndpoint,
      wsUrl: this.wsUrl,
      httpUrl: this.httpUrl,
      wsPort: this.wsPort,
      hostId: this.hostId,
    };
  }

  /** Opens the socket, or the pipe, and tells the clients where it is. */
  private async openSocket() {
    this.ipcEndpoint = hostIpcAddress(this.hostDir);
    checkSocketPath(this.ipcEndpoint);
    const runtimeDir = privateRuntimeDir();
    this.runtimeDir = runtimeDir === path.dirname(this.ipcEndpoint) ? runtimeDir : undefined;
    if (process.platform !== "win32" && fs.existsSync(this.ipcEndpoint)) fs.unlinkSync(this.ipcEndpoint);
    await new Promise<void>((resolve, reject) => {
      const srv = net.createServer(sock => this.attachIpcClient(sock));
      this.ipcServer = srv;
      srv.on("error", reject);
      srv.listen(this.ipcEndpoint, resolve);
    });
    if (process.platform !== "win32") fs.chmodSync(this.ipcEndpoint, 0o600);
    fs.writeFileSync(path.join(this.hostDir, "endpoint"), this.ipcEndpoint, { mode: 0o600 });
  }

  /**
   * The folder of the socket can go while the host runs: `$XDG_RUNTIME_DIR` ends with the last login of the user, and the
   * temporary folder is cleaned. No client could reach the host then, and its lock would let no other host start. In a
   * temporary folder the socket is made again. Without its private folder the host ends when it has nothing left to do:
   * other users can reach the temporary folder, so it does not take the place of the private one.
   */
  private async restoreSocket() {
    if (this.closed || fs.existsSync(this.ipcEndpoint)) return;
    if (this.runtimeDir && privateRuntimeDir() !== this.runtimeDir) {
      // With a new login the folder is there again, and then the socket is, too.
      if (!fs.existsSync(this.runtimeDir) && !this.hasActiveWork()) void this.close();
      return;
    }
    // Clients that are connected stay so.
    this.ipcServer?.close();
    try {
      await this.openSocket();
    } catch (error) {
      console.error("The socket of the host is gone and could not be opened again: " + (error as Error).message);
    }
  }

  /** What must not stand in the log: the key of the host, and those that its agents have got. */
  secrets(): string[] {
    return [this.token, ...[...this.projects.values()].flatMap(rt => rt.harness.secrets())];
  }

  /** Mounts bounded streaming HTTP `/transfer/*` upload/download routes ahead of static serving. */
  private attachTransferHttpRoutes(server: http.Server, port: number) {
    const defaultListeners = server.listeners("request") as Array<
      (req: http.IncomingMessage, res: http.ServerResponse) => void
    >;
    server.removeAllListeners("request");
    server.on("request", (req, res) => {
      if (this.transfers.handleHttpRequest(req, res, port, this.token)) return;
      for (const listener of defaultListeners) listener(req, res);
    });
  }

  /** Whether closing the host would break something off. */
  private hasActiveWork() {
    return (
      this.transfers.hasActiveTransfer() ||
      [...this.projects.values()].some(
        rt =>
          isBusy(rt) ||
          this.transfers.hasActiveTransfer(rt.projectId) ||
          rt.terminals.list().some(({ state }) => state === "running"),
      )
    );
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
    for (const rt of this.projects.values()) rt.harness.releaseClientLeases(conn.clientId);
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
    this.transfers.recoverOnStartup();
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
    return [...this.projects.values()].map(rt => {
      const sampleKind = this.sampleKindOf(rt.root);
      const ro = getProjectReadOnlyState(rt.project);
      return {
        projectId: rt.projectId,
        root: rt.root,
        ...(sampleKind ? { sampleKind } : {}),
        linkedManuscriptLab: rt.root === path.join(this.hostDir, "samples", "linked-manuscript-lab"),
        sequence: rt.project.events.length,
        activeRuns: rt.supervisor.hasActive(),
        activeTurns: rt.harness.hasActiveTurns(),
        pendingInboxCount: this.inboxFor(rt).length,
        trusted: rt.trusted,
        ...(ro.readOnly ? { readOnly: true, readOnlyReason: ro.readOnlyReason } : {}),
      };
    });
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
      // An unreadable keychain lists no stored keys: the agent then shows them as missing.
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
    // Capture trust provenance BEFORE mkdirSync / Project creation so foreign non-empty directories start untrusted (#53).
    const sampleKind = this.sampleKindOf(resolved);
    const wasFreshEmpty = !options.mustExist && options.expectedProjectId === undefined && isFreshEmptyDir(resolved);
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
    if (!this.trust.isTrusted(resolved, project.projectId)) {
      if (sampleKind !== undefined) {
        this.trust.trust(resolved, project.projectId, "sample");
      } else if (wasFreshEmpty) {
        this.trust.trust(resolved, project.projectId, "created");
      }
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
    if (remember) this.registry.recordOpen(resolved, project.projectId, sampleKind);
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
    refreshProjectReadOnlyState(project);
    const gitOptionsFor = (wsRoot: string): GitRunnerOptions => {
      let trustedWorkspace = false;
      if (this.trust.isTrusted(resolved, project.projectId)) {
        try {
          trustedWorkspace = isInside(fs.realpathSync(resolved), fs.realpathSync(path.resolve(wsRoot)));
        } catch {
          // If realpath fails, fail closed to sandboxed git.
        }
      }
      return {
        sandbox: trustedWorkspace ? "off" : "required",
        ...(this.options.gitSandboxProbe ? { sandboxProbe: this.options.gitSandboxProbe } : {}),
      };
    };
    const supervisor = new ScriptSupervisor(project, resolved, this.runKey, gitOptionsFor);
    supervisor.reconcile();
    const harnessEventSubs: ProjectRuntime["harnessEventSubs"] = new Map();
    const tellEventSubs = (ev: NormalizedTurnEvent | ChatsSaving) => {
      for (const fn of harnessEventSubs.values()) {
        try {
          fn(ev);
        } catch {
          // A subscriber that throws must not stop the others, the harness session or the chats.
        }
      }
    };
    const threads = new ThreadStore(project.projectId, project.dir, tellEventSubs);
    const scienceMcpPath = builtFile("science-mcp.mjs");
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
      onQueuedTurnStarted: turn => threads.saveMessage(turn),
      onTurnEnded: turn => threads.saveAnswer(turn),
    });
    harness.reconcileExecutingPlans();
    const terminals = new TerminalManager(project.projectId, resolved);
    const jobs = new LogJobs(project.dir);

    const journalSubs = new Map<string, (e: EventRecord) => void>();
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
        ev.type === "PlanDecided" ||
        ev.type === "GraphScopeChanged" ||
        ev.type === "GraphEdgeAdded"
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
    const unsubHarnessEvent = harness.onEvent(tellEventSubs);
    const unsubHarnessWire = harness.onWire(rec => {
      for (const fn of harnessWireSubs.values()) {
        try {
          fn(rec);
        } catch {
          // A subscriber that throws must not stop the others; the record is already in the wire log of the session.
        }
      }
    });
    const unsubTerminalData = terminals.onData(ev => {
      for (const fn of terminalSubs.values()) {
        try {
          fn(ev);
        } catch {
          // A subscriber that throws must not stop the others; the data is already in the scrollback of the terminal.
        }
      }
    });

    const trustStore = this.trust;
    return {
      projectId: project.projectId,
      root: resolved,
      get trusted() {
        return trustStore.isTrusted(resolved, project.projectId);
      },
      project,
      supervisor,
      harness,
      terminals,
      threads,
      jobs,
      demoBusy: false,
      lateWrites: 0,
      texRun: null,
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

  setProjectTrust(projectIdOrRoot: string, trusted: boolean): { projectId: string; root: string; trusted: boolean } {
    const rt = this.requireProject(projectIdOrRoot);
    if (trusted) {
      this.trust.trust(rt.root, rt.projectId, "user", { strict: true });
    } else {
      this.trust.untrust(rt.root, rt.projectId, { strict: true });
    }
    return { projectId: rt.projectId, root: rt.root, trusted: rt.trusted };
  }

  async closeProject(projectIdOrRoot: string) {
    const rt = this.requireProject(projectIdOrRoot);
    if (isBusy(rt)) {
      throw new ServiceError("ATTEMPT_ACTIVE", "Active runs or harness turns must finish or be cancelled first");
    }
    if (this.transfers.hasActiveTransfer(rt.projectId)) {
      throw new ServiceError("ATTEMPT_ACTIVE", "Active project transfers must finish or be cancelled first");
    }
    // Detach synchronously before awaiting harness.closeAll() so concurrent RPCs
    // cannot start new work on a project that is being closed.
    this.projects.delete(rt.projectId);
    this.rootToId.delete(this.normalizeRootKey(rt.root));
    rt.unsubCommit();
    rt.unsubHarnessEvent();
    rt.unsubHarnessWire();
    rt.unsubTerminalData();
    rt.journalSubs.clear();
    rt.harnessEventSubs.clear();
    rt.harnessWireSubs.clear();
    rt.terminalSubs.clear();
    rt.terminals.closeAll();
    try {
      await rt.harness.closeAll();
    } finally {
      rt.project.close();
      this.registry.recordClose(rt.root, rt.projectId);
      this.recentAvailability.delete(this.recentKey(rt.root, rt.projectId));
      this.broadcastInbox();
    }
    return { closed: rt.projectId };
  }

  /** What the handler modules may use of this host; each names the parts it needs. */
  private readonly handlerHost = {
    requireProject: (id: unknown) => this.requireProject(id),
    science: this.science,
  };
  private readonly projectMethods: ReturnType<typeof projectsHandlers>;
  private readonly exec = execHandlers(this.handlerHost);

  /** The methods of the host itself. `host.hello` is in `dispatch`, before the authentication check. */
  private readonly hostMethods = {
    "host.ping": () => ({ pid: process.pid, hostId: this.hostId, rss: process.memoryUsage.rss() }),
    "host.info": () => ({
      hostId: this.hostId,
      pid: process.pid,
      hostDir: this.hostDir,
      ipcEndpoint: this.ipcEndpoint,
      wsUrl: this.wsUrl,
      httpUrl: this.httpUrl,
      daemonEntry: this.daemonEntry,
      projects: this.listProjectsSummary(),
      inboxCount: this.listInbox().length,
    }),
    "host.shutdown": () => {
      if (
        this.envManager.busy() ||
        this.transfers.hasActiveTransfer() ||
        [...this.projects.values()].some(rt => isBusy(rt) || this.transfers.hasActiveTransfer(rt.projectId))
      )
        throw new ServiceError("ATTEMPT_ACTIVE", "Active work must finish or be cancelled before shutdown");
      setImmediate(() => void this.close());
      return { stopping: true };
    },
  } satisfies Partial<RpcHandlers>;

  /** All methods, by name. Their params are checked before the handler runs. */
  private readonly rpcHandlers: RpcHandlers;

  private callMapped<M extends RpcMethod>(method: M, call: RpcCall) {
    const { params, meta } = call.req;
    const { localOnly } = rpcMethods[method];
    if (localOnly !== undefined && call.conn.transport !== "ipc") throw new ServiceError("UNAUTHORIZED", localOnly);
    // PROJECT_NOT_OPEN comes before INVALID_REQUEST: the web client keeps a review for a closed project in its outbox and
    // sends it again later, but drops one that the host calls invalid.
    const projectTarget =
      "projectId" in rpcMethods[method].params.shape ? this.requireProject(meta?.projectId ?? params?.projectId) : null;
    const checkedParams = parseRpcParams(method, params, meta);
    if (projectTarget && !READ_ONLY_PROJECT_METHODS.has(method)) {
      assertProjectWritable(projectTarget.project);
    }
    const handler: RpcHandlers[M] = this.rpcHandlers[method];
    return handler(checkedParams, call);
  }

  private async dispatch(conn: ClientConn, req: RpcReqFrame): Promise<unknown> {
    if (this.closed) throw new ServiceError("TRANSPORT_ERROR", "The host is stopping");
    if (req.method === "host.hello") {
      const p: RpcParams = req.params ?? {};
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

    if (!isRpcMethod(req.method)) throw new ServiceError("INVALID_REQUEST", "Unsupported host method: " + req.method);
    return await this.callMapped(req.method, { conn, req });
  }

  /**
   * Stops the host. Every call returns the same promise, which ends when the lock is released. With `failed` the windows
   * hear that the host ends because of an error.
   */
  close(failed = false): Promise<void> {
    return (this.closing ??= this.stop(failed));
  }

  private async stop(failed: boolean) {
    this.closed = true;
    clearInterval(this.socketCheck);
    // No new connection from here on; the servers have closed when the last connection has ended.
    const serversClosed = [this.ipcServer, this.wsServer].map(
      server => new Promise<void>(resolve => (server ? server.close(() => resolve()) : resolve())),
    );
    this.wsServer?.closeAllConnections?.();
    for (const c of [...this.clients]) c.close(failed ? WS_HOST_FAILED : undefined);
    this.clients.clear();
    // The last output and the outcome of a run go into the journal, so the runs end while the projects are open.
    const deadline = performance.now() + HOST_STOP_LIMIT_MS;
    await Promise.all([
      this.envManager.stop(deadline),
      this.transfers.cancelAllForHostStop(deadline),
      ...[...this.projects.values()].flatMap(rt => [
        rt.supervisor.cancelAllForHostStop(deadline),
        rt.jobs.cancelForHostStop(deadline),
        cancelTexForHostStop(rt, deadline),
        cancelDataForHostStop(rt.project, deadline),
        stopKernel(rt.project, deadline),
        stopLean(rt.project, deadline),
      ]),
    ]);
    for (const rt of [...this.projects.values()]) {
      rt.unsubCommit();
      rt.unsubHarnessEvent();
      rt.unsubHarnessWire();
      rt.unsubTerminalData();
      rt.terminals.closeAll();
      // Whatever fails here, the other projects and the lock come next. The process exits then, which frees all files.
      const notClosed = (error: unknown) =>
        logFailure("PROJECT_NOT_CLOSED", `${rt.root} at the end of the host`, error);
      await rt.harness.closeAll().catch(notClosed);
      try {
        rt.project.close();
      } catch (error) {
        notClosed(error);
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
