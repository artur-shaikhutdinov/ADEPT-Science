import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import type http from "node:http";
import path from "node:path";
import {
  canonical,
  digest,
  failureOf,
  logFailure,
  PROJECT_ARCHIVE_MIMETYPE,
  ServiceError,
  type MissingExternalDataset,
  type RestoreCategoryItem,
  type RestoreReport,
  type RpcParamsOf,
  type TransferDirection,
  type TransferFormat,
  type TransferIssue,
  type TransferOperationState,
  type TransferPhase,
  type TransferPlan,
  type TransferProgress,
  type TransferStatusResult,
} from "../../../packages/contracts/src/index.ts";
import { assertFullPath, endsWithin, isInside } from "../../../packages/execution/src/index.ts";
import {
  exportArchive,
  inspectArchive,
  planExportSnapshot,
  restoreArchive,
  verifyArchive,
  type CapturedSnapshot,
} from "../../../packages/storage/src/index.ts";
import { writeAtomicJson } from "./config.ts";
import { linkDataFile, refreshProjectReadOnlyState, resolvedExternalDataFile } from "./dataLinks.ts";
import type { OpenProjectOptions } from "./host.ts";
import type { ProjectRuntime, RpcCall } from "./handlers/shared.ts";
import { sessionTokenMatches } from "./session-token.ts";
import { isAllowedHost, isAllowedOrigin, staticSecurityHeaders } from "./ws.ts";

const PLAN_TTL_MS = 15 * 60 * 1000;
const HANDLE_TTL_MS = 30 * 60 * 1000;
const MAX_PLANS = 64;
const MAX_HANDLES = 32;
const MAX_PERSISTED_RECEIPTS = 100;
const DEFAULT_MAX_UPLOAD_BYTES = 16n * 1024n * 1024n * 1024n; // 16 GiB
const STREAM_CHUNK_BYTES = 256 * 1024;

type TransferHandle = {
  handleId: string;
  kind: "upload" | "download";
  filePath: string;
  displayName: string;
  format: TransferFormat;
  ownerClientId: string | null;
  bytes?: bigint;
  sha256?: string;
  createdAt: number;
  expiresAt: number;
  consumed: boolean;
};

type PlannedTransfer = {
  plan: TransferPlan;
  direction: TransferDirection;
  ownerClientId: string;
  createdAt: number;
  expiresAt: number;
  sourceProjectId?: string;
  snapshot?: CapturedSnapshot;
  archivePath?: string;
  sourceHandleId?: string;
  destPath?: string;
  destHandleId?: string;
};

type PersistedTransferReceipt = {
  operationId: string;
  requestId: string;
  planId: string;
  planDigest: string;
  direction: TransferDirection;
  format: TransferFormat;
  projectId?: string;
  verifyOnly: boolean;
  onProjectIdConflict?: "fail" | "inspect-only" | "close-existing";
  requestedDestKey?: string;
  state: TransferOperationState;
  phase: TransferPhase;
  committed: boolean;
  destPath?: string;
  registered: boolean;
  stagingPaths: string[];
  progress: TransferProgress;
  report?: RestoreReport;
  createdAt: string;
  updatedAt: string;
};

type PersistedReceiptFile = {
  schema: 1;
  receipts: PersistedTransferReceipt[];
};

type ActiveTransferOp = {
  operationId: string;
  sourceProjectId?: string;
  controller: AbortController;
  pinnedDigests: Set<string>;
  ended: Promise<void>;
  finish: () => void;
};

export type TransferCoordinatorDeps = {
  hostDir: string;
  requireProject: (projectIdOrRoot: unknown) => ProjectRuntime;
  findProjectById: (projectId: string) => ProjectRuntime | undefined;
  openProject: (root: string, options?: OpenProjectOptions, remember?: boolean) => ProjectRuntime;
  closeProject: (projectIdOrRoot: string) => Promise<{ closed: string }>;
  broadcastProgress: (progress: TransferProgress) => void;
  isHostClosing: () => boolean;
  maxUploadBytes?: bigint;
};

function sanitizeDisplayName(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    // Keep raw if malformed percent-encoding.
  }
  const base = path
    .basename(decoded.replace(/\\/g, "/"))
    .replace(/[\x00-\x1f\x7f"<>|:*?]/g, "_")
    .trim();
  if (!base || base === "." || base === "..") return fallback;
  return base.slice(0, 180);
}

function sanitizeSlug(raw: string | undefined): string {
  const cleaned = (raw ?? "project")
    .replace(/\.[^.]+$/, "")
    .replace(/[^a-zA-Z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned || "project";
}

function extractHttpToken(req: http.IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (typeof auth === "string") {
    const match = /^Bearer\s+(\S+)$/i.exec(auth.trim());
    if (match) return match[1];
  }
  const alt = req.headers["x-adept-token"];
  if (typeof alt === "string" && alt.trim()) return alt.trim();
  return null;
}

function sendJson(res: http.ServerResponse, status: number, headers: Record<string, string>, body: unknown) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...headers,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(Buffer.byteLength(payload)),
  });
  res.end(payload);
}

function isOwnedStagingPath(stagingDir: string, candidate: string): boolean {
  const resolved = path.resolve(candidate);
  if (isInside(stagingDir, resolved) && resolved !== stagingDir) return true;
  const base = path.basename(resolved);
  return base.startsWith(".adept-restore-") || base.startsWith(".adept-export-");
}

function safeRmSync(target: string) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (error) {
    logFailure("FILE_NOT_REMOVED", `Transfer staging cleanup failed for ${path.basename(target)}`, error);
  }
}

async function safeRm(target: string) {
  try {
    await fs.promises.rm(target, { recursive: true, force: true });
  } catch (error) {
    logFailure("FILE_NOT_REMOVED", `Transfer staging cleanup failed for ${path.basename(target)}`, error);
  }
}

export class TransferCoordinator {
  readonly stagingDir: string;
  readonly restoredRoot: string;
  readonly receiptsPath: string;
  private readonly deps: TransferCoordinatorDeps;
  private readonly maxUploadBytes: bigint;
  private readonly plans = new Map<string, PlannedTransfer>();
  private readonly handles = new Map<string, TransferHandle>();
  private readonly receipts = new Map<string, PersistedTransferReceipt>();
  private readonly requestIdToOpId = new Map<string, string>();
  private readonly activeOps = new Map<string, ActiveTransferOp>();
  private readonly pinnedByProject = new Map<string, Map<string, number>>();
  private recovered = false;

  constructor(deps: TransferCoordinatorDeps) {
    this.deps = deps;
    this.stagingDir = path.join(path.resolve(deps.hostDir), "transfer-staging");
    this.restoredRoot = path.join(path.resolve(deps.hostDir), "restored");
    this.receiptsPath = path.join(path.resolve(deps.hostDir), "transfer-receipts.json");
    this.maxUploadBytes = deps.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
    fs.mkdirSync(this.stagingDir, { recursive: true, mode: 0o700 });
  }

  /**
   * Host startup crash/restart recovery (Doc 51 §5.4):
   * - Pre-commit aborted operations clean ONLY operation-owned staging files and never delete existing targets.
   * - Post-commit interrupted imports preserve the published project and recover registration without deleting it.
   * - Completed receipts remain indexed by `requestId` for idempotency across restarts.
   */
  recoverOnStartup() {
    if (this.recovered) return;
    this.recovered = true;
    this.loadReceipts();

    let dirty = false;
    const now = new Date().toISOString();
    for (const receipt of this.receipts.values()) {
      if (receipt.state !== "queued" && receipt.state !== "running") continue;
      dirty = true;
      if (receipt.committed) {
        if (
          receipt.direction === "import" &&
          receipt.destPath &&
          !receipt.registered &&
          !receipt.report?.verifiedOnly &&
          fs.existsSync(receipt.destPath)
        ) {
          try {
            const existing = receipt.projectId ? this.deps.findProjectById(receipt.projectId) : undefined;
            if (!existing) {
              const opened = this.deps.openProject(
                receipt.destPath,
                { mustExist: true, ...(receipt.projectId ? { expectedProjectId: receipt.projectId } : {}) },
                true,
              );
              refreshProjectReadOnlyState(opened.project);
              receipt.registered = true;
            }
          } catch (error) {
            logFailure("TRANSFER_RECOVERY", `Post-commit registration skipped for ${receipt.operationId}`, error);
          }
        }
        receipt.state = "completed";
        receipt.phase = "completed";
        receipt.updatedAt = now;
        receipt.progress = {
          ...receipt.progress,
          state: "completed",
          phase: "completed",
          updatedAt: now,
          completedAt: receipt.progress.completedAt ?? now,
          hasReport: Boolean(receipt.report),
        };
      } else {
        for (const p of receipt.stagingPaths) {
          if (isOwnedStagingPath(this.stagingDir, p)) safeRmSync(p);
        }
        receipt.stagingPaths = [];
        receipt.state = "cancelled";
        receipt.phase = "cancelled";
        receipt.updatedAt = now;
        receipt.progress = {
          ...receipt.progress,
          state: "cancelled",
          phase: "cancelled",
          updatedAt: now,
          completedAt: now,
          errorCode: "TRANSPORT_ERROR",
          errorMessage: "Transfer was interrupted by host restart before commit; staging files were cleaned up",
        };
      }
    }

    // Remove orphaned files inside transfer-staging (HTTP handles do not survive restarts).
    try {
      for (const entry of fs.readdirSync(this.stagingDir)) {
        safeRmSync(path.join(this.stagingDir, entry));
      }
    } catch {
      // Staging dir may not exist yet or be inaccessible; recreated on demand.
    }

    if (dirty) this.persistReceipts();
  }

  hasActiveTransfer(projectId?: string): boolean {
    if (projectId === undefined) return this.activeOps.size > 0;
    for (const op of this.activeOps.values()) {
      if (op.sourceProjectId === projectId) return true;
    }
    return false;
  }

  isDigestPinned(projectId: string, digestHex: string): boolean {
    return (this.pinnedByProject.get(projectId)?.get(digestHex) ?? 0) > 0;
  }

  async cancelAllForHostStop(deadline: number): Promise<void> {
    const waiters: Promise<void>[] = [];
    for (const op of this.activeOps.values()) {
      if (!op.controller.signal.aborted) op.controller.abort();
      waiters.push(op.ended);
    }
    if (waiters.length > 0) {
      await endsWithin(
        Promise.allSettled(waiters).then(() => undefined),
        Math.max(0, deadline - performance.now()),
      );
    }
    const removals: Promise<void>[] = [];
    for (const handle of this.handles.values()) {
      removals.push(safeRm(handle.filePath));
    }
    this.handles.clear();
    this.plans.clear();
    await Promise.allSettled(removals);
  }

  /**
   * Handles bounded streaming HTTP upload/download routes mounted on the host loopback server.
   * Returns `true` when the request path starts with `/transfer/` and was handled.
   */
  handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse, port: number, token: string): boolean {
    const rawUrl = req.url || "/";
    const pathname = rawUrl.split("?")[0];
    if (!pathname.startsWith("/transfer/")) return false;

    const baseHeaders: Record<string, string> = { ...staticSecurityHeaders(port) };
    const origin = req.headers.origin;
    if (!isAllowedHost(req.headers.host, port) || !isAllowedOrigin(origin, port)) {
      sendJson(res, 403, baseHeaders, { code: "UNAUTHORIZED", message: "Forbidden host or origin" });
      return true;
    }
    if (typeof origin === "string") {
      baseHeaders["Access-Control-Allow-Origin"] = origin;
      baseHeaders["Vary"] = "Origin";
      baseHeaders["Access-Control-Allow-Methods"] = "GET, HEAD, POST, DELETE, OPTIONS";
      baseHeaders["Access-Control-Allow-Headers"] =
        "Authorization, Content-Type, X-Adept-Token, X-Adept-Client-Id, X-Adept-Filename";
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204, baseHeaders);
      res.end();
      return true;
    }

    const presented = extractHttpToken(req);
    if (!presented || !sessionTokenMatches(presented, token)) {
      sendJson(res, 401, baseHeaders, { code: "UNAUTHORIZED", message: "Invalid or missing session token" });
      return true;
    }

    if (this.deps.isHostClosing()) {
      sendJson(res, 503, baseHeaders, { code: "TRANSPORT_ERROR", message: "Host is shutting down" });
      return true;
    }

    this.pruneExpired();

    if (pathname === "/transfer/upload" && req.method === "POST") {
      void this.handleHttpUpload(req, res, baseHeaders);
      return true;
    }

    const downloadMatch = /^\/transfer\/download\/([a-f0-9-]+)$/.exec(pathname);
    if (downloadMatch && (req.method === "GET" || req.method === "HEAD")) {
      void this.handleHttpDownload(req, res, baseHeaders, downloadMatch[1], req.method === "HEAD");
      return true;
    }

    const deleteMatch = /^\/transfer\/handle\/([a-f0-9-]+)$/.exec(pathname);
    if (deleteMatch && req.method === "DELETE") {
      void this.handleHttpDeleteHandle(req, res, baseHeaders, deleteMatch[1]);
      return true;
    }

    sendJson(res, 404, baseHeaders, { code: "INVALID_REQUEST", message: "Unknown transfer endpoint" });
    return true;
  }

  private async handleHttpUpload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    headers: Record<string, string>,
  ): Promise<void> {
    if (this.handles.size >= MAX_HANDLES) {
      sendJson(res, 429, headers, { code: "RESOURCE_LIMIT_EXCEEDED", message: "Too many active transfer handles" });
      return;
    }

    const contentLengthHeader = req.headers["content-length"];
    if (typeof contentLengthHeader === "string" && /^\d+$/.test(contentLengthHeader)) {
      if (BigInt(contentLengthHeader) > this.maxUploadBytes) {
        sendJson(res, 413, headers, {
          code: "RESOURCE_LIMIT_EXCEEDED",
          message: `Upload exceeds maximum allowed size (${this.maxUploadBytes.toString()} bytes)`,
        });
        return;
      }
    }

    const handleId = randomUUID();
    const rawName = typeof req.headers["x-adept-filename"] === "string" ? req.headers["x-adept-filename"] : undefined;
    const displayName = sanitizeDisplayName(rawName, `upload-${handleId.slice(0, 8)}.adept`);
    const ext = displayName.toLowerCase().endsWith(".json") ? ".json" : ".adept";
    await fs.promises.mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
    const filePath = path.join(this.stagingDir, `upload-${handleId}${ext}`);
    const ownerHeader = req.headers["x-adept-client-id"];
    const ownerClientId = typeof ownerHeader === "string" && ownerHeader.trim() ? ownerHeader.trim() : null;

    let fh: fs.promises.FileHandle | null = null;
    let totalBytes = 0n;
    const sha = createHash("sha256");
    let aborted = false;

    const onClose = () => {
      if (!req.complete) aborted = true;
    };
    req.once("close", onClose);

    try {
      fh = await fs.promises.open(filePath, "wx", 0o600);
      for await (const chunk of req) {
        if (aborted || this.deps.isHostClosing()) {
          throw new ServiceError("TRANSPORT_ERROR", "Upload interrupted");
        }
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        totalBytes += BigInt(buf.length);
        if (totalBytes > this.maxUploadBytes) {
          throw new ServiceError(
            "RESOURCE_LIMIT_EXCEEDED",
            `Upload exceeds maximum allowed size (${this.maxUploadBytes.toString()} bytes)`,
          );
        }
        sha.update(buf);
        let offset = 0;
        while (offset < buf.length) {
          const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
          if (bytesWritten <= 0) throw new Error("Short write during transfer upload");
          offset += bytesWritten;
        }
      }
      if (aborted) {
        throw new ServiceError("TRANSPORT_ERROR", "Upload closed before completion");
      }
      if (totalBytes === 0n) {
        throw new ServiceError("INVALID_REQUEST", "Uploaded archive is empty");
      }
      await fh.sync();
      await fh.close();
      fh = null;

      const sha256 = sha.digest("hex");
      const now = Date.now();
      const expiresAt = now + HANDLE_TTL_MS;
      const handle: TransferHandle = {
        handleId,
        kind: "upload",
        filePath,
        displayName,
        format: ext === ".json" ? "json" : "adept",
        ownerClientId,
        bytes: totalBytes,
        sha256,
        createdAt: now,
        expiresAt,
        consumed: false,
      };
      this.handles.set(handleId, handle);

      sendJson(res, 201, headers, {
        handleId,
        displayName,
        bytes: totalBytes.toString(),
        sha256,
        expiresAt: new Date(expiresAt).toISOString(),
      });
    } catch (error) {
      if (fh) {
        await fh.close().catch(() => {});
        fh = null;
      }
      await safeRm(filePath);
      if (!res.writableEnded) {
        const failure = failureOf(error);
        const status =
          failure.code === "RESOURCE_LIMIT_EXCEEDED"
            ? 413
            : failure.code === "INVALID_REQUEST"
              ? 400
              : failure.code === "TRANSPORT_ERROR"
                ? 499
                : 500;
        sendJson(res, status, headers, { code: failure.code, message: failure.message });
      }
    } finally {
      req.off("close", onClose);
    }
  }

  private async handleHttpDownload(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    headers: Record<string, string>,
    handleId: string,
    headOnly: boolean,
  ): Promise<void> {
    const handle = this.handles.get(handleId);
    if (!handle || handle.kind !== "download") {
      sendJson(res, 404, headers, { code: "PROJECT_NOT_FOUND", message: "Transfer download handle not found" });
      return;
    }
    if (Date.now() > handle.expiresAt) {
      this.handles.delete(handleId);
      await safeRm(handle.filePath);
      sendJson(res, 410, headers, { code: "INVALID_REQUEST", message: "Transfer download handle has expired" });
      return;
    }
    const clientIdHeader = req.headers["x-adept-client-id"];
    if (
      typeof clientIdHeader === "string" &&
      clientIdHeader.trim() &&
      handle.ownerClientId &&
      clientIdHeader.trim() !== handle.ownerClientId
    ) {
      sendJson(res, 403, headers, { code: "UNAUTHORIZED", message: "Transfer handle belongs to another session" });
      return;
    }
    let stat: fs.Stats;
    try {
      stat = await fs.promises.lstat(handle.filePath);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        sendJson(res, 404, headers, { code: "CORRUPT_STORE", message: "Exported archive is not ready or invalid" });
        return;
      }
    } catch {
      sendJson(res, 404, headers, { code: "PROJECT_NOT_FOUND", message: "Exported archive is not ready yet" });
      return;
    }

    const contentType = handle.format === "json" ? "application/json; charset=utf-8" : PROJECT_ARCHIVE_MIMETYPE;
    const safeFileName = handle.displayName.replace(/["\\\r\n]/g, "_");
    res.writeHead(200, {
      ...headers,
      "Content-Type": contentType,
      "Content-Length": String(stat.size),
      "Content-Disposition": `attachment; filename="${safeFileName}"`,
    });
    if (headOnly) {
      res.end();
      return;
    }

    const stream = fs.createReadStream(handle.filePath, { highWaterMark: STREAM_CHUNK_BYTES });
    const onAbort = () => stream.destroy();
    req.once("close", onAbort);
    stream.on("error", () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.on("close", () => req.off("close", onAbort));
    stream.pipe(res);
  }

  private async handleHttpDeleteHandle(
    req: http.IncomingMessage,
    res: http.ServerResponse,
    headers: Record<string, string>,
    handleId: string,
  ): Promise<void> {
    const handle = this.handles.get(handleId);
    if (!handle) {
      res.writeHead(204, headers);
      res.end();
      return;
    }
    const clientIdHeader = req.headers["x-adept-client-id"];
    if (
      typeof clientIdHeader === "string" &&
      clientIdHeader.trim() &&
      handle.ownerClientId &&
      clientIdHeader.trim() !== handle.ownerClientId
    ) {
      sendJson(res, 403, headers, { code: "UNAUTHORIZED", message: "Transfer handle belongs to another session" });
      return;
    }
    this.handles.delete(handleId);
    await safeRm(handle.filePath);
    res.writeHead(204, headers);
    res.end();
  }

  async plan(params: RpcParamsOf<"project.transfer.plan">, call: RpcCall): Promise<TransferPlan> {
    this.assertLocalPathPolicy(params.localSourcePath, params.localDestPath, call);
    this.pruneExpired();

    if (params.direction === "export") {
      return await this.planExport(params, call);
    }
    return await this.planImport(params, call);
  }

  private async planExport(params: RpcParamsOf<"project.transfer.plan">, call: RpcCall): Promise<TransferPlan> {
    if (!params.sourceProjectId) {
      throw new ServiceError("INVALID_REQUEST", "sourceProjectId is required for export planning");
    }
    const rt = this.deps.requireProject(params.sourceProjectId);
    rt.project.assertHealthy();

    const format: TransferFormat = params.options?.format ?? "adept";
    let destPath: string | undefined;
    let destHandleId: string | undefined;

    if (params.localDestPath) {
      assertFullPath("localDestPath", params.localDestPath);
      destPath = path.resolve(params.localDestPath);
    } else if (params.destHandleId) {
      const existing = this.requireHandle(params.destHandleId, "download", call);
      destHandleId = existing.handleId;
      destPath = existing.filePath;
    } else {
      if (this.handles.size >= MAX_HANDLES) {
        throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "Too many active transfer handles");
      }
      await fs.promises.mkdir(this.stagingDir, { recursive: true, mode: 0o700 });
      const id = randomUUID();
      const ext = format === "json" ? ".json" : ".adept";
      const filePath = path.join(this.stagingDir, `export-${id}${ext}`);
      const displayName = `${sanitizeSlug(path.basename(rt.root))}${ext}`;
      const now = Date.now();
      this.handles.set(id, {
        handleId: id,
        kind: "download",
        filePath,
        displayName,
        format,
        ownerClientId: call.conn.clientId,
        createdAt: now,
        expiresAt: now + HANDLE_TTL_MS,
        consumed: false,
      });
      destHandleId = id;
      destPath = filePath;
    }

    const { plan, snapshot } = await planExportSnapshot(rt.project, {
      format,
      options: params.options ?? undefined,
      destPath,
      destHandleId,
      resolveExternalDatasetFile: h => resolvedExternalDataFile(rt.project, h),
      producerVersion: "0.6.5",
    });

    const sanitizedPlan: TransferPlan = {
      ...plan,
      ...(destHandleId ? { destHandleId } : {}),
      displayName: destPath ? path.basename(destPath) : plan.displayName,
    };

    this.storePlan({
      plan: sanitizedPlan,
      direction: "export",
      ownerClientId: call.conn.clientId,
      createdAt: Date.now(),
      expiresAt: Date.parse(sanitizedPlan.expiresAt) || Date.now() + PLAN_TTL_MS,
      sourceProjectId: rt.projectId,
      snapshot,
      destPath,
      destHandleId,
    });

    return sanitizedPlan;
  }

  private async planImport(params: RpcParamsOf<"project.transfer.plan">, call: RpcCall): Promise<TransferPlan> {
    let archivePath: string;
    let displayName: string;
    let sourceHandleId: string | undefined;

    if (params.localSourcePath) {
      assertFullPath("localSourcePath", params.localSourcePath);
      archivePath = path.resolve(params.localSourcePath);
      displayName = path.basename(archivePath);
    } else if (params.handleId) {
      const handle = this.requireHandle(params.handleId, "upload", call);
      archivePath = handle.filePath;
      displayName = handle.displayName;
      sourceHandleId = handle.handleId;
    } else {
      throw new ServiceError("INVALID_REQUEST", "Import planning requires handleId or localSourcePath");
    }

    let destPath: string | undefined;
    if (params.localDestPath) {
      assertFullPath("localDestPath", params.localDestPath);
      destPath = path.resolve(params.localDestPath);
    }

    const inspected = await inspectArchive(archivePath);
    const manifest = inspected.manifest;
    const projectId = manifest?.projectId ?? inspected.legacy?.projectId ?? "unknown";
    const sequence = manifest?.sequence ?? inspected.legacy?.eventCount ?? 0;
    const format: TransferFormat =
      inspected.format === "adept-zip" ? "adept" : inspected.format === "legacy-json" ? "json" : "directory";

    const issues: TransferIssue[] = [...inspected.issues];
    if (destPath && fs.existsSync(destPath)) {
      issues.push({
        code: "PATH_NOT_PORTABLE",
        severity: "error",
        blocking: true,
        message: `Destination already exists: ${path.basename(destPath)}. Choose a new non-existent directory.`,
      });
    }

    const projectIdConflict = projectId !== "unknown" && Boolean(this.deps.findProjectById(projectId));
    if (projectIdConflict) {
      issues.push({
        code: "PROJECT_ID_CONFLICT",
        severity: "warning",
        blocking: false,
        subjectId: projectId,
        message:
          "Another open project has the same projectId. Close the existing project or inspect/verify this archive in isolation.",
      });
    }

    const uncompressedBytes = BigInt(manifest?.uncompressedBytes ?? inspected.archiveBytes);
    const requiredDiskBytes = uncompressedBytes * 2n + 4n * 1024n * 1024n;
    const targetParent = destPath ? path.dirname(destPath) : this.restoredRoot;
    let freeDiskBytes: bigint | undefined;
    try {
      await fs.promises.mkdir(targetParent, { recursive: true });
      const stfs = await fs.promises.statfs(targetParent);
      freeDiskBytes = BigInt(stfs.bavail) * BigInt(stfs.bsize);
      if (freeDiskBytes < requiredDiskBytes) {
        issues.push({
          code: "DISK_SPACE_LOW",
          severity: "error",
          blocking: true,
          message: `Insufficient free disk space for restore (need ${requiredDiskBytes.toString()} bytes, available ${freeDiskBytes.toString()} bytes).`,
        });
      }
    } catch {
      // Statfs unavailable on some virtual filesystems; proceed safely.
    }

    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + PLAN_TTL_MS).toISOString();
    const planId = randomUUID();
    const policyDigest = digest(
      canonical({
        direction: "import",
        format,
        projectId,
        sequence,
        onProjectIdConflict: params.options?.onProjectIdConflict ?? null,
      }),
    );
    const planDigest = digest(
      canonical({
        direction: "import",
        format,
        projectId,
        sequence,
        archiveBytes: inspected.archiveBytes,
        inventorySha256: manifest?.inventorySha256 ?? null,
        policyDigest,
      }),
    );

    const canProceed = !issues.some(i => i.blocking);
    const plan: TransferPlan = {
      planId,
      direction: "import",
      format,
      projectId,
      sequence,
      planDigest,
      policyDigest,
      ...(manifest?.inventorySha256 ? { inventoryDigest: manifest.inventorySha256 } : {}),
      createdAt,
      expiresAt,
      unverified: true,
      ...(sourceHandleId ? { handleId: sourceHandleId } : {}),
      displayName,
      ...(freeDiskBytes !== undefined ? { freeDiskBytes: freeDiskBytes.toString() } : {}),
      requiredDiskBytes: requiredDiskBytes.toString(),
      composition: {
        eventSegments: 0,
        eventCount: sequence,
        casObjects: inspected.legacy?.objectCount ?? 0,
        casBytes: "0",
        workspaceFiles: 0,
        workspaceBytes: "0",
        streamFiles: 0,
        streamBytes: "0",
        hasThreads: false,
        externalLinks: manifest?.policy.linkedExternalCount ?? 0,
        embeddedExternalFiles: manifest?.policy.embeddedExternalCount ?? 0,
        embeddedExternalBytes: "0",
        gitMode:
          manifest?.policy.gitMode ??
          (inspected.hasGitBundle ? "bundle" : inspected.hasGitRevisions ? "revisions" : "none"),
        totalFiles: inspected.entryCount,
        totalUncompressedBytes: uncompressedBytes.toString(),
        estimatedArchiveBytes: inspected.archiveBytes,
      },
      externalDatasets: [],
      exclusions: manifest?.exclusions ?? [],
      issues,
      canProceed,
      ...(manifest ? { manifest } : {}),
      ...(projectIdConflict ? { projectIdConflict: true } : {}),
    };

    this.storePlan({
      plan,
      direction: "import",
      ownerClientId: call.conn.clientId,
      createdAt: now,
      expiresAt: now + PLAN_TTL_MS,
      archivePath,
      sourceHandleId,
      destPath,
    });

    return plan;
  }

  async start(params: RpcParamsOf<"project.transfer.start">, call: RpcCall): Promise<TransferProgress> {
    this.assertLocalPathPolicy(undefined, params.localDestPath, call);
    if (this.deps.isHostClosing()) {
      throw new ServiceError("TRANSPORT_ERROR", "The host is stopping");
    }

    const verifyOnly = params.verifyOnly === true;
    const conflictPolicy = params.onProjectIdConflict ?? "fail";
    const normalizeDest = (p: string) => {
      const resolved = path.resolve(p);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    const requestedDestKey = params.localDestPath
      ? `path:${normalizeDest(params.localDestPath)}`
      : params.destHandleId
        ? `handle:${params.destHandleId}`
        : "plan-default";

    // Idempotent requestId check across active, recent, and crash-recovered receipts (Doc 51 §5.4).
    const priorOpId = this.requestIdToOpId.get(params.requestId);
    if (priorOpId) {
      const prior = this.receipts.get(priorOpId);
      if (prior) {
        const priorDestKey =
          prior.requestedDestKey ?? (prior.destPath ? `path:${normalizeDest(prior.destPath)}` : "plan-default");
        const expectedVerifyOnly = verifyOnly || (prior.direction === "import" && conflictPolicy === "inspect-only");
        const samePlan =
          prior.planId === params.planId &&
          prior.planDigest === params.planDigest &&
          prior.verifyOnly === expectedVerifyOnly &&
          (prior.onProjectIdConflict ?? "fail") === conflictPolicy &&
          priorDestKey === requestedDestKey;
        if (!samePlan) {
          throw new ServiceError("REQUEST_ID_REUSED", "requestId was already used for a different transfer plan");
        }
        return { ...prior.progress };
      }
    }

    this.pruneExpired();
    const planned = this.plans.get(params.planId);
    if (!planned || Date.now() > planned.expiresAt) {
      throw new ServiceError("INVALID_REQUEST", "Transfer plan not found or expired; create a new plan");
    }
    if (call.conn.transport === "ws" && planned.ownerClientId !== call.conn.clientId) {
      throw new ServiceError("UNAUTHORIZED", "Transfer plan belongs to another client session");
    }
    if (planned.plan.planDigest !== params.planDigest) {
      throw new ServiceError("CONFIG_CONFLICT", "Transfer plan digest does not match the reviewed plan");
    }
    if (!planned.plan.canProceed) {
      const blocking = planned.plan.issues.find(i => i.blocking);
      const code =
        blocking?.code === "CORRUPT_STORE"
          ? "CORRUPT_STORE"
          : blocking?.code === "EXTERNAL_DATA_UNAVAILABLE"
            ? "EXTERNAL_DATA_MISSING"
            : blocking?.code === "QUOTA_EXCEEDED" || blocking?.code === "DISK_SPACE_LOW"
              ? "RESOURCE_LIMIT_EXCEEDED"
              : "CONFIG_CONFLICT";
      throw new ServiceError(code, blocking?.message ?? "Transfer plan cannot proceed due to blocking issues", {
        issues: planned.plan.issues.filter(i => i.blocking),
      });
    }

    // Resolve destination & validate before launching.
    let destPath = planned.destPath;
    let destHandleId = planned.destHandleId;
    if (params.localDestPath) {
      assertFullPath("localDestPath", params.localDestPath);
      destPath = path.resolve(params.localDestPath);
      destHandleId = undefined;
    } else if (params.destHandleId) {
      if (planned.direction === "export") {
        const h = this.requireHandle(params.destHandleId, "download", call);
        destPath = h.filePath;
        destHandleId = h.handleId;
      } else {
        throw new ServiceError("INVALID_REQUEST", "destHandleId is only valid for export downloads");
      }
    }

    const effectiveVerifyOnly = verifyOnly || (planned.direction === "import" && conflictPolicy === "inspect-only");
    let sourceProjectId: string | undefined;

    if (planned.direction === "export") {
      if (!planned.sourceProjectId || !planned.snapshot) {
        throw new ServiceError("INVALID_REQUEST", "Export plan is missing snapshot state");
      }
      const rt = this.deps.requireProject(planned.sourceProjectId);
      rt.project.assertHealthy();
      sourceProjectId = rt.projectId;
      if (!destPath) {
        throw new ServiceError("INVALID_REQUEST", "Export destination is required");
      }
      if (fs.existsSync(destPath)) {
        throw new ServiceError("INVALID_REQUEST", `Export destination already exists: ${path.basename(destPath)}`, {
          fileProblem: "exists",
          file: path.basename(destPath),
        });
      }
    } else {
      if (!planned.archivePath || !fs.existsSync(planned.archivePath)) {
        throw new ServiceError("PROJECT_NOT_FOUND", "Archive source is no longer available");
      }
      if (!effectiveVerifyOnly) {
        if (!destPath) {
          // Web / managed restore root: strictly inside `<hostDir>/restored/`.
          await fs.promises.mkdir(this.restoredRoot, { recursive: true, mode: 0o700 });
          const slug = sanitizeSlug(planned.plan.displayName);
          destPath = path.join(this.restoredRoot, `${slug}-${randomUUID().slice(0, 8)}`);
          if (!isInside(this.restoredRoot, destPath)) {
            throw new ServiceError("INVALID_REQUEST", "Invalid managed restore destination");
          }
        }
        if (fs.existsSync(destPath)) {
          throw new ServiceError("INVALID_REQUEST", `Restore destination already exists: ${path.basename(destPath)}`, {
            fileProblem: "exists",
            file: path.basename(destPath),
          });
        }
        // Check projectId collision before launching extraction.
        if (planned.plan.projectId && planned.plan.projectId !== "unknown") {
          const existing = this.deps.findProjectById(planned.plan.projectId);
          if (existing) {
            if (conflictPolicy === "close-existing") {
              await this.deps.closeProject(existing.projectId);
            } else {
              throw new ServiceError(
                "PROJECT_ID_CONFLICT",
                "Another open project has the same projectId; close the existing project or verify in isolation",
              );
            }
          }
        }
      }
    }

    const operationId = randomUUID();
    const now = new Date().toISOString();
    const initialProgress: TransferProgress = {
      operationId,
      requestId: params.requestId,
      planId: planned.plan.planId,
      direction: planned.direction,
      format: planned.plan.format,
      projectId: planned.plan.projectId,
      state: "running",
      phase: planned.direction === "export" ? "snapshotting" : "preflight",
      bytesProcessed: "0",
      bytesTotal: planned.plan.composition.totalUncompressedBytes,
      filesProcessed: 0,
      filesTotal: planned.plan.composition.totalFiles,
      startedAt: now,
      updatedAt: now,
      hasReport: false,
    };

    const stagingPaths: string[] = [];
    if (destHandleId && destPath) stagingPaths.push(destPath);

    const receipt: PersistedTransferReceipt = {
      operationId,
      requestId: params.requestId,
      planId: planned.plan.planId,
      planDigest: planned.plan.planDigest,
      direction: planned.direction,
      format: planned.plan.format,
      projectId: planned.plan.projectId,
      verifyOnly: effectiveVerifyOnly,
      onProjectIdConflict: conflictPolicy,
      requestedDestKey,
      state: "running",
      phase: initialProgress.phase,
      committed: false,
      destPath,
      registered: false,
      stagingPaths,
      progress: initialProgress,
      createdAt: now,
      updatedAt: now,
    };
    this.saveReceipt(receipt);

    const { promise: ended, resolve: finish } = Promise.withResolvers<void>();
    const active: ActiveTransferOp = {
      operationId,
      sourceProjectId,
      controller: new AbortController(),
      pinnedDigests: new Set(),
      ended,
      finish,
    };
    this.activeOps.set(operationId, active);
    this.deps.broadcastProgress(initialProgress);

    // Launch bounded async execution in background (all errors captured into receipt & progress events).
    void this.executeOperation(receipt, active, planned, destPath, destHandleId, effectiveVerifyOnly, conflictPolicy);

    return { ...initialProgress };
  }

  status(params: RpcParamsOf<"project.transfer.status">, _call: RpcCall): TransferStatusResult {
    const all = [...this.receipts.values()]
      .filter(r => !params.targetProjectId || r.projectId === params.targetProjectId)
      .sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0))
      .map(r => ({ ...r.progress }));

    if (params.operationId) {
      const found = this.receipts.get(params.operationId);
      return { operation: found ? { ...found.progress } : null, operations: all };
    }
    const active = all.find(p => p.state === "running" || p.state === "queued") ?? all[0] ?? null;
    return { operation: active, operations: all };
  }

  async cancel(params: RpcParamsOf<"project.transfer.cancel">, _call: RpcCall): Promise<TransferProgress> {
    const receipt = this.receipts.get(params.operationId);
    if (!receipt) {
      throw new ServiceError("INVALID_REQUEST", `Unknown transfer operation: ${params.operationId}`);
    }
    const active = this.activeOps.get(params.operationId);
    if (active) {
      if (!active.controller.signal.aborted) {
        active.controller.abort();
      }
      await endsWithin(active.ended, 2000);
    }
    const latest = this.receipts.get(params.operationId) ?? receipt;
    return { ...latest.progress };
  }

  report(params: RpcParamsOf<"project.transfer.report">, _call: RpcCall): RestoreReport {
    const receipt = this.receipts.get(params.operationId);
    if (!receipt) {
      throw new ServiceError("INVALID_REQUEST", `Unknown transfer operation: ${params.operationId}`);
    }
    if (!receipt.report) {
      throw new ServiceError(
        "INVALID_REQUEST",
        `Transfer report is not ready (operation state: ${receipt.state}${receipt.progress.errorMessage ? `, ${receipt.progress.errorMessage}` : ""})`,
      );
    }
    return receipt.report;
  }

  private async executeOperation(
    receipt: PersistedTransferReceipt,
    active: ActiveTransferOp,
    planned: PlannedTransfer,
    destPath: string | undefined,
    destHandleId: string | undefined,
    verifyOnly: boolean,
    conflictPolicy: "fail" | "inspect-only" | "close-existing",
  ): Promise<void> {
    const emit = (next: TransferProgress, allowTerminal = false) => {
      const terminal = next.state === "completed" || next.state === "cancelled" || next.state === "failed";
      const safeState: TransferOperationState = terminal && !allowTerminal ? "running" : next.state;
      const safePhase: TransferPhase = terminal && !allowTerminal ? "publishing" : next.phase;
      const merged: TransferProgress = {
        ...next,
        operationId: receipt.operationId,
        requestId: receipt.requestId,
        planId: receipt.planId,
        direction: receipt.direction,
        format: receipt.format,
        state: safeState,
        phase: safePhase,
        hasReport: allowTerminal ? next.hasReport : false,
        startedAt: receipt.progress.startedAt,
      };
      receipt.progress = merged;
      receipt.state = merged.state;
      receipt.phase = merged.phase;
      receipt.updatedAt = merged.updatedAt;
      this.deps.broadcastProgress(merged);
    };
    const emitInner = (next: TransferProgress) => emit(next, false);
    const emitFinal = (next: TransferProgress) => emit(next, true);

    try {
      if (planned.direction === "export") {
        const rt = this.deps.requireProject(planned.sourceProjectId!);
        const report = await exportArchive(rt.project, destPath!, {
          plan: planned.plan,
          snapshot: planned.snapshot,
          operationId: receipt.operationId,
          signal: active.controller.signal,
          resolveExternalDatasetFile: h => resolvedExternalDataFile(rt.project, h),
          producerVersion: "0.6.5",
          onProgress: emitInner,
          onPinDigests: digests => this.pinDigests(rt.projectId, active, digests),
          onUnpinDigests: digests => this.unpinDigests(rt.projectId, active, digests),
        });
        receipt.committed = true;
        receipt.report = {
          ...report,
          operationId: receipt.operationId,
          destinationDisplay: destHandleId
            ? (this.handles.get(destHandleId)?.displayName ?? path.basename(destPath!))
            : path.basename(destPath!),
        };
        const doneAt = new Date().toISOString();
        emitFinal({
          ...receipt.progress,
          projectId: report.projectId,
          state: "completed",
          phase: "completed",
          bytesProcessed: receipt.progress.bytesTotal,
          filesProcessed: receipt.progress.filesTotal,
          updatedAt: doneAt,
          completedAt: doneAt,
          hasReport: true,
        });
        this.persistReceipts();
        return;
      }

      // Import path (verify-only / inspect-only vs full restore).
      if (verifyOnly) {
        const verified = await verifyArchive(planned.archivePath!, {
          signal: active.controller.signal,
          tempDir: this.stagingDir,
          onProgress: emitInner,
        });
        const readOnly = verified.missingExternalDatasets.length > 0;
        const needsReconnect: RestoreCategoryItem[] = verified.missingExternalDatasets.map(
          (d: MissingExternalDataset) => ({
            kind: "external-dataset",
            id: `${d.datasetId}@${d.revision}`,
            label: d.label,
            status: "needs-reconnect" as const,
            reason: "External dataset link requires local verified rebind (exact size + SHA-256).",
            digest: d.digest,
            bytes: d.bytes,
            affectedResultIds: d.affectedResultIds,
          }),
        );
        const report: RestoreReport = {
          operationId: receipt.operationId,
          direction: "import",
          format: planned.plan.format,
          projectId: verified.projectId,
          sequence: verified.sequence,
          archiveSha256: verified.archiveSha256,
          archiveBytes: verified.archiveBytes,
          readOnly,
          ...(readOnly ? { readOnlyReason: "EXTERNAL_DATA_MISSING" as const } : {}),
          trusted: false,
          verifiedOnly: true,
          restored: [],
          needsReconnect,
          excluded: planned.plan.exclusions.map(ex => ({
            kind: ex.category,
            id: ex.category,
            label: ex.reason,
            status: "excluded" as const,
            ...(ex.bytes ? { bytes: ex.bytes } : {}),
          })),
          missingExternalDatasets: verified.missingExternalDatasets,
          skillsRequiringApproval: [],
          leanReverifyRequired: verified.issues.some(i => i.code === "LEAN_REVERIFY_REQUIRED"),
          gitBundleAvailable: verified.gitBundleVerified === true,
          objectsVerified: verified.objectsVerified,
          entriesVerified: verified.entriesVerified,
          issues: verified.issues,
          destinationDisplay: planned.plan.displayName,
          completedAt: new Date().toISOString(),
        };
        receipt.committed = true;
        receipt.projectId = report.projectId;
        receipt.report = report;
        const doneAt = new Date().toISOString();
        emitFinal({
          ...receipt.progress,
          projectId: report.projectId,
          state: "completed",
          phase: "completed",
          bytesProcessed: receipt.progress.bytesTotal,
          filesProcessed: receipt.progress.filesTotal,
          updatedAt: doneAt,
          completedAt: doneAt,
          hasReport: true,
        });
        this.persistReceipts();
        return;
      }

      const embeddedDigests: string[] = [];
      const report = await restoreArchive(planned.archivePath!, destPath!, {
        operationId: receipt.operationId,
        signal: active.controller.signal,
        onProgress: emitInner,
        onEmbeddedExternalData: (_proj, info) => {
          embeddedDigests.push(info.digest);
        },
      });

      // Post-commit point: the destination project directory is atomically published on disk.
      // Any crash or failure from here onward MUST NEVER delete `destPath`.
      receipt.committed = true;
      receipt.projectId = report.projectId;
      receipt.destPath = destPath;
      receipt.report = report;
      this.persistReceipts();

      // Register & open restored project (untrusted by default, supervised mode, never inheriting trust).
      let finalReport: RestoreReport = { ...report, trusted: false, destinationDisplay: path.basename(destPath!) };
      let existing = this.deps.findProjectById(report.projectId);
      if (existing && conflictPolicy === "close-existing") {
        await this.deps.closeProject(existing.projectId).catch(() => {});
        existing = this.deps.findProjectById(report.projectId);
      }
      if (existing) {
        finalReport = {
          ...finalReport,
          issues: [
            ...finalReport.issues,
            {
              code: "PROJECT_ID_CONFLICT",
              severity: "warning",
              blocking: false,
              subjectId: report.projectId,
              message:
                "Restored directory was published, but an open project shares this projectId. Close the original project to open the restored copy.",
            },
          ],
        };
      } else {
        const opened = this.deps.openProject(destPath!, { mustExist: true, expectedProjectId: report.projectId }, true);
        // Bind embedded external datasets locally with this host's runKey now that final destPath is fixed.
        for (const h of embeddedDigests) {
          const objPath = path.join(opened.project.dir, "objects", "sha256", h.slice(0, 2), h);
          if (fs.existsSync(objPath)) {
            linkDataFile(opened.project, h, objPath);
          }
        }
        const ro = refreshProjectReadOnlyState(opened.project);
        receipt.registered = true;
        finalReport = {
          ...finalReport,
          readOnly: ro.readOnly,
          ...(ro.readOnly && ro.readOnlyReason ? { readOnlyReason: ro.readOnlyReason } : {}),
          missingExternalDatasets: ro.missingExternalDatasets,
          trusted: opened.trusted,
        };
      }

      receipt.report = finalReport;
      // Clean up consumed web upload handle once restore is published.
      if (planned.sourceHandleId) {
        const uploaded = this.handles.get(planned.sourceHandleId);
        if (uploaded) {
          this.handles.delete(planned.sourceHandleId);
          await safeRm(uploaded.filePath);
        }
      }

      const doneAt = new Date().toISOString();
      emitFinal({
        ...receipt.progress,
        projectId: finalReport.projectId,
        state: "completed",
        phase: "completed",
        bytesProcessed: receipt.progress.bytesTotal,
        filesProcessed: receipt.progress.filesTotal,
        updatedAt: doneAt,
        completedAt: doneAt,
        hasReport: true,
      });
      this.persistReceipts();
    } catch (error) {
      const failure = failureOf(error);
      const isCancelled =
        active.controller.signal.aborted ||
        (error instanceof ServiceError &&
          error.failure.code === "CANCEL_BLOCKED" &&
          (error.failure.details as { cancelled?: boolean } | undefined)?.cancelled === true);

      // Pre-commit failure/cancel: clean ONLY operation-owned staging files, never existing targets.
      if (!receipt.committed) {
        for (const p of receipt.stagingPaths) {
          if (isOwnedStagingPath(this.stagingDir, p)) await safeRm(p);
        }
        if (destHandleId) {
          const handle = this.handles.get(destHandleId);
          if (handle) {
            this.handles.delete(destHandleId);
            await safeRm(handle.filePath);
          }
        }
        receipt.stagingPaths = [];
      }

      const endAt = new Date().toISOString();
      const finalState: TransferOperationState = isCancelled ? "cancelled" : "failed";
      const finalPhase: TransferPhase = isCancelled ? "cancelled" : "failed";
      emitFinal({
        ...receipt.progress,
        state: finalState,
        phase: finalPhase,
        updatedAt: endAt,
        completedAt: endAt,
        errorCode: isCancelled ? "CANCEL_BLOCKED" : failure.code,
        errorMessage: isCancelled ? "Transfer operation was cancelled" : failure.message,
        hasReport: Boolean(receipt.report),
      });
      this.persistReceipts();
    } finally {
      if (active.sourceProjectId && active.pinnedDigests.size > 0) {
        this.unpinDigests(active.sourceProjectId, active, new Set(active.pinnedDigests));
      }
      this.activeOps.delete(active.operationId);
      active.finish();
    }
  }

  private pinDigests(projectId: string, active: ActiveTransferOp, digests: ReadonlySet<string>) {
    let counts = this.pinnedByProject.get(projectId);
    if (!counts) {
      counts = new Map();
      this.pinnedByProject.set(projectId, counts);
    }
    for (const h of digests) {
      if (active.pinnedDigests.has(h)) continue;
      active.pinnedDigests.add(h);
      counts.set(h, (counts.get(h) ?? 0) + 1);
    }
  }

  private unpinDigests(projectId: string, active: ActiveTransferOp, digests: ReadonlySet<string>) {
    const counts = this.pinnedByProject.get(projectId);
    for (const h of digests) {
      if (!active.pinnedDigests.delete(h)) continue;
      if (!counts) continue;
      const next = (counts.get(h) ?? 1) - 1;
      if (next <= 0) counts.delete(h);
      else counts.set(h, next);
    }
    if (counts && counts.size === 0) this.pinnedByProject.delete(projectId);
  }

  private assertLocalPathPolicy(
    localSourcePath: string | null | undefined,
    localDestPath: string | null | undefined,
    call: RpcCall,
  ) {
    if (
      (localSourcePath !== undefined && localSourcePath !== null) ||
      (localDestPath !== undefined && localDestPath !== null)
    ) {
      if (call.conn.transport !== "ipc") {
        throw new ServiceError("UNAUTHORIZED", "Local filesystem paths are restricted to trusted local IPC transport");
      }
    }
  }

  private requireHandle(handleId: string, kind: "upload" | "download", call: RpcCall): TransferHandle {
    const handle = this.handles.get(handleId);
    if (!handle || handle.kind !== kind) {
      throw new ServiceError("INVALID_REQUEST", `Unknown or invalid transfer handle: ${handleId}`);
    }
    if (Date.now() > handle.expiresAt) {
      this.handles.delete(handleId);
      void safeRm(handle.filePath);
      throw new ServiceError("INVALID_REQUEST", "Transfer handle has expired");
    }
    if (handle.ownerClientId === null) {
      handle.ownerClientId = call.conn.clientId;
    } else if (call.conn.transport === "ws" && handle.ownerClientId !== call.conn.clientId) {
      throw new ServiceError("UNAUTHORIZED", "Transfer handle belongs to another client session");
    }
    return handle;
  }

  private storePlan(entry: PlannedTransfer) {
    this.plans.set(entry.plan.planId, entry);
    if (this.plans.size > MAX_PLANS) {
      const oldest = this.plans.keys().next().value;
      if (oldest) this.plans.delete(oldest);
    }
  }

  private pruneExpired() {
    const now = Date.now();
    for (const [id, plan] of this.plans.entries()) {
      if (now > plan.expiresAt) this.plans.delete(id);
    }
    for (const [id, handle] of this.handles.entries()) {
      if (now > handle.expiresAt) {
        this.handles.delete(id);
        void safeRm(handle.filePath);
      }
    }
  }

  private saveReceipt(receipt: PersistedTransferReceipt) {
    this.receipts.set(receipt.operationId, receipt);
    this.requestIdToOpId.set(receipt.requestId, receipt.operationId);
    while (this.receipts.size > MAX_PERSISTED_RECEIPTS) {
      const oldestKey = [...this.receipts.entries()].find(
        ([, r]) => r.state !== "running" && r.state !== "queued",
      )?.[0];
      if (!oldestKey) break;
      const dropped = this.receipts.get(oldestKey);
      this.receipts.delete(oldestKey);
      if (dropped) this.requestIdToOpId.delete(dropped.requestId);
    }
    this.persistReceipts();
  }

  private loadReceipts() {
    try {
      const raw = fs.readFileSync(this.receiptsPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedReceiptFile>;
      if (parsed.schema !== 1 || !Array.isArray(parsed.receipts)) return;
      for (const rec of parsed.receipts) {
        if (!rec || typeof rec.operationId !== "string" || typeof rec.requestId !== "string") continue;
        this.receipts.set(rec.operationId, rec);
        this.requestIdToOpId.set(rec.requestId, rec.operationId);
      }
    } catch {
      // No prior receipt file or unreadable — start clean without overwriting unrelated files.
    }
  }

  private persistReceipts() {
    try {
      const payload: PersistedReceiptFile = {
        schema: 1,
        receipts: [...this.receipts.values()].slice(-MAX_PERSISTED_RECEIPTS),
      };
      writeAtomicJson(this.receiptsPath, payload);
    } catch (error) {
      logFailure("TRANSFER_RECEIPT_SAVE", "Could not persist transfer receipts", error);
    }
  }
}
