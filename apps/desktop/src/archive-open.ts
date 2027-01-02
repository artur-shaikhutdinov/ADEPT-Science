import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { LEGACY_JSON_ARCHIVE_MAX_BYTES } from "../../../packages/contracts/src/index.ts";

export type ArchiveFormatHint = "adept-zip" | "legacy-json";

export type ValidatedArchive =
  | { ok: true; path: string; displayName: string; formatHint: ArchiveFormatHint; sizeBytes: number }
  | { ok: false; reason: "not-found" | "not-file" | "unsupported-extension" | "invalid-magic" | "too-large" };

export type TransferHandleKind = "save" | "open" | "dest";

export type TransferHandleRecord = {
  handleId: string;
  kind: TransferHandleKind;
  filePath: string;
  displayName: string;
  formatHint?: ArchiveFormatHint;
  isEmptyDir?: boolean;
  createdAt: number;
};

export type ArchiveOpenPayload = {
  handleId: string;
  displayName: string;
  formatHint: ArchiveFormatHint;
  sizeBytes: number;
};

const HANDLE_TTL_MS = 30 * 60 * 1000;
const MAX_HANDLES = 64;
const WINDOWS_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;

/** Extracts the first `.adept` path argument from process argv (cold start or second-instance). */
export function extractArchiveArg(argv: readonly string[], isPackaged: boolean): string | null {
  const start = isPackaged ? 1 : 2;
  for (let i = start; i < argv.length; i++) {
    const raw = argv[i];
    if (!raw || raw.startsWith("-")) continue;
    if (/\.adept$/i.test(raw)) return path.resolve(raw);
  }
  return null;
}

/**
 * Validates archive candidate before forwarding to the renderer or opening the restore wizard.
 * Checks extension policy, regular file status, size bounds, and ZIP (`PK\x03\x04` / `PK\x05\x06`) or legacy JSON magic.
 */
export async function validateArchiveFile(
  rawPath: string,
  opts: { allowZipExtension?: boolean; allowLegacyJson?: boolean } = {},
): Promise<ValidatedArchive> {
  const resolved = path.resolve(rawPath);
  const ext = path.extname(resolved).toLowerCase();
  const allowedExt =
    ext === ".adept" ||
    (opts.allowZipExtension === true && ext === ".zip") ||
    (opts.allowLegacyJson === true && ext === ".json");
  if (!allowedExt) return { ok: false, reason: "unsupported-extension" };

  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(resolved);
  } catch {
    return { ok: false, reason: "not-found" };
  }
  if (stat.isSymbolicLink() || !stat.isFile() || stat.size <= 0) return { ok: false, reason: "not-file" };

  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return { ok: false, reason: "not-found" };
  }
  try {
    const fdStat = await handle.stat();
    if (!fdStat.isFile() || fdStat.size <= 0 || (stat.ino !== 0 && fdStat.ino !== stat.ino)) {
      return { ok: false, reason: "not-file" };
    }
    const header = Buffer.alloc(Math.min(64, fdStat.size));
    const { bytesRead } = await handle.read(header, 0, header.length, 0);
    if (bytesRead >= 4 && header[0] === 0x50 && header[1] === 0x4b && (header[2] === 0x03 || header[2] === 0x05)) {
      const validZipSig = (header[2] === 0x03 && header[3] === 0x04) || (header[2] === 0x05 && header[3] === 0x06);
      if (validZipSig) {
        return {
          ok: true,
          path: resolved,
          displayName: path.basename(resolved),
          formatHint: "adept-zip",
          sizeBytes: stat.size,
        };
      }
    }
    if (opts.allowLegacyJson) {
      if (stat.size > LEGACY_JSON_ARCHIVE_MAX_BYTES) return { ok: false, reason: "too-large" };
      const text = header.subarray(0, bytesRead).toString("utf8").trimStart();
      if (text.startsWith("{")) {
        return {
          ok: true,
          path: resolved,
          displayName: path.basename(resolved),
          formatHint: "legacy-json",
          sizeBytes: stat.size,
        };
      }
    }
    return { ok: false, reason: "invalid-magic" };
  } finally {
    await handle.close();
  }
}

/** Validates an optional single child folder name for creating a new restore directory inside a chosen parent folder. */
export function sanitizeChildFolderName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 120) return null;
  if (trimmed === "." || trimmed === "..") return null;
  if (/[/\\:\0<>|"?*]/.test(trimmed)) return null;
  if (WINDOWS_RESERVED.test(trimmed)) return null;
  if (trimmed.endsWith(".") || trimmed.endsWith(" ")) return null;
  return trimmed;
}

/**
 * Main-process store of opaque transfer handles issued exclusively from native OS dialogs or validated OS file-open
 * activations. The renderer only sees `handleId` and `displayName` (basename), never arbitrary host paths.
 */
export class TransferHandleStore {
  private readonly items = new Map<string, TransferHandleRecord>();
  private readonly now: () => number;

  constructor(now = () => Date.now()) {
    this.now = now;
  }

  private prune() {
    const cutoff = this.now() - HANDLE_TTL_MS;
    for (const [id, rec] of this.items) {
      if (rec.createdAt < cutoff) this.items.delete(id);
    }
    while (this.items.size >= MAX_HANDLES) {
      const oldest = this.items.keys().next().value;
      if (!oldest) break;
      this.items.delete(oldest);
    }
  }

  issue(record: Omit<TransferHandleRecord, "handleId" | "createdAt">): TransferHandleRecord {
    this.prune();
    const full: TransferHandleRecord = {
      ...record,
      handleId: randomUUID(),
      createdAt: this.now(),
    };
    this.items.set(full.handleId, full);
    return full;
  }

  peek(handleId: string, expectedKind: TransferHandleKind): TransferHandleRecord | null {
    this.prune();
    const rec = this.items.get(handleId);
    if (!rec || rec.kind !== expectedKind) return null;
    return rec;
  }

  consume(handleId: string, expectedKind: TransferHandleKind): TransferHandleRecord | null {
    const rec = this.peek(handleId, expectedKind);
    if (!rec) return null;
    this.items.delete(handleId);
    return rec;
  }

  clear() {
    this.items.clear();
  }
}
