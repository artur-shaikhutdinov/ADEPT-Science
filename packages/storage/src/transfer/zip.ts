import * as fs from "node:fs";
import path from "node:path";
import { createHash, hash as oneShotHash, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import * as zlib from "node:zlib";
import { ServiceError } from "../../../contracts/src/failures.ts";

const PROJECT_ARCHIVE_MAX_MANIFEST_BYTES = 1024 * 1024;
const PROJECT_ARCHIVE_MIMETYPE = "application/vnd.adept.science.project+zip" as const;

function syncDir(dir: string) {
  if (process.platform === "win32") return;
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

export const ZIP_METHOD_STORE = 0 as const;
export const ZIP_METHOD_DEFLATE = 8 as const;
export type ZipCompressionMethod = typeof ZIP_METHOD_STORE | typeof ZIP_METHOD_DEFLATE;

/** 256 KiB fixed streaming chunk size (Doc 51 §5.2). */
export const ZIP_CHUNK_SIZE = 256 * 1024;
const CD_SPILL_BUFFER_SIZE = 64 * 1024;
const SAMPLE_PROBE_BYTES = 16 * 1024;

const SIG_LFH = 0x04034b50;
const SIG_DD = 0x08074b50;
const SIG_CDFH = 0x02014b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOC = 0x07064b50;
const SIG_EOCD = 0x06054b50;
const EXTRA_ZIP64_ID = 0x0001;

const FLAG_ENCRYPTED = 0x0001;
const FLAG_DATA_DESCRIPTOR = 0x0008;
const FLAG_STRONG_ENCRYPTED = 0x0040;
const FLAG_UTF8 = 0x0800;

const UINT16_MAX = 0xffff;
const UINT32_MAX = 0xffffffffn;
const ZIP64_PRE_RESERVE_THRESHOLD = 0xf0000000n; // 3.75 GiB safety margin before 32-bit LFH limit
const MAX_SAFE_OFFSET = BigInt(Number.MAX_SAFE_INTEGER);

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true });

const WINDOWS_RESERVED_NAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

const STORE_EXTENSIONS = new Set([
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".avif",
  ".gz",
  ".tgz",
  ".bz2",
  ".xz",
  ".zst",
  ".lz4",
  ".zip",
  ".adept",
  ".7z",
  ".rar",
  ".mp4",
  ".mkv",
  ".webm",
  ".mp3",
  ".ogg",
  ".opus",
  ".flac",
  ".woff",
  ".woff2",
  ".parquet",
  ".npz",
  ".h5",
  ".hdf5",
  ".bundle",
  ".wasm",
]);

const DEFLATE_EXTENSIONS = new Set([
  ".txt",
  ".md",
  ".json",
  ".ndjson",
  ".jsonl",
  ".csv",
  ".tsv",
  ".tex",
  ".bib",
  ".sty",
  ".cls",
  ".py",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".r",
  ".jl",
  ".lean",
  ".svg",
  ".xml",
  ".html",
  ".htm",
  ".css",
  ".yaml",
  ".yml",
  ".toml",
  ".ini",
  ".cfg",
  ".ipynb",
  ".sha256",
  ".log",
  ".sh",
  ".ps1",
  ".c",
  ".h",
  ".cpp",
  ".hpp",
  ".rs",
  ".f90",
]);

export type ZipLimits = {
  maxEntries?: number;
  maxPathLength?: number;
  maxPathDepth?: number;
  maxManifestBytes?: number;
  maxTotalUncompressedBytes?: bigint;
  maxCompressionRatio?: number;
  ratioThresholdBytes?: bigint;
};

export const DEFAULT_ZIP_LIMITS: Required<ZipLimits> = {
  maxEntries: 200_000,
  maxPathLength: 1024,
  maxPathDepth: 32,
  maxManifestBytes: PROJECT_ARCHIVE_MAX_MANIFEST_BYTES,
  maxTotalUncompressedBytes: 64n * 1024n * 1024n * 1024n, // 64 GiB
  maxCompressionRatio: 200,
  ratioThresholdBytes: 512n * 1024n * 1024n, // 512 MiB — allows legitimate repetitive tables while blocking GiB-scale zip bombs
};

export type ZipEntryMeta = {
  name: string;
  method: ZipCompressionMethod;
  flags: number;
  crc32: number;
  compressedSize: bigint;
  uncompressedSize: bigint;
  localHeaderOffset: bigint;
  externalAttr: number;
  versionMadeBy: number;
  isDirectory: boolean;
  dosTime: number;
  dosDate: number;
};

export type ZipPreflightResult = {
  entryCount: bigint;
  totalCompressedBytes: bigint;
  totalUncompressedBytes: bigint;
  usesZip64: boolean;
  cdOffset: bigint;
  cdSize: bigint;
  mimetypeFirst: boolean;
  mimetypeMethod: number;
  controlEntries: Map<string, ZipEntryMeta>;
};

export type ZipWriteEntryResult = {
  name: string;
  method: ZipCompressionMethod;
  crc32: number;
  sha256: string;
  compressedSize: bigint;
  uncompressedSize: bigint;
  localHeaderOffset: bigint;
};

export type ZipFinalizeResult = {
  outputPath: string;
  archiveBytes: bigint;
  entryCount: bigint;
  uncompressedBytes: bigint;
  usesZip64: boolean;
};

function toSafeOffset(value: bigint, label: string): number {
  if (value < 0n || value > MAX_SAFE_OFFSET) {
    throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", `ZIP offset/size out of safe range for ${label}: ${value}`);
  }
  return Number(value);
}

function checkAbort(signal?: AbortSignal) {
  if (signal?.aborted) {
    throw new ServiceError("CANCEL_BLOCKED", "Transfer operation was cancelled", { cancelled: true });
  }
}

function encodeDosDateTime(date: Date): { dosTime: number; dosDate: number } {
  const year = Math.min(2107, Math.max(1980, date.getUTCFullYear()));
  const month = date.getUTCMonth() + 1;
  const day = date.getUTCDate();
  const hours = date.getUTCHours();
  const minutes = date.getUTCMinutes();
  const seconds = date.getUTCSeconds();
  const dosDate = ((year - 1980) << 9) | (month << 5) | day;
  const dosTime = (hours << 11) | (minutes << 5) | (seconds >> 1);
  return { dosTime, dosDate };
}

function hasCompressedMagic(sample: Uint8Array): boolean {
  if (sample.length < 4) return false;
  // PDF: %PDF-
  if (
    sample.length >= 5 &&
    sample[0] === 0x25 &&
    sample[1] === 0x50 &&
    sample[2] === 0x44 &&
    sample[3] === 0x46 &&
    sample[4] === 0x2d
  ) {
    return true;
  }
  // PNG: \x89PNG
  if (sample[0] === 0x89 && sample[1] === 0x50 && sample[2] === 0x4e && sample[3] === 0x47) return true;
  // JPEG: \xff\xd8\xff
  if (sample[0] === 0xff && sample[1] === 0xd8 && sample[2] === 0xff) return true;
  // GZIP: \x1f\x8b
  if (sample[0] === 0x1f && sample[1] === 0x8b) return true;
  // ZIP: PK\x03\x04
  if (sample[0] === 0x50 && sample[1] === 0x4b && sample[2] === 0x03 && sample[3] === 0x04) return true;
  // ZSTD: \x28\xb5\x2f\xfd
  if (sample[0] === 0x28 && sample[1] === 0xb5 && sample[2] === 0x2f && sample[3] === 0xfd) return true;
  // XZ: \xfd7zXZ\x00
  if (
    sample.length >= 6 &&
    sample[0] === 0xfd &&
    sample[1] === 0x37 &&
    sample[2] === 0x7a &&
    sample[3] === 0x58 &&
    sample[4] === 0x5a &&
    sample[5] === 0x00
  ) {
    return true;
  }
  // BZIP2: BZh
  if (sample[0] === 0x42 && sample[1] === 0x5a && sample[2] === 0x68) return true;
  // HDF5: \x89HDF
  if (sample[0] === 0x89 && sample[1] === 0x48 && sample[2] === 0x44 && sample[3] === 0x46) return true;
  // Parquet: PAR1
  if (sample[0] === 0x50 && sample[1] === 0x41 && sample[2] === 0x52 && sample[3] === 0x31) return true;
  // WebP: RIFF....WEBP
  if (
    sample.length >= 12 &&
    sample[0] === 0x52 &&
    sample[1] === 0x49 &&
    sample[2] === 0x46 &&
    sample[3] === 0x46 &&
    sample[8] === 0x57 &&
    sample[9] === 0x45 &&
    sample[10] === 0x42 &&
    sample[11] === 0x50
  ) {
    return true;
  }
  return false;
}

/**
 * Picks Store (0) vs Deflate (8) per Doc 51 §3:
 * - `mimetype`: always Store
 * - Known compressed extensions: Store
 * - Known text/CSV/NDJSON extensions: Deflate
 * - Unknown/CAS payloads: bounded sample check (magic bytes + fast level-1 trial deflate)
 */
export function classifyCompressionMethod(archivePath: string, sample?: Uint8Array): ZipCompressionMethod {
  if (archivePath === "mimetype") return ZIP_METHOD_STORE;
  const ext = path.posix.extname(archivePath).toLowerCase();
  if (ext && STORE_EXTENSIONS.has(ext)) return ZIP_METHOD_STORE;
  if (ext && DEFLATE_EXTENSIONS.has(ext)) return ZIP_METHOD_DEFLATE;
  if (!sample || sample.length < 64) return ZIP_METHOD_STORE;
  const probe = sample.length > SAMPLE_PROBE_BYTES ? sample.subarray(0, SAMPLE_PROBE_BYTES) : sample;
  if (hasCompressedMagic(probe)) return ZIP_METHOD_STORE;
  const trial = zlib.deflateRawSync(probe, { level: 1 });
  return trial.length < Math.floor(probe.length * 0.9) ? ZIP_METHOD_DEFLATE : ZIP_METHOD_STORE;
}

/**
 * Strictly validates an archive entry path against traversal, UNC, ADS, Windows device names,
 * backslashes, NUL/control chars, non-portable chars, depth, and length limits (Doc 51 §5.3).
 */
export function validateArchiveEntryPath(
  rawPath: string,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): { normalized: string; isDirectory: boolean } {
  const maxPathLength = limits.maxPathLength ?? DEFAULT_ZIP_LIMITS.maxPathLength;
  const maxPathDepth = limits.maxPathDepth ?? DEFAULT_ZIP_LIMITS.maxPathDepth;

  if (!rawPath || rawPath.length === 0) {
    throw new ServiceError("CORRUPT_STORE", "Archive contains an empty entry path");
  }
  const byteLength = Buffer.byteLength(rawPath, "utf8");
  if (byteLength > maxPathLength) {
    throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", `Archive entry path exceeds ${maxPathLength} bytes`);
  }
  if (/[\x00-\x1f\x7f]/.test(rawPath)) {
    throw new ServiceError("CORRUPT_STORE", "Archive entry path contains forbidden NUL or control characters");
  }
  if (rawPath.includes("\\")) {
    throw new ServiceError("CORRUPT_STORE", "Archive entry path contains forbidden backslash");
  }
  if (rawPath.startsWith("/")) {
    throw new ServiceError("CORRUPT_STORE", "Archive entry path must be relative (leading '/' forbidden)");
  }
  if (rawPath.includes(":")) {
    throw new ServiceError("CORRUPT_STORE", "Archive entry path contains forbidden ':' (drive letter or NTFS ADS)");
  }
  if (/[<>"|?*]/.test(rawPath)) {
    throw new ServiceError("CORRUPT_STORE", "Archive entry path contains non-portable characters");
  }

  const isDirectory = rawPath.endsWith("/");
  const trimmed = isDirectory ? rawPath.slice(0, -1) : rawPath;
  if (!trimmed) {
    throw new ServiceError("CORRUPT_STORE", "Archive contains root directory entry");
  }
  const segments = trimmed.split("/");
  if (segments.length > maxPathDepth) {
    throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", `Archive entry path exceeds maximum depth (${maxPathDepth})`);
  }

  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new ServiceError("CORRUPT_STORE", `Archive entry path contains invalid segment: ${JSON.stringify(seg)}`);
    }
    if (Buffer.byteLength(seg, "utf8") > 255) {
      throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "Archive entry segment exceeds 255 bytes");
    }
    if (seg.endsWith(" ") || seg.endsWith(".")) {
      throw new ServiceError("CORRUPT_STORE", "Archive entry path segment has trailing space or dot (non-portable)");
    }
    const base = seg.split(".")[0].toLowerCase();
    if (WINDOWS_RESERVED_NAMES.has(base)) {
      throw new ServiceError("CORRUPT_STORE", `Archive entry path uses reserved Windows device name: ${base}`);
    }
  }

  return { normalized: trimmed, isDirectory };
}

/**
 * Zero-allocation 128-bit path hash (two independent 64-bit FNV-1a + Murmur-finalizer hashes)
 * over Unicode NFC + lowercase code units. Avoids 131k native OpenSSL allocations during 65k-entry preflight.
 */
function hash128NormalizedPath(normalizedPath: string): [bigint, bigint] {
  // Fast-path: pure ASCII strings are already in Unicode NFC form.
  let hasNonAscii = false;
  for (let i = 0; i < normalizedPath.length; i++) {
    if (normalizedPath.charCodeAt(i) >= 0x80) {
      hasNonAscii = true;
      break;
    }
  }
  const key = (hasNonAscii ? normalizedPath.normalize("NFC") : normalizedPath).toLowerCase();
  const MASK64 = 0xffffffffffffffffn;
  let h1 = 0xcbf29ce484222325n;
  let h2 = 0x84222325cbf29ce4n;
  for (let i = 0; i < key.length; i++) {
    const c = BigInt(key.charCodeAt(i));
    h1 = ((h1 ^ c) * 0x100000001b3n) & MASK64;
    h2 = ((h2 ^ (c + 0x9e37n)) * 0x100000001b5n) & MASK64;
  }
  // Final avalanche mixing
  h1 ^= h1 >> 33n;
  h1 = (h1 * 0xff51afd7ed558ccdn) & MASK64;
  h1 ^= h1 >> 33n;
  h2 ^= h2 >> 33n;
  h2 = (h2 * 0xc4ceb9fe1a85ec53n) & MASK64;
  h2 ^= h2 >> 33n;
  return [h1, h2];
}

async function writeFull(fh: fs.promises.FileHandle, buf: Uint8Array, offset: number, length: number, pos: number) {
  let written = 0;
  while (written < length) {
    const res = await fh.write(buf, offset + written, length - written, pos + written);
    if (res.bytesWritten <= 0) throw new Error("Short write to archive file");
    written += res.bytesWritten;
  }
}

async function readFull(fh: fs.promises.FileHandle, buf: Uint8Array, offset: number, length: number, pos: number) {
  let read = 0;
  while (read < length) {
    const res = await fh.read(buf, offset + read, length - read, pos + read);
    if (res.bytesRead <= 0) {
      throw new ServiceError("CORRUPT_STORE", "Unexpected end of ZIP archive while reading");
    }
    read += res.bytesRead;
  }
}

export async function computeFileSha256(
  filePath: string,
  signal?: AbortSignal,
): Promise<{ sha256: string; bytes: bigint }> {
  const fh = await fs.promises.open(filePath, "r");
  const buf = Buffer.allocUnsafe(ZIP_CHUNK_SIZE);
  const sha = createHash("sha256");
  let bytes = 0n;
  try {
    for (;;) {
      checkAbort(signal);
      const { bytesRead } = await fh.read(buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      sha.update(buf.subarray(0, bytesRead));
      bytes += BigInt(bytesRead);
    }
    return { sha256: sha.digest("hex"), bytes };
  } finally {
    await fh.close();
  }
}

/**
 * Pure Node 24 streaming PKWARE APPNOTE §§4.3-4.5 ZIP / ZIP64 writer.
 * - Spills Central Directory headers to a temp file on disk so peak RSS stays strictly < 32 MiB
 *   even for 65,536+ entries and > 5 GiB payloads.
 * - Computes CRC32 (via native `zlib.crc32`) and SHA-256 in a single streaming pass with 256 KiB buffers.
 * - Uses exact BigInt ZIP64 triggers at >= 0xFFFF entries or >= 0xFFFFFFFFn size/offset.
 * - Writes to an adjacent unique temp file, fsyncs, and publishes atomically without overwriting.
 */
export class Zip64Writer {
  private readonly outputPath: string;
  private readonly tempOutPath: string;
  private readonly tempCdPath: string;
  private readonly overwrite: boolean;
  private readonly signal?: AbortSignal;

  private outFh: fs.promises.FileHandle | null;
  private cdFh: fs.promises.FileHandle | null;
  private readonly ioBuf = Buffer.allocUnsafe(ZIP_CHUNK_SIZE);
  private readonly outBuf = Buffer.allocUnsafe(ZIP_CHUNK_SIZE);
  private outBufLen = 0;
  private outFileOffset = 0n;
  private readonly cdBuf = Buffer.allocUnsafe(CD_SPILL_BUFFER_SIZE);
  private cdBufLen = 0;
  private cdFileOffset = 0n;
  private readonly headerScratch = Buffer.allocUnsafe(2048);
  private readonly cdNameScratch = Buffer.allocUnsafe(2048);

  private offset = 0n;
  private entryCount = 0n;
  private cdBytes = 0n;
  private uncompressedBytes = 0n;
  private usedZip64Entry = false;
  private finalized = false;
  private aborted = false;

  private constructor(
    outputPath: string,
    tempOutPath: string,
    tempCdPath: string,
    outFh: fs.promises.FileHandle,
    cdFh: fs.promises.FileHandle,
    overwrite: boolean,
    signal?: AbortSignal,
  ) {
    this.outputPath = outputPath;
    this.tempOutPath = tempOutPath;
    this.tempCdPath = tempCdPath;
    this.outFh = outFh;
    this.cdFh = cdFh;
    this.overwrite = overwrite;
    this.signal = signal;
  }

  static async create(
    outputPath: string,
    options: { tempDir?: string; signal?: AbortSignal; overwrite?: boolean } = {},
  ): Promise<Zip64Writer> {
    checkAbort(options.signal);
    const resolvedOut = path.resolve(outputPath);
    const outDir = path.dirname(resolvedOut);
    await fs.promises.mkdir(outDir, { recursive: true });
    if (!options.overwrite && fs.existsSync(resolvedOut)) {
      throw new ServiceError("INVALID_REQUEST", `Archive destination already exists: ${path.basename(resolvedOut)}`, {
        fileProblem: "exists",
        file: path.basename(resolvedOut),
      });
    }
    const id = randomUUID();
    const tempOutPath = path.join(outDir, `.adept-zip-${id}.tmp`);
    const cdDir = options.tempDir ? path.resolve(options.tempDir) : outDir;
    await fs.promises.mkdir(cdDir, { recursive: true });
    const tempCdPath = path.join(cdDir, `.adept-cd-${id}.tmp`);

    let outFh: fs.promises.FileHandle | null = null;
    let cdFh: fs.promises.FileHandle | null = null;
    try {
      outFh = await fs.promises.open(tempOutPath, "wx+", 0o600);
      cdFh = await fs.promises.open(tempCdPath, "wx+", 0o600);
      return new Zip64Writer(
        resolvedOut,
        tempOutPath,
        tempCdPath,
        outFh,
        cdFh,
        Boolean(options.overwrite),
        options.signal,
      );
    } catch (err) {
      await outFh?.close().catch(() => {});
      await cdFh?.close().catch(() => {});
      await fs.promises.rm(tempOutPath, { force: true }).catch(() => {});
      await fs.promises.rm(tempCdPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  private assertActive() {
    if (this.finalized || this.aborted || !this.outFh || !this.cdFh) {
      throw new ServiceError("SERVICE_ERROR", "Zip64Writer is already closed");
    }
    checkAbort(this.signal);
  }

  private async appendOutBytes(data: Uint8Array, byteOffset = 0, byteLength = data.length) {
    if (!this.outFh) throw new ServiceError("SERVICE_ERROR", "Output temp file closed");
    if (byteLength === 0) return;
    if (byteLength > this.outBuf.length) {
      await this.flushOutBuffer();
      const slice =
        byteOffset === 0 && byteLength === data.length ? data : data.subarray(byteOffset, byteOffset + byteLength);
      await writeFull(this.outFh, slice, 0, slice.length, toSafeOffset(this.outFileOffset, "out-write"));
      this.outFileOffset += BigInt(byteLength);
      this.offset = this.outFileOffset;
      return;
    }
    if (this.outBufLen + byteLength > this.outBuf.length) {
      await this.flushOutBuffer();
    }
    this.outBuf.set(
      byteOffset === 0 && byteLength === data.length ? data : data.subarray(byteOffset, byteOffset + byteLength),
      this.outBufLen,
    );
    this.outBufLen += byteLength;
    this.offset = this.outFileOffset + BigInt(this.outBufLen);
  }

  private async flushOutBuffer() {
    if (this.outBufLen === 0 || !this.outFh) return;
    await writeFull(this.outFh, this.outBuf, 0, this.outBufLen, toSafeOffset(this.outFileOffset, "out-flush"));
    this.outFileOffset += BigInt(this.outBufLen);
    this.outBufLen = 0;
    this.offset = this.outFileOffset;
  }

  private async appendCdBytes(data: Uint8Array, byteOffset = 0, byteLength = data.length) {
    if (!this.cdFh) throw new ServiceError("SERVICE_ERROR", "CD temp file closed");
    if (byteLength > this.cdBuf.length) {
      await this.flushCdBuffer();
      const slice =
        byteOffset === 0 && byteLength === data.length ? data : data.subarray(byteOffset, byteOffset + byteLength);
      await writeFull(this.cdFh, slice, 0, slice.length, toSafeOffset(this.cdFileOffset, "cd-write"));
      this.cdFileOffset += BigInt(byteLength);
      return;
    }
    if (this.cdBufLen + byteLength > this.cdBuf.length) {
      await this.flushCdBuffer();
    }
    this.cdBuf.set(
      byteOffset === 0 && byteLength === data.length ? data : data.subarray(byteOffset, byteOffset + byteLength),
      this.cdBufLen,
    );
    this.cdBufLen += byteLength;
  }

  private async flushCdBuffer() {
    if (this.cdBufLen === 0 || !this.cdFh) return;
    await writeFull(this.cdFh, this.cdBuf, 0, this.cdBufLen, toSafeOffset(this.cdFileOffset, "cd-flush"));
    this.cdFileOffset += BigInt(this.cdBufLen);
    this.cdBufLen = 0;
  }

  private async writeCdfh(
    nameBuf: Uint8Array,
    method: ZipCompressionMethod,
    dosTime: number,
    dosDate: number,
    crc32: number,
    compressedSize: bigint,
    uncompressedSize: bigint,
    lfhOffset: bigint,
    unixMode: number,
    useZip64Lfh: boolean,
  ) {
    const needCdUncomp = uncompressedSize >= UINT32_MAX;
    const needCdComp = compressedSize >= UINT32_MAX;
    const needCdOffset = lfhOffset >= UINT32_MAX;
    const cdZip64DataLen = (needCdUncomp ? 8 : 0) + (needCdComp ? 8 : 0) + (needCdOffset ? 8 : 0);
    const cdExtraLen = cdZip64DataLen > 0 ? 4 + cdZip64DataLen : 0;
    if (cdZip64DataLen > 0) this.usedZip64Entry = true;

    const externalAttr = ((0o100000 | (unixMode & 0o777)) << 16) >>> 0;
    const versionNeeded = useZip64Lfh || cdZip64DataLen > 0 ? 45 : 20;
    const totalLen = 46 + nameBuf.length + cdExtraLen;
    const cdfh = totalLen <= this.headerScratch.length ? this.headerScratch : Buffer.allocUnsafe(totalLen);

    cdfh.writeUInt32LE(SIG_CDFH, 0);
    cdfh.writeUInt16LE((3 << 8) | 45, 4);
    cdfh.writeUInt16LE(versionNeeded, 6);
    cdfh.writeUInt16LE(FLAG_UTF8, 8);
    cdfh.writeUInt16LE(method, 10);
    cdfh.writeUInt16LE(dosTime, 12);
    cdfh.writeUInt16LE(dosDate, 14);
    cdfh.writeUInt32LE(crc32 >>> 0, 16);
    cdfh.writeUInt32LE(needCdComp ? 0xffffffff : Number(compressedSize), 20);
    cdfh.writeUInt32LE(needCdUncomp ? 0xffffffff : Number(uncompressedSize), 24);
    cdfh.writeUInt16LE(nameBuf.length, 28);
    cdfh.writeUInt16LE(cdExtraLen, 30);
    cdfh.writeUInt16LE(0, 32);
    cdfh.writeUInt16LE(0, 34);
    cdfh.writeUInt16LE(0, 36);
    cdfh.writeUInt32LE(externalAttr, 38);
    cdfh.writeUInt32LE(needCdOffset ? 0xffffffff : Number(lfhOffset), 42);
    cdfh.set(nameBuf, 46);
    if (cdZip64DataLen > 0) {
      let exOff = 46 + nameBuf.length;
      cdfh.writeUInt16LE(EXTRA_ZIP64_ID, exOff);
      cdfh.writeUInt16LE(cdZip64DataLen, exOff + 2);
      exOff += 4;
      if (needCdUncomp) {
        cdfh.writeBigUInt64LE(uncompressedSize, exOff);
        exOff += 8;
      }
      if (needCdComp) {
        cdfh.writeBigUInt64LE(compressedSize, exOff);
        exOff += 8;
      }
      if (needCdOffset) {
        cdfh.writeBigUInt64LE(lfhOffset, exOff);
      }
    }

    await this.appendCdBytes(cdfh, 0, totalLen);
    this.entryCount += 1n;
    this.cdBytes += BigInt(totalLen);
    this.uncompressedBytes += uncompressedSize;
  }

  async addBuffer(
    name: string,
    data: Uint8Array,
    options: { method?: ZipCompressionMethod; unixMode?: number; mtime?: Date } = {},
  ): Promise<ZipWriteEntryResult> {
    this.assertActive();
    const { normalized, isDirectory } = validateArchiveEntryPath(name);
    if (isDirectory) {
      throw new ServiceError("INVALID_REQUEST", `Zip64Writer expects regular file entries, got directory: ${name}`);
    }
    // Fast buffered single-write path for in-memory buffers (avoids per-entry syscalls & generator allocations).
    const isMimetype = normalized === "mimetype" && this.entryCount === 0n;
    const method: ZipCompressionMethod = isMimetype
      ? ZIP_METHOD_STORE
      : (options.method ?? classifyCompressionMethod(normalized, data));
    const uncompressedSize = BigInt(data.length);
    const payload = method === ZIP_METHOD_DEFLATE ? zlib.deflateRawSync(data, { level: 6 }) : data;
    const compressedSize = BigInt(payload.length);
    const crc = zlib.crc32(data) >>> 0;
    const shaHex = oneShotHash("sha256", data, "hex");
    const { dosTime, dosDate } = encodeDosDateTime(options.mtime ?? new Date());
    const nameByteLen = Buffer.byteLength(normalized, "utf8");
    const lfhOffset = this.offset;
    const lfhLen = 30 + nameByteLen;
    const lfhBuf = lfhLen <= this.headerScratch.length ? this.headerScratch : Buffer.allocUnsafe(lfhLen);

    lfhBuf.writeUInt32LE(SIG_LFH, 0);
    lfhBuf.writeUInt16LE(20, 4);
    lfhBuf.writeUInt16LE(FLAG_UTF8, 6);
    lfhBuf.writeUInt16LE(method, 8);
    lfhBuf.writeUInt16LE(dosTime, 10);
    lfhBuf.writeUInt16LE(dosDate, 12);
    lfhBuf.writeUInt32LE(crc, 14);
    lfhBuf.writeUInt32LE(Number(compressedSize), 18);
    lfhBuf.writeUInt32LE(Number(uncompressedSize), 22);
    lfhBuf.writeUInt16LE(nameByteLen, 26);
    lfhBuf.writeUInt16LE(0, 28);
    lfhBuf.write(normalized, 30, nameByteLen, "utf8");
    const nameSlice = lfhBuf.subarray(30, 30 + nameByteLen);

    await this.appendOutBytes(lfhBuf, 0, lfhLen);
    if (payload.length > 0) {
      await this.appendOutBytes(payload, 0, payload.length);
    }

    // Write CDFH using a separate slice copy only if headerScratch is shared.
    const nameForCd = lfhBuf === this.headerScratch ? this.cdNameScratch.subarray(0, nameByteLen) : nameSlice;
    if (lfhBuf === this.headerScratch) {
      if (nameByteLen > this.cdNameScratch.length) {
        const tmpName = Buffer.from(normalized, "utf8");
        await this.writeCdfh(
          tmpName,
          method,
          dosTime,
          dosDate,
          crc,
          compressedSize,
          uncompressedSize,
          lfhOffset,
          options.unixMode ?? 0o644,
          false,
        );
      } else {
        this.cdNameScratch.set(nameSlice, 0);
        await this.writeCdfh(
          nameForCd,
          method,
          dosTime,
          dosDate,
          crc,
          compressedSize,
          uncompressedSize,
          lfhOffset,
          options.unixMode ?? 0o644,
          false,
        );
      }
    } else {
      await this.writeCdfh(
        nameSlice,
        method,
        dosTime,
        dosDate,
        crc,
        compressedSize,
        uncompressedSize,
        lfhOffset,
        options.unixMode ?? 0o644,
        false,
      );
    }

    return {
      name: normalized,
      method,
      crc32: crc,
      sha256: shaHex,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: lfhOffset,
    };
  }

  async addFile(
    name: string,
    filePath: string,
    options: {
      method?: ZipCompressionMethod;
      maxBytes?: bigint;
      unixMode?: number;
      mtime?: Date;
      expectedSha256?: string;
      onProgress?: (deltaBytes: number) => void;
    } = {},
  ): Promise<ZipWriteEntryResult> {
    this.assertActive();
    const lstat = await fs.promises.lstat(filePath);
    if (lstat.isSymbolicLink() || !lstat.isFile()) {
      throw new ServiceError("PROJECT_HAS_LINK", `Refusing to archive non-regular file: ${name}`);
    }
    const actualSize = BigInt(lstat.size);
    const limitSize = options.maxBytes !== undefined && options.maxBytes < actualSize ? options.maxBytes : actualSize;

    // Fast buffered path for small files <= 64 KiB (eliminates per-file seek-back syscalls).
    if (limitSize <= 65536n) {
      const len = Number(limitSize);
      const data = len === 0 ? Buffer.alloc(0) : Buffer.allocUnsafe(len);
      if (len > 0) {
        const inFh = await fs.promises.open(filePath, "r");
        try {
          await readFull(inFh, data, 0, len, 0);
        } finally {
          await inFh.close();
        }
      }
      const res = await this.addBuffer(name, data, {
        method: options.method ?? (len === 0 ? ZIP_METHOD_STORE : undefined),
        unixMode: options.unixMode ?? lstat.mode & 0o777,
        mtime: options.mtime ?? lstat.mtime,
      });
      if (options.expectedSha256 && res.sha256 !== options.expectedSha256) {
        throw new ServiceError("CORRUPT_STORE", `SHA-256 mismatch while archiving ${name}`, {
          expected: options.expectedSha256,
          actual: res.sha256,
        });
      }
      if (len > 0) options.onProgress?.(len);
      return res;
    }

    const inFh = await fs.promises.open(filePath, "r");
    try {
      let method = options.method;
      if (method === undefined) {
        if (limitSize === 0n) {
          method = ZIP_METHOD_STORE;
        } else {
          const sampleLen = Number(limitSize < BigInt(SAMPLE_PROBE_BYTES) ? limitSize : BigInt(SAMPLE_PROBE_BYTES));
          const sampleBuf = Buffer.allocUnsafe(sampleLen);
          const { bytesRead } = await inFh.read(sampleBuf, 0, sampleLen, 0);
          method = classifyCompressionMethod(name, sampleBuf.subarray(0, bytesRead));
        }
      }

      const ioBuf = this.ioBuf;
      const signal = this.signal;
      async function* fileChunks(): AsyncGenerator<Uint8Array> {
        let remaining = limitSize;
        let pos = 0n;
        while (remaining > 0n) {
          checkAbort(signal);
          const want = Number(remaining < BigInt(ioBuf.length) ? remaining : BigInt(ioBuf.length));
          const { bytesRead } = await inFh.read(ioBuf, 0, want, toSafeOffset(pos, "source-read"));
          if (bytesRead === 0) break;
          pos += BigInt(bytesRead);
          remaining -= BigInt(bytesRead);
          yield ioBuf.subarray(0, bytesRead);
        }
      }

      return await this.addStream(name, fileChunks(), {
        method,
        knownSize: limitSize,
        unixMode: options.unixMode ?? lstat.mode & 0o777,
        mtime: options.mtime ?? lstat.mtime,
        expectedSha256: options.expectedSha256,
        onProgress: options.onProgress,
      });
    } finally {
      await inFh.close();
    }
  }

  async addStream(
    name: string,
    iterable: AsyncIterable<Uint8Array>,
    options: {
      method?: ZipCompressionMethod;
      knownSize?: bigint;
      unixMode?: number;
      mtime?: Date;
      expectedSha256?: string;
      onProgress?: (deltaBytes: number) => void;
    } = {},
  ): Promise<ZipWriteEntryResult> {
    this.assertActive();
    const { normalized, isDirectory } = validateArchiveEntryPath(name);
    if (isDirectory) {
      throw new ServiceError("INVALID_REQUEST", `Zip64Writer expects regular file entries, got directory: ${name}`);
    }
    const nameBuf = Buffer.from(normalized, "utf8");
    const isMimetype = normalized === "mimetype" && this.entryCount === 0n;
    const method: ZipCompressionMethod = isMimetype ? ZIP_METHOD_STORE : (options.method ?? ZIP_METHOD_DEFLATE);
    const useZip64Lfh =
      !isMimetype && (options.knownSize === undefined || options.knownSize >= ZIP64_PRE_RESERVE_THRESHOLD);
    if (useZip64Lfh) this.usedZip64Entry = true;

    // Flush buffered output before streaming direct writes + seek-back LFH patching.
    await this.flushOutBuffer();

    const { dosTime, dosDate } = encodeDosDateTime(options.mtime ?? new Date());
    const lfhOffset = this.offset;
    const extraLen = useZip64Lfh ? 20 : 0;
    const lfhLen = 30 + nameBuf.length + extraLen;
    const lfhBuf = lfhLen <= this.headerScratch.length ? this.headerScratch : Buffer.allocUnsafe(lfhLen);

    lfhBuf.writeUInt32LE(SIG_LFH, 0);
    lfhBuf.writeUInt16LE(useZip64Lfh ? 45 : 20, 4);
    lfhBuf.writeUInt16LE(FLAG_UTF8, 6);
    lfhBuf.writeUInt16LE(method, 8);
    lfhBuf.writeUInt16LE(dosTime, 10);
    lfhBuf.writeUInt16LE(dosDate, 12);
    lfhBuf.writeUInt32LE(0, 14); // crc32 patched after stream
    lfhBuf.writeUInt32LE(useZip64Lfh ? 0xffffffff : 0, 18); // compSize patched
    lfhBuf.writeUInt32LE(useZip64Lfh ? 0xffffffff : 0, 22); // uncompSize patched
    lfhBuf.writeUInt16LE(nameBuf.length, 26);
    lfhBuf.writeUInt16LE(extraLen, 28);
    lfhBuf.set(nameBuf, 30);
    if (useZip64Lfh) {
      const exOff = 30 + nameBuf.length;
      lfhBuf.writeUInt16LE(EXTRA_ZIP64_ID, exOff);
      lfhBuf.writeUInt16LE(16, exOff + 2);
      lfhBuf.writeBigUInt64LE(0n, exOff + 4);
      lfhBuf.writeBigUInt64LE(0n, exOff + 12);
    }

    const outFh = this.outFh!;
    await writeFull(outFh, lfhBuf, 0, lfhLen, toSafeOffset(this.offset, "lfh-write"));
    this.offset += BigInt(lfhLen);
    this.outFileOffset = this.offset;

    let crc = 0;
    const sha = createHash("sha256");
    let uncompressedSize = 0n;
    let compressedSize = 0n;

    if (method === ZIP_METHOD_STORE) {
      for await (const chunk of iterable) {
        checkAbort(this.signal);
        if (chunk.length === 0) continue;
        crc = zlib.crc32(chunk, crc);
        sha.update(chunk);
        await writeFull(outFh, chunk, 0, chunk.length, toSafeOffset(this.offset, "store-write"));
        const len = BigInt(chunk.length);
        this.offset += len;
        uncompressedSize += len;
        compressedSize += len;
        if (!useZip64Lfh && uncompressedSize >= UINT32_MAX) {
          throw new ServiceError(
            "RESOURCE_LIMIT_EXCEEDED",
            `Entry ${normalized} exceeded 32-bit size without ZIP64 LFH`,
          );
        }
        options.onProgress?.(chunk.length);
      }
    } else {
      const deflate = zlib.createDeflateRaw({ level: 6, chunkSize: 16 * 1024 });
      let sinkError: unknown = null;
      const sink = new Writable({
        highWaterMark: 32 * 1024,
        write: (compChunk: Buffer, _encoding, callback) => {
          writeFull(outFh, compChunk, 0, compChunk.length, toSafeOffset(this.offset, "deflate-write"))
            .then(() => {
              const len = BigInt(compChunk.length);
              this.offset += len;
              compressedSize += len;
              callback();
            })
            .catch(err => {
              sinkError = err;
              callback(err as Error);
            });
        },
      });
      const { promise: donePromise, resolve: resolveDone, reject: rejectDone } = Promise.withResolvers<void>();
      const onDoneErr = (err: unknown) => {
        sinkError = sinkError ?? err;
        rejectDone(err);
      };
      deflate.once("error", onDoneErr);
      sink.once("error", onDoneErr);
      sink.once("finish", () => resolveDone());
      sink.once("close", () => resolveDone());
      // Prevent unhandled rejection if sink/deflate errors asynchronously before await donePromise.
      donePromise.catch(() => {});
      deflate.pipe(sink);

      try {
        for await (const chunk of iterable) {
          checkAbort(this.signal);
          if (sinkError) throw sinkError;
          if (chunk.length === 0) continue;
          crc = zlib.crc32(chunk, crc);
          sha.update(chunk);
          uncompressedSize += BigInt(chunk.length);
          if (!useZip64Lfh && uncompressedSize >= UINT32_MAX) {
            throw new ServiceError(
              "RESOURCE_LIMIT_EXCEEDED",
              `Entry ${normalized} exceeded 32-bit size without ZIP64 LFH`,
            );
          }
          // Wait for zlib to consume the chunk in-place (zero Buffer.from copies, strict 1-chunk backpressure).
          await new Promise<void>((resolve, reject) => {
            let cbDone = false;
            let needDrain = false;
            let drained = false;
            const maybeResolve = () => {
              if (cbDone && (!needDrain || drained)) {
                cleanup();
                resolve();
              }
            };
            const onDrain = () => {
              drained = true;
              maybeResolve();
            };
            const onError = (err: unknown) => {
              cleanup();
              reject(err);
            };
            const onClose = () => {
              cleanup();
              if (sinkError) reject(sinkError);
              else resolve();
            };
            const onAbort = () => {
              cleanup();
              reject(new ServiceError("CANCEL_BLOCKED", "Transfer operation was cancelled", { cancelled: true }));
            };
            const cleanup = () => {
              deflate.off("drain", onDrain);
              deflate.off("error", onError);
              deflate.off("close", onClose);
              sink.off("error", onError);
              sink.off("close", onClose);
              this.signal?.removeEventListener("abort", onAbort);
            };
            deflate.once("error", onError);
            deflate.once("close", onClose);
            sink.once("error", onError);
            sink.once("close", onClose);
            this.signal?.addEventListener("abort", onAbort, { once: true });
            const ok = deflate.write(chunk, err => {
              if (err) {
                cleanup();
                reject(err);
                return;
              }
              cbDone = true;
              maybeResolve();
            });
            if (!ok) {
              needDrain = true;
              deflate.once("drain", onDrain);
            }
          });
          options.onProgress?.(chunk.length);
        }
        deflate.end();
        await donePromise;
      } catch (err) {
        deflate.unpipe(sink);
        deflate.destroy();
        sink.destroy();
        resolveDone();
        await donePromise.catch(() => {});
        throw err;
      }
    }

    if (!useZip64Lfh && (compressedSize >= UINT32_MAX || uncompressedSize >= UINT32_MAX)) {
      throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", `Entry ${normalized} overflowed 32-bit LFH bounds`);
    }

    const shaHex = sha.digest("hex");
    if (options.expectedSha256 && shaHex !== options.expectedSha256) {
      throw new ServiceError("CORRUPT_STORE", `SHA-256 mismatch while archiving ${normalized}`, {
        expected: options.expectedSha256,
        actual: shaHex,
      });
    }

    // Patch LFH CRC32 and sizes in place, and synchronize outFileOffset.
    this.outFileOffset = this.offset;
    if (useZip64Lfh) {
      this.headerScratch.writeUInt32LE(crc >>> 0, 0);
      await writeFull(outFh, this.headerScratch, 0, 4, toSafeOffset(lfhOffset + 14n, "lfh-crc-patch"));
      this.headerScratch.writeBigUInt64LE(uncompressedSize, 0);
      this.headerScratch.writeBigUInt64LE(compressedSize, 8);
      await writeFull(
        outFh,
        this.headerScratch,
        0,
        16,
        toSafeOffset(lfhOffset + 30n + BigInt(nameBuf.length) + 4n, "lfh-zip64-patch"),
      );
    } else {
      this.headerScratch.writeUInt32LE(crc >>> 0, 0);
      this.headerScratch.writeUInt32LE(Number(compressedSize), 4);
      this.headerScratch.writeUInt32LE(Number(uncompressedSize), 8);
      await writeFull(outFh, this.headerScratch, 0, 12, toSafeOffset(lfhOffset + 14n, "lfh-patch"));
    }

    await this.writeCdfh(
      nameBuf,
      method,
      dosTime,
      dosDate,
      crc >>> 0,
      compressedSize,
      uncompressedSize,
      lfhOffset,
      options.unixMode ?? 0o644,
      useZip64Lfh,
    );

    return {
      name: normalized,
      method,
      crc32: crc >>> 0,
      sha256: shaHex,
      compressedSize,
      uncompressedSize,
      localHeaderOffset: lfhOffset,
    };
  }

  async finalize(): Promise<ZipFinalizeResult> {
    this.assertActive();
    this.finalized = true;
    const outFh = this.outFh!;
    const cdFh = this.cdFh!;
    try {
      await this.flushOutBuffer();
      await this.flushCdBuffer();
      const cdOffset = this.offset;

      // Stream Central Directory from temp file to archive tail using fixed 256 KiB buffer.
      let cdReadPos = 0n;
      while (cdReadPos < this.cdBytes) {
        checkAbort(this.signal);
        const remaining = this.cdBytes - cdReadPos;
        const want = Number(remaining < BigInt(this.ioBuf.length) ? remaining : BigInt(this.ioBuf.length));
        const { bytesRead } = await cdFh.read(this.ioBuf, 0, want, toSafeOffset(cdReadPos, "cd-copy-read"));
        if (bytesRead === 0) throw new Error("Unexpected EOF in Central Directory spill file");
        await writeFull(outFh, this.ioBuf, 0, bytesRead, toSafeOffset(this.offset, "cd-copy-write"));
        cdReadPos += BigInt(bytesRead);
        this.offset += BigInt(bytesRead);
      }

      const needsZip64Eocd =
        this.entryCount >= BigInt(UINT16_MAX) ||
        this.cdBytes >= UINT32_MAX ||
        cdOffset >= UINT32_MAX ||
        this.usedZip64Entry;

      if (needsZip64Eocd) {
        const zip64EocdOffset = this.offset;
        const z64 = Buffer.alloc(56 + 20);
        // ZIP64 End of Central Directory Record (56 bytes)
        z64.writeUInt32LE(SIG_ZIP64_EOCD, 0);
        z64.writeBigUInt64LE(44n, 4);
        z64.writeUInt16LE((3 << 8) | 45, 12);
        z64.writeUInt16LE(45, 14);
        z64.writeUInt32LE(0, 16);
        z64.writeUInt32LE(0, 20);
        z64.writeBigUInt64LE(this.entryCount, 24);
        z64.writeBigUInt64LE(this.entryCount, 32);
        z64.writeBigUInt64LE(this.cdBytes, 40);
        z64.writeBigUInt64LE(cdOffset, 48);

        // ZIP64 End of Central Directory Locator (20 bytes)
        z64.writeUInt32LE(SIG_ZIP64_LOC, 56);
        z64.writeUInt32LE(0, 60);
        z64.writeBigUInt64LE(zip64EocdOffset, 64);
        z64.writeUInt32LE(1, 72);

        await writeFull(outFh, z64, 0, z64.length, toSafeOffset(this.offset, "zip64-eocd"));
        this.offset += BigInt(z64.length);
      }

      // Standard End of Central Directory Record (22 bytes)
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(SIG_EOCD, 0);
      eocd.writeUInt16LE(0, 4);
      eocd.writeUInt16LE(0, 6);
      eocd.writeUInt16LE(this.entryCount >= BigInt(UINT16_MAX) ? UINT16_MAX : Number(this.entryCount), 8);
      eocd.writeUInt16LE(this.entryCount >= BigInt(UINT16_MAX) ? UINT16_MAX : Number(this.entryCount), 10);
      eocd.writeUInt32LE(this.cdBytes >= UINT32_MAX ? 0xffffffff : Number(this.cdBytes), 12);
      eocd.writeUInt32LE(cdOffset >= UINT32_MAX ? 0xffffffff : Number(cdOffset), 16);
      eocd.writeUInt16LE(0, 20);

      await writeFull(outFh, eocd, 0, eocd.length, toSafeOffset(this.offset, "eocd"));
      this.offset += BigInt(eocd.length);

      await outFh.sync();
      await outFh.close();
      this.outFh = null;
      await cdFh.close();
      this.cdFh = null;
      await fs.promises.rm(this.tempCdPath, { force: true });

      // Atomic publish without overwriting existing destination (unless explicit overwrite for staging).
      if (this.overwrite) {
        await fs.promises.rename(this.tempOutPath, this.outputPath);
      } else {
        try {
          await fs.promises.link(this.tempOutPath, this.outputPath);
        } catch (err) {
          const code = (err as NodeJS.ErrnoException).code;
          if (code === "EEXIST") {
            throw new ServiceError(
              "INVALID_REQUEST",
              `Archive destination already exists: ${path.basename(this.outputPath)}`,
              { fileProblem: "exists", file: path.basename(this.outputPath) },
            );
          }
          // Fallback for filesystems without hard links (e.g. exFAT) while strictly refusing overwrite.
          try {
            await fs.promises.copyFile(this.tempOutPath, this.outputPath, fs.constants.COPYFILE_EXCL);
          } catch (copyErr) {
            if ((copyErr as NodeJS.ErrnoException).code === "EEXIST") {
              throw new ServiceError(
                "INVALID_REQUEST",
                `Archive destination already exists: ${path.basename(this.outputPath)}`,
                { fileProblem: "exists", file: path.basename(this.outputPath) },
              );
            }
            throw copyErr;
          }
        }
        await fs.promises.rm(this.tempOutPath, { force: true });
      }
      syncDir(path.dirname(this.outputPath));

      return {
        outputPath: this.outputPath,
        archiveBytes: this.offset,
        entryCount: this.entryCount,
        uncompressedBytes: this.uncompressedBytes,
        usesZip64: needsZip64Eocd,
      };
    } catch (err) {
      await this.cleanupOnFailure();
      throw err;
    }
  }

  async abort(): Promise<void> {
    if (this.aborted) return;
    this.aborted = true;
    await this.cleanupOnFailure();
  }

  private async cleanupOnFailure() {
    await this.outFh?.close().catch(() => {});
    this.outFh = null;
    await this.cdFh?.close().catch(() => {});
    this.cdFh = null;
    await fs.promises.rm(this.tempOutPath, { force: true }).catch(() => {});
    await fs.promises.rm(this.tempCdPath, { force: true }).catch(() => {});
  }
}

function parseZip64ExtraField(
  extra: Buffer,
  needUncomp: boolean,
  needComp: boolean,
  needOffset: boolean,
  needDisk: boolean,
): { uncompressedSize?: bigint; compressedSize?: bigint; localHeaderOffset?: bigint; diskStart?: number } {
  let pos = 0;
  while (pos + 4 <= extra.length) {
    const headerId = extra.readUInt16LE(pos);
    const dataSize = extra.readUInt16LE(pos + 2);
    pos += 4;
    if (pos + dataSize > extra.length) {
      throw new ServiceError("CORRUPT_STORE", "Truncated ZIP extra field");
    }
    if (headerId === EXTRA_ZIP64_ID) {
      let cur = pos;
      const end = pos + dataSize;
      const out: {
        uncompressedSize?: bigint;
        compressedSize?: bigint;
        localHeaderOffset?: bigint;
        diskStart?: number;
      } = {};
      if (needUncomp) {
        if (cur + 8 > end) throw new ServiceError("CORRUPT_STORE", "Truncated ZIP64 uncompressed size extra field");
        out.uncompressedSize = extra.readBigUInt64LE(cur);
        cur += 8;
      }
      if (needComp) {
        if (cur + 8 > end) throw new ServiceError("CORRUPT_STORE", "Truncated ZIP64 compressed size extra field");
        out.compressedSize = extra.readBigUInt64LE(cur);
        cur += 8;
      }
      if (needOffset) {
        if (cur + 8 > end) throw new ServiceError("CORRUPT_STORE", "Truncated ZIP64 offset extra field");
        out.localHeaderOffset = extra.readBigUInt64LE(cur);
        cur += 8;
      }
      if (needDisk) {
        if (cur + 4 > end) throw new ServiceError("CORRUPT_STORE", "Truncated ZIP64 disk number extra field");
        out.diskStart = extra.readUInt32LE(cur);
      }
      return out;
    }
    pos += dataSize;
  }
  if (needUncomp || needComp || needOffset || needDisk) {
    throw new ServiceError("CORRUPT_STORE", "Missing required ZIP64 extended information extra field");
  }
  return {};
}

function assertEntrySecurityAttributes(entry: ZipEntryMeta) {
  if (entry.flags & FLAG_ENCRYPTED || entry.flags & FLAG_STRONG_ENCRYPTED) {
    throw new ServiceError("CORRUPT_STORE", `Encrypted ZIP entries are not supported: ${entry.name}`);
  }
  // Check Unix mode bits if created on Unix (versionMadeBy >> 8 === 3) or if upper 16 bits carry POSIX mode.
  const hostOs = entry.versionMadeBy >> 8;
  const unixMode = (entry.externalAttr >>> 16) & 0o170000;
  if (hostOs === 3 || unixMode !== 0) {
    if (unixMode === 0o120000) {
      throw new ServiceError("PROJECT_HAS_LINK", `Archive contains forbidden symbolic link: ${entry.name}`);
    }
    if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
      throw new ServiceError("CORRUPT_STORE", `Archive contains forbidden special file type: ${entry.name}`);
    }
    if (unixMode === 0o040000 && !entry.isDirectory) {
      throw new ServiceError("CORRUPT_STORE", `Archive entry has directory mode without trailing slash: ${entry.name}`);
    }
  }
  // DOS attributes (lower 16 bits): reject reparse point (0x0400) and volume label (0x0008).
  const dosAttr = entry.externalAttr & 0xffff;
  if (dosAttr & 0x0400) {
    throw new ServiceError("PROJECT_HAS_LINK", `Archive contains forbidden Windows reparse point: ${entry.name}`);
  }
  if (dosAttr & 0x0008) {
    throw new ServiceError("CORRUPT_STORE", `Archive contains forbidden volume label entry: ${entry.name}`);
  }
}

/**
 * Offset-based streaming ZIP / ZIP64 reader (PKWARE APPNOTE §§4.3-4.5).
 * - Seeks EOCD & ZIP64 EOCD directly via `FileHandle` without loading the archive into memory.
 * - Preflights all Central Directory entries in bounded memory using typed arrays to detect overlapping
 *   byte ranges, duplicates, NFC/case collisions, file/dir conflicts, symlinks, path traversal, and zip bombs.
 * - Streams entry payloads in 256 KiB chunks with strict decompressed-byte & CRC32/SHA-256 verification.
 */
export class Zip64Reader {
  private readonly fh: fs.promises.FileHandle;
  private readonly limits: Required<ZipLimits>;
  readonly fileSize: bigint;
  readonly entryCount: bigint;
  readonly cdOffset: bigint;
  readonly cdSize: bigint;
  readonly usesZip64: boolean;
  private closed = false;

  private constructor(
    fh: fs.promises.FileHandle,
    fileSize: bigint,
    entryCount: bigint,
    cdOffset: bigint,
    cdSize: bigint,
    usesZip64: boolean,
    limits: Required<ZipLimits>,
  ) {
    this.fh = fh;
    this.fileSize = fileSize;
    this.entryCount = entryCount;
    this.cdOffset = cdOffset;
    this.cdSize = cdSize;
    this.usesZip64 = usesZip64;
    this.limits = limits;
  }

  static async open(
    filePath: string,
    options: { limits?: ZipLimits; signal?: AbortSignal } = {},
  ): Promise<Zip64Reader> {
    checkAbort(options.signal);
    const limits: Required<ZipLimits> = { ...DEFAULT_ZIP_LIMITS, ...options.limits };
    const fh = await fs.promises.open(filePath, "r");
    try {
      const stat = await fh.stat();
      if (!stat.isFile()) {
        throw new ServiceError("CORRUPT_STORE", "Archive path is not a regular file");
      }
      const fileSize = BigInt(stat.size);
      if (fileSize < 22n) {
        throw new ServiceError("CORRUPT_STORE", "File is too small to be a valid ZIP archive");
      }

      // Scan tail for EOCD (max 22 + 65535 = 65557 bytes).
      const tailSize = Number(fileSize < 65557n ? fileSize : 65557n);
      const tailStart = fileSize - BigInt(tailSize);
      const tailBuf = Buffer.allocUnsafe(tailSize);
      await readFull(fh, tailBuf, 0, tailSize, toSafeOffset(tailStart, "eocd-tail"));

      let eocdRel = -1;
      for (let i = tailSize - 22; i >= 0; i--) {
        if (tailBuf.readUInt32LE(i) === SIG_EOCD) {
          const commentLen = tailBuf.readUInt16LE(i + 20);
          if (i + 22 + commentLen === tailSize) {
            eocdRel = i;
            break;
          }
        }
      }
      if (eocdRel < 0) {
        throw new ServiceError("CORRUPT_STORE", "ZIP End of Central Directory record not found");
      }

      const eocdOffset = tailStart + BigInt(eocdRel);
      const diskNum = tailBuf.readUInt16LE(eocdRel + 4);
      const cdStartDisk = tailBuf.readUInt16LE(eocdRel + 6);
      const entriesOnDisk16 = tailBuf.readUInt16LE(eocdRel + 8);
      const entriesTotal16 = tailBuf.readUInt16LE(eocdRel + 10);
      const cdSize32 = tailBuf.readUInt32LE(eocdRel + 12);
      const cdOffset32 = tailBuf.readUInt32LE(eocdRel + 16);

      if (diskNum !== 0 && diskNum !== UINT16_MAX) {
        throw new ServiceError("CORRUPT_STORE", "Multi-volume ZIP archives are not supported");
      }
      if (cdStartDisk !== 0 && cdStartDisk !== UINT16_MAX) {
        throw new ServiceError("CORRUPT_STORE", "Multi-volume ZIP archives are not supported");
      }

      const hasSentinels =
        diskNum === UINT16_MAX ||
        cdStartDisk === UINT16_MAX ||
        entriesOnDisk16 === UINT16_MAX ||
        entriesTotal16 === UINT16_MAX ||
        cdSize32 === 0xffffffff ||
        cdOffset32 === 0xffffffff;

      let entryCount = BigInt(entriesTotal16);
      let cdSize = BigInt(cdSize32);
      let cdOffset = BigInt(cdOffset32);
      let usesZip64 = false;
      let cdUpperBound = eocdOffset;

      // Check for ZIP64 EOCD Locator immediately preceding EOCD.
      let hasZip64Locator = false;
      let zip64EocdOffset = 0n;
      if (eocdOffset >= 20n) {
        const locBuf = Buffer.allocUnsafe(20);
        await readFull(fh, locBuf, 0, 20, toSafeOffset(eocdOffset - 20n, "zip64-loc"));
        if (locBuf.readUInt32LE(0) === SIG_ZIP64_LOC) {
          const locDisk = locBuf.readUInt32LE(4);
          zip64EocdOffset = locBuf.readBigUInt64LE(8);
          const totalDisks = locBuf.readUInt32LE(16);
          if (locDisk !== 0 || totalDisks !== 1) {
            throw new ServiceError("CORRUPT_STORE", "Multi-volume ZIP64 archives are not supported");
          }
          hasZip64Locator = true;
        }
      }

      if (hasSentinels && !hasZip64Locator) {
        throw new ServiceError("CORRUPT_STORE", "ZIP64 sentinel present without ZIP64 EOCD locator");
      }

      if (hasZip64Locator) {
        usesZip64 = true;
        if (zip64EocdOffset + 56n > eocdOffset - 20n) {
          throw new ServiceError("CORRUPT_STORE", "ZIP64 EOCD offset out of bounds");
        }
        const z64Buf = Buffer.allocUnsafe(56);
        await readFull(fh, z64Buf, 0, 56, toSafeOffset(zip64EocdOffset, "zip64-eocd"));
        if (z64Buf.readUInt32LE(0) !== SIG_ZIP64_EOCD) {
          throw new ServiceError("CORRUPT_STORE", "Invalid ZIP64 EOCD signature");
        }
        const recordSize = z64Buf.readBigUInt64LE(4);
        if (recordSize < 44n || zip64EocdOffset + 12n + recordSize > eocdOffset - 20n) {
          throw new ServiceError("CORRUPT_STORE", "Invalid ZIP64 EOCD record size");
        }
        const zDisk = z64Buf.readUInt32LE(16);
        const zCdDisk = z64Buf.readUInt32LE(20);
        const zEntriesOnDisk = z64Buf.readBigUInt64LE(24);
        const zEntriesTotal = z64Buf.readBigUInt64LE(32);
        const zCdSize = z64Buf.readBigUInt64LE(40);
        const zCdOffset = z64Buf.readBigUInt64LE(48);

        if (zDisk !== 0 || zCdDisk !== 0 || zEntriesOnDisk !== zEntriesTotal) {
          throw new ServiceError("CORRUPT_STORE", "Multi-volume or mismatched ZIP64 EOCD counters");
        }
        // Cross-check non-sentinel 16/32-bit EOCD fields against ZIP64 EOCD.
        if (entriesTotal16 !== UINT16_MAX && BigInt(entriesTotal16) !== zEntriesTotal) {
          throw new ServiceError("CORRUPT_STORE", "EOCD entry count disagrees with ZIP64 EOCD");
        }
        if (cdSize32 !== 0xffffffff && BigInt(cdSize32) !== zCdSize) {
          throw new ServiceError("CORRUPT_STORE", "EOCD central directory size disagrees with ZIP64 EOCD");
        }
        if (cdOffset32 !== 0xffffffff && BigInt(cdOffset32) !== zCdOffset) {
          throw new ServiceError("CORRUPT_STORE", "EOCD central directory offset disagrees with ZIP64 EOCD");
        }
        entryCount = zEntriesTotal;
        cdSize = zCdSize;
        cdOffset = zCdOffset;
        cdUpperBound = zip64EocdOffset;
      } else {
        if (entriesOnDisk16 !== entriesTotal16) {
          throw new ServiceError("CORRUPT_STORE", "Mismatched EOCD entry counts");
        }
      }

      if (entryCount > BigInt(limits.maxEntries)) {
        throw new ServiceError(
          "RESOURCE_LIMIT_EXCEEDED",
          `Archive entry count (${entryCount}) exceeds limit (${limits.maxEntries})`,
        );
      }
      if (cdOffset + cdSize > cdUpperBound) {
        throw new ServiceError("CORRUPT_STORE", "ZIP Central Directory extends past EOCD");
      }

      return new Zip64Reader(fh, fileSize, entryCount, cdOffset, cdSize, usesZip64, limits);
    } catch (err) {
      await fh.close().catch(() => {});
      throw err;
    }
  }

  private assertOpen() {
    if (this.closed) throw new ServiceError("SERVICE_ERROR", "Zip64Reader is already closed");
  }

  /**
   * Streams Central Directory entries one by one using a fixed 256 KiB sliding read window.
   * Never loads the full Central Directory into memory.
   */
  async *entries(options: { signal?: AbortSignal } = {}): AsyncGenerator<ZipEntryMeta> {
    this.assertOpen();
    const buf = Buffer.allocUnsafe(ZIP_CHUNK_SIZE);
    let filePos = this.cdOffset;
    const cdEnd = this.cdOffset + this.cdSize;
    let bufStart = 0;
    let bufEnd = 0;
    let yielded = 0n;

    const ensureBytes = async (needed: number) => {
      if (bufEnd - bufStart >= needed) return;
      if (needed > buf.length) {
        throw new ServiceError("CORRUPT_STORE", "ZIP Central Directory entry header exceeds maximum buffer size");
      }
      const leftover = bufEnd - bufStart;
      if (leftover > 0 && bufStart > 0) {
        buf.copy(buf, 0, bufStart, bufEnd);
      }
      bufStart = 0;
      bufEnd = leftover;
      while (bufEnd < needed && filePos < cdEnd) {
        checkAbort(options.signal);
        const rem = cdEnd - filePos;
        const space = buf.length - bufEnd;
        const want = Number(rem < BigInt(space) ? rem : BigInt(space));
        const { bytesRead } = await this.fh.read(buf, bufEnd, want, toSafeOffset(filePos, "cd-read"));
        if (bytesRead === 0) break;
        bufEnd += bytesRead;
        filePos += BigInt(bytesRead);
      }
      if (bufEnd - bufStart < needed) {
        throw new ServiceError("CORRUPT_STORE", "Truncated ZIP Central Directory entry");
      }
    };

    while (yielded < this.entryCount) {
      checkAbort(options.signal);
      await ensureBytes(46);
      const off = bufStart;
      if (buf.readUInt32LE(off) !== SIG_CDFH) {
        throw new ServiceError("CORRUPT_STORE", "Invalid ZIP Central Directory File Header signature");
      }
      const versionMadeBy = buf.readUInt16LE(off + 4);
      const flags = buf.readUInt16LE(off + 8);
      const methodRaw = buf.readUInt16LE(off + 10);
      const dosTime = buf.readUInt16LE(off + 12);
      const dosDate = buf.readUInt16LE(off + 14);
      const crc32 = buf.readUInt32LE(off + 16);
      const compSize32 = buf.readUInt32LE(off + 20);
      const uncompSize32 = buf.readUInt32LE(off + 24);
      const nameLen = buf.readUInt16LE(off + 28);
      const extraLen = buf.readUInt16LE(off + 30);
      const commentLen = buf.readUInt16LE(off + 32);
      const diskStart16 = buf.readUInt16LE(off + 34);
      const externalAttr = buf.readUInt32LE(off + 38);
      const lfhOffset32 = buf.readUInt32LE(off + 42);

      const totalRecLen = 46 + nameLen + extraLen + commentLen;
      await ensureBytes(totalRecLen);

      if (methodRaw !== ZIP_METHOD_STORE && methodRaw !== ZIP_METHOD_DEFLATE) {
        throw new ServiceError("CORRUPT_STORE", `Unsupported ZIP compression method: ${methodRaw}`);
      }

      const nameSlice = buf.subarray(bufStart + 46, bufStart + 46 + nameLen);
      let rawName: string;
      try {
        rawName = UTF8_DECODER.decode(nameSlice);
      } catch {
        throw new ServiceError("CORRUPT_STORE", "Archive entry name is not valid UTF-8");
      }
      const { normalized, isDirectory } = validateArchiveEntryPath(rawName, this.limits);

      const extraSlice = buf.subarray(bufStart + 46 + nameLen, bufStart + 46 + nameLen + extraLen);
      const needUncomp = uncompSize32 === 0xffffffff;
      const needComp = compSize32 === 0xffffffff;
      const needOffset = lfhOffset32 === 0xffffffff;
      const needDisk = diskStart16 === UINT16_MAX;

      let uncompressedSize = BigInt(uncompSize32);
      let compressedSize = BigInt(compSize32);
      let localHeaderOffset = BigInt(lfhOffset32);
      let diskStart = diskStart16;

      if (needUncomp || needComp || needOffset || needDisk) {
        const z64 = parseZip64ExtraField(extraSlice, needUncomp, needComp, needOffset, needDisk);
        if (needUncomp) uncompressedSize = z64.uncompressedSize!;
        if (needComp) compressedSize = z64.compressedSize!;
        if (needOffset) localHeaderOffset = z64.localHeaderOffset!;
        if (needDisk) diskStart = z64.diskStart!;
      }

      if (diskStart !== 0) {
        throw new ServiceError("CORRUPT_STORE", "Multi-volume ZIP entry is not supported");
      }

      bufStart += totalRecLen;
      yielded += 1n;

      const entry: ZipEntryMeta = {
        name: normalized,
        method: methodRaw,
        flags,
        crc32,
        compressedSize,
        uncompressedSize,
        localHeaderOffset,
        externalAttr,
        versionMadeBy,
        isDirectory,
        dosTime,
        dosDate,
      };
      yield entry;
    }

    if (filePos !== cdEnd || bufStart !== bufEnd) {
      throw new ServiceError("CORRUPT_STORE", "ZIP Central Directory contains trailing unreferenced bytes");
    }
  }

  /**
   * Full structural and security preflight over the Central Directory (Doc 51 §5.3).
   * Rejects overlapping ranges, duplicate paths, Unicode NFC/case collisions, file/dir conflicts,
   * symlinks/special files, unsafe paths, encryption, and zip-bomb / quota violations in bounded RAM.
   */
  async preflight(options: { signal?: AbortSignal } = {}): Promise<ZipPreflightResult> {
    this.assertOpen();
    const count = Number(this.entryCount);
    const starts = new BigUint64Array(count);
    const ends = new BigUint64Array(count);
    const fileHashHi = new BigUint64Array(count);
    const fileHashLo = new BigUint64Array(count);
    const isDirFlags = new Uint8Array(count);
    // Unique parent directory hashes (typically << entryCount); checked via binary search against sorted file hashes.
    const dirSeen = new Set<string>();
    const dirHiList: bigint[] = [];
    const dirLoList: bigint[] = [];

    const controlNames = new Set(["mimetype", "README.md", "manifest.json", "inventory.ndjson", "checksums.sha256"]);
    const controlEntries = new Map<string, ZipEntryMeta>();

    let totalCompressedBytes = 0n;
    let totalUncompressedBytes = 0n;
    let mimetypeFirst = false;
    let mimetypeMethod = -1;
    let idx = 0;

    // Stream directly over the sliding 256 KiB Central Directory buffer (avoids async generator overhead on 65k+ entries).
    const buf = Buffer.allocUnsafe(ZIP_CHUNK_SIZE);
    let filePos = this.cdOffset;
    const cdEnd = this.cdOffset + this.cdSize;
    let bufStart = 0;
    let bufEnd = 0;

    const ensureBytes = async (needed: number) => {
      if (bufEnd - bufStart >= needed) return;
      if (needed > buf.length) {
        throw new ServiceError("CORRUPT_STORE", "ZIP Central Directory entry header exceeds maximum buffer size");
      }
      const leftover = bufEnd - bufStart;
      if (leftover > 0 && bufStart > 0) buf.copy(buf, 0, bufStart, bufEnd);
      bufStart = 0;
      bufEnd = leftover;
      while (bufEnd < needed && filePos < cdEnd) {
        checkAbort(options.signal);
        const rem = cdEnd - filePos;
        const space = buf.length - bufEnd;
        const want = Number(rem < BigInt(space) ? rem : BigInt(space));
        const { bytesRead } = await this.fh.read(buf, bufEnd, want, toSafeOffset(filePos, "cd-preflight-read"));
        if (bytesRead === 0) break;
        bufEnd += bytesRead;
        filePos += BigInt(bytesRead);
      }
      if (bufEnd - bufStart < needed) {
        throw new ServiceError("CORRUPT_STORE", "Truncated ZIP Central Directory entry");
      }
    };

    const recordDir = (dirPath: string) => {
      const [dhi, dlo] = hash128NormalizedPath(dirPath);
      const k = `${dhi.toString(16)}:${dlo.toString(16)}`;
      if (!dirSeen.has(k)) {
        dirSeen.add(k);
        dirHiList.push(dhi);
        dirLoList.push(dlo);
      }
    };

    while (idx < count) {
      if ((idx & 1023) === 0) checkAbort(options.signal);
      await ensureBytes(46);
      const off = bufStart;
      if (buf.readUInt32LE(off) !== SIG_CDFH) {
        throw new ServiceError("CORRUPT_STORE", "Invalid ZIP Central Directory File Header signature");
      }
      const versionMadeBy = buf.readUInt16LE(off + 4);
      const flags = buf.readUInt16LE(off + 8);
      const methodRaw = buf.readUInt16LE(off + 10);
      const dosTime = buf.readUInt16LE(off + 12);
      const dosDate = buf.readUInt16LE(off + 14);
      const crc32 = buf.readUInt32LE(off + 16);
      const compSize32 = buf.readUInt32LE(off + 20);
      const uncompSize32 = buf.readUInt32LE(off + 24);
      const nameLen = buf.readUInt16LE(off + 28);
      const extraLen = buf.readUInt16LE(off + 30);
      const commentLen = buf.readUInt16LE(off + 32);
      const diskStart16 = buf.readUInt16LE(off + 34);
      const externalAttr = buf.readUInt32LE(off + 38);
      const lfhOffset32 = buf.readUInt32LE(off + 42);

      const totalRecLen = 46 + nameLen + extraLen + commentLen;
      await ensureBytes(totalRecLen);

      if (methodRaw !== ZIP_METHOD_STORE && methodRaw !== ZIP_METHOD_DEFLATE) {
        throw new ServiceError("CORRUPT_STORE", `Unsupported ZIP compression method: ${methodRaw}`);
      }

      const nameSlice = buf.subarray(bufStart + 46, bufStart + 46 + nameLen);
      let rawName: string;
      try {
        rawName = UTF8_DECODER.decode(nameSlice);
      } catch {
        throw new ServiceError("CORRUPT_STORE", "Archive entry name is not valid UTF-8");
      }
      const { normalized, isDirectory } = validateArchiveEntryPath(rawName, this.limits);

      const extraSlice = buf.subarray(bufStart + 46 + nameLen, bufStart + 46 + nameLen + extraLen);
      const needUncomp = uncompSize32 === 0xffffffff;
      const needComp = compSize32 === 0xffffffff;
      const needOffset = lfhOffset32 === 0xffffffff;
      const needDisk = diskStart16 === UINT16_MAX;

      let uncompressedSize = BigInt(uncompSize32);
      let compressedSize = BigInt(compSize32);
      let localHeaderOffset = BigInt(lfhOffset32);
      let diskStart = diskStart16;

      if (needUncomp || needComp || needOffset || needDisk) {
        const z64 = parseZip64ExtraField(extraSlice, needUncomp, needComp, needOffset, needDisk);
        if (needUncomp) uncompressedSize = z64.uncompressedSize!;
        if (needComp) compressedSize = z64.compressedSize!;
        if (needOffset) localHeaderOffset = z64.localHeaderOffset!;
        if (needDisk) diskStart = z64.diskStart!;
      }
      if (diskStart !== 0) {
        throw new ServiceError("CORRUPT_STORE", "Multi-volume ZIP entry is not supported");
      }

      bufStart += totalRecLen;

      // Validate flags, symlinks, special files, and directory sizing.
      if (flags & FLAG_ENCRYPTED || flags & FLAG_STRONG_ENCRYPTED) {
        throw new ServiceError("CORRUPT_STORE", `Encrypted ZIP entries are not supported: ${normalized}`);
      }
      const hostOs = versionMadeBy >> 8;
      const unixMode = (externalAttr >>> 16) & 0o170000;
      if (hostOs === 3 || unixMode !== 0) {
        if (unixMode === 0o120000) {
          throw new ServiceError("PROJECT_HAS_LINK", `Archive contains forbidden symbolic link: ${normalized}`);
        }
        if (unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
          throw new ServiceError("CORRUPT_STORE", `Archive contains forbidden special file type: ${normalized}`);
        }
        if (unixMode === 0o040000 && !isDirectory) {
          throw new ServiceError(
            "CORRUPT_STORE",
            `Archive entry has directory mode without trailing slash: ${normalized}`,
          );
        }
      }
      const dosAttr = externalAttr & 0xffff;
      if (dosAttr & 0x0400) {
        throw new ServiceError("PROJECT_HAS_LINK", `Archive contains forbidden Windows reparse point: ${normalized}`);
      }
      if (dosAttr & 0x0008) {
        throw new ServiceError("CORRUPT_STORE", `Archive contains forbidden volume label entry: ${normalized}`);
      }
      if (isDirectory && uncompressedSize !== 0n) {
        throw new ServiceError("CORRUPT_STORE", `Directory entry must have zero size: ${normalized}`);
      }

      if (idx === 0 && normalized === "mimetype" && !isDirectory) {
        mimetypeFirst = true;
        mimetypeMethod = methodRaw;
      }

      if (controlNames.has(normalized) && !isDirectory) {
        controlEntries.set(normalized, {
          name: normalized,
          method: methodRaw,
          flags,
          crc32,
          compressedSize,
          uncompressedSize,
          localHeaderOffset,
          externalAttr,
          versionMadeBy,
          isDirectory,
          dosTime,
          dosDate,
        });
      }

      const minDataEnd = localHeaderOffset + 30n + BigInt(nameLen) + compressedSize;
      if (minDataEnd > this.cdOffset) {
        throw new ServiceError("CORRUPT_STORE", `Archive entry payload extends into Central Directory: ${normalized}`);
      }

      totalCompressedBytes += compressedSize;
      totalUncompressedBytes += uncompressedSize;
      if (totalUncompressedBytes > this.limits.maxTotalUncompressedBytes) {
        throw new ServiceError(
          "RESOURCE_LIMIT_EXCEEDED",
          `Archive uncompressed size (${totalUncompressedBytes}) exceeds budget (${this.limits.maxTotalUncompressedBytes})`,
        );
      }
      if (
        uncompressedSize > this.limits.ratioThresholdBytes &&
        methodRaw === ZIP_METHOD_DEFLATE &&
        (compressedSize === 0n || uncompressedSize > compressedSize * BigInt(this.limits.maxCompressionRatio))
      ) {
        throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", `Suspicious compression ratio on large entry: ${normalized}`);
      }

      starts[idx] = localHeaderOffset;
      ends[idx] = minDataEnd;
      isDirFlags[idx] = isDirectory ? 1 : 0;

      const [hi, lo] = hash128NormalizedPath(normalized);
      fileHashHi[idx] = hi;
      fileHashLo[idx] = lo;

      if (isDirectory) {
        recordDir(normalized);
      }
      let slash = normalized.indexOf("/");
      while (slash !== -1) {
        recordDir(normalized.slice(0, slash));
        slash = normalized.indexOf("/", slash + 1);
      }

      idx++;
    }

    if (filePos !== cdEnd || bufStart !== bufEnd) {
      throw new ServiceError("CORRUPT_STORE", "ZIP Central Directory contains trailing unreferenced bytes");
    }

    if (count > 0) {
      const order = new Int32Array(count);
      for (let i = 0; i < count; i++) order[i] = i;
      order.sort((a, b) => {
        if (fileHashHi[a] !== fileHashHi[b]) return fileHashHi[a] < fileHashHi[b] ? -1 : 1;
        if (fileHashLo[a] !== fileHashLo[b]) return fileHashLo[a] < fileHashLo[b] ? -1 : 1;
        return 0;
      });
      // Reject duplicate / Unicode NFC / case-insensitive path collisions.
      for (let i = 1; i < count; i++) {
        const prev = order[i - 1];
        const curr = order[i];
        if (fileHashHi[prev] === fileHashHi[curr] && fileHashLo[prev] === fileHashLo[curr]) {
          throw new ServiceError("CORRUPT_STORE", "Archive contains duplicate or NFC/case-colliding entry paths");
        }
      }
      // Binary-search each unique directory hash against sorted file entries to reject file/dir conflicts.
      for (let d = 0; d < dirHiList.length; d++) {
        const targetHi = dirHiList[d];
        const targetLo = dirLoList[d];
        let lo = 0;
        let hi = count - 1;
        while (lo <= hi) {
          const mid = (lo + hi) >>> 1;
          const mIdx = order[mid];
          const mHi = fileHashHi[mIdx];
          const mLo = fileHashLo[mIdx];
          if (mHi === targetHi && mLo === targetLo) {
            if (isDirFlags[mIdx] === 0) {
              throw new ServiceError("CORRUPT_STORE", "Archive has file/directory path conflict");
            }
            break;
          }
          if (mHi < targetHi || (mHi === targetHi && mLo < targetLo)) lo = mid + 1;
          else hi = mid - 1;
        }
      }

      // Check overlapping local entry byte ranges via sorted start offsets.
      if (count > 1) {
        for (let i = 0; i < count; i++) order[i] = i;
        order.sort((a, b) => {
          if (starts[a] !== starts[b]) return starts[a] < starts[b] ? -1 : 1;
          if (ends[a] !== ends[b]) return ends[a] < ends[b] ? -1 : 1;
          return 0;
        });
        for (let i = 1; i < count; i++) {
          const prev = order[i - 1];
          const curr = order[i];
          if (ends[prev] > starts[curr]) {
            throw new ServiceError("CORRUPT_STORE", "Archive contains overlapping ZIP entry byte ranges");
          }
        }
      }
    }

    dirSeen.clear();

    // Check manifest.json size limit early.
    const manifestEntry = controlEntries.get("manifest.json");
    if (manifestEntry && manifestEntry.uncompressedSize > BigInt(this.limits.maxManifestBytes)) {
      throw new ServiceError(
        "RESOURCE_LIMIT_EXCEEDED",
        `manifest.json exceeds maximum allowed size (${this.limits.maxManifestBytes} bytes)`,
      );
    }

    return {
      entryCount: this.entryCount,
      totalCompressedBytes,
      totalUncompressedBytes,
      usesZip64: this.usesZip64,
      cdOffset: this.cdOffset,
      cdSize: this.cdSize,
      mimetypeFirst,
      mimetypeMethod,
      controlEntries,
    };
  }

  async findEntry(name: string, options: { signal?: AbortSignal } = {}): Promise<ZipEntryMeta | null> {
    this.assertOpen();
    for await (const entry of this.entries(options)) {
      if (entry.name === name && !entry.isDirectory) return entry;
    }
    return null;
  }

  private async verifyLocalHeader(entry: ZipEntryMeta): Promise<{ dataOffset: bigint; hasZip64Lfh: boolean }> {
    const lfhFixed = Buffer.allocUnsafe(30);
    await readFull(this.fh, lfhFixed, 0, 30, toSafeOffset(entry.localHeaderOffset, "lfh-read"));
    if (lfhFixed.readUInt32LE(0) !== SIG_LFH) {
      throw new ServiceError("CORRUPT_STORE", `Invalid Local File Header signature for ${entry.name}`);
    }
    const flags = lfhFixed.readUInt16LE(6);
    const method = lfhFixed.readUInt16LE(8);
    const crc32 = lfhFixed.readUInt32LE(14);
    const compSize32 = lfhFixed.readUInt32LE(18);
    const uncompSize32 = lfhFixed.readUInt32LE(22);
    const nameLen = lfhFixed.readUInt16LE(26);
    const extraLen = lfhFixed.readUInt16LE(28);

    if (flags & FLAG_ENCRYPTED || flags & FLAG_STRONG_ENCRYPTED) {
      throw new ServiceError("CORRUPT_STORE", `Encrypted entry not supported: ${entry.name}`);
    }
    if (method !== entry.method) {
      throw new ServiceError("CORRUPT_STORE", `Local/Central header compression method mismatch for ${entry.name}`);
    }

    const varLen = nameLen + extraLen;
    const varBuf = Buffer.allocUnsafe(varLen);
    if (varLen > 0) {
      await readFull(this.fh, varBuf, 0, varLen, toSafeOffset(entry.localHeaderOffset + 30n, "lfh-var-read"));
    }
    const lfhName = UTF8_DECODER.decode(varBuf.subarray(0, nameLen));
    const expectedRawName = entry.isDirectory ? `${entry.name}/` : entry.name;
    if (lfhName !== expectedRawName) {
      throw new ServiceError("CORRUPT_STORE", `Local/Central header filename mismatch for ${entry.name}`);
    }

    const extraSlice = varBuf.subarray(nameLen, nameLen + extraLen);
    let hasZip64Lfh = false;
    // Detect if LFH contains ZIP64 extra field (relevant for 64-bit Data Descriptor verification).
    {
      let pos = 0;
      while (pos + 4 <= extraSlice.length) {
        const id = extraSlice.readUInt16LE(pos);
        const sz = extraSlice.readUInt16LE(pos + 2);
        if (id === EXTRA_ZIP64_ID) {
          hasZip64Lfh = true;
          break;
        }
        pos += 4 + sz;
      }
    }

    const hasDd = (flags & FLAG_DATA_DESCRIPTOR) !== 0;
    if (!hasDd) {
      if (crc32 !== entry.crc32) {
        throw new ServiceError("CORRUPT_STORE", `Local/Central header CRC32 mismatch for ${entry.name}`);
      }
      let lfhComp = BigInt(compSize32);
      let lfhUncomp = BigInt(uncompSize32);
      if (compSize32 === 0xffffffff || uncompSize32 === 0xffffffff) {
        const z64 = parseZip64ExtraField(
          extraSlice,
          uncompSize32 === 0xffffffff,
          compSize32 === 0xffffffff,
          false,
          false,
        );
        if (uncompSize32 === 0xffffffff) lfhUncomp = z64.uncompressedSize!;
        if (compSize32 === 0xffffffff) lfhComp = z64.compressedSize!;
      }
      if (lfhComp !== entry.compressedSize || lfhUncomp !== entry.uncompressedSize) {
        throw new ServiceError("CORRUPT_STORE", `Local/Central header size mismatch for ${entry.name}`);
      }
    }

    const dataOffset = entry.localHeaderOffset + 30n + BigInt(varLen);
    if (dataOffset + entry.compressedSize > this.cdOffset) {
      throw new ServiceError("CORRUPT_STORE", `Local entry payload overflows into Central Directory: ${entry.name}`);
    }
    return { dataOffset, hasZip64Lfh };
  }

  private async verifyDataDescriptor(entry: ZipEntryMeta, ddOffset: bigint, isZip64: boolean): Promise<bigint> {
    const needLen = isZip64 ? 24 : 16;
    if (ddOffset + BigInt(needLen - 4) > this.cdOffset) {
      throw new ServiceError("CORRUPT_STORE", `Truncated Data Descriptor for ${entry.name}`);
    }
    const maxRead = Number(this.cdOffset - ddOffset < BigInt(needLen) ? this.cdOffset - ddOffset : BigInt(needLen));
    const buf = Buffer.allocUnsafe(maxRead);
    await readFull(this.fh, buf, 0, maxRead, toSafeOffset(ddOffset, "dd-read"));
    let off = 0;
    if (buf.length >= 4 && buf.readUInt32LE(0) === SIG_DD) {
      off = 4;
    }
    if (isZip64) {
      if (off + 20 > buf.length)
        throw new ServiceError("CORRUPT_STORE", `Truncated ZIP64 Data Descriptor: ${entry.name}`);
      const ddCrc = buf.readUInt32LE(off);
      const ddComp = buf.readBigUInt64LE(off + 4);
      const ddUncomp = buf.readBigUInt64LE(off + 12);
      if (ddCrc !== entry.crc32 || ddComp !== entry.compressedSize || ddUncomp !== entry.uncompressedSize) {
        throw new ServiceError("CORRUPT_STORE", `ZIP64 Data Descriptor mismatch for ${entry.name}`);
      }
      return BigInt(off + 20);
    } else {
      if (off + 12 > buf.length) throw new ServiceError("CORRUPT_STORE", `Truncated Data Descriptor: ${entry.name}`);
      const ddCrc = buf.readUInt32LE(off);
      const ddComp = BigInt(buf.readUInt32LE(off + 4));
      const ddUncomp = BigInt(buf.readUInt32LE(off + 8));
      if (ddCrc !== entry.crc32 || ddComp !== entry.compressedSize || ddUncomp !== entry.uncompressedSize) {
        throw new ServiceError("CORRUPT_STORE", `Data Descriptor mismatch for ${entry.name}`);
      }
      return BigInt(off + 12);
    }
  }

  /**
   * Reads a small bounded entry completely into memory after verifying LFH, byte count, and CRC32.
   */
  async readEntryBuffer(
    entry: ZipEntryMeta,
    maxBytes: number = PROJECT_ARCHIVE_MAX_MANIFEST_BYTES,
  ): Promise<{ data: Buffer; crc32: number; sha256: string }> {
    this.assertOpen();
    if (entry.uncompressedSize > BigInt(maxBytes)) {
      throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", `Entry ${entry.name} exceeds read limit (${maxBytes} bytes)`);
    }
    const chunks: Buffer[] = [];
    const res = await this.streamEntry(
      entry,
      chunk => {
        chunks.push(Buffer.from(chunk));
      },
      { maxTotalRemaining: BigInt(maxBytes) },
    );
    return {
      data: Buffer.concat(chunks, Number(res.uncompressedSize)),
      crc32: res.crc32,
      sha256: res.sha256,
    };
  }

  /**
   * Streams an entry's decompressed bytes in bounded 256 KiB chunks while strictly enforcing
   * declared uncompressed size, remaining extraction budget, CRC32, and SHA-256.
   */
  async streamEntry(
    entry: ZipEntryMeta,
    onChunk: (chunk: Uint8Array) => void | Promise<void>,
    options: { signal?: AbortSignal; maxTotalRemaining?: bigint } = {},
  ): Promise<{
    crc32: number;
    sha256: string;
    uncompressedSize: bigint;
    compressedSize: bigint;
    actualLocalEnd: bigint;
  }> {
    this.assertOpen();
    checkAbort(options.signal);
    assertEntrySecurityAttributes(entry);

    const { dataOffset, hasZip64Lfh } = await this.verifyLocalHeader(entry);
    const maxBudget =
      options.maxTotalRemaining !== undefined && options.maxTotalRemaining < entry.uncompressedSize
        ? options.maxTotalRemaining
        : entry.uncompressedSize;
    if (options.maxTotalRemaining !== undefined && entry.uncompressedSize > options.maxTotalRemaining) {
      throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", `Entry ${entry.name} exceeds remaining extraction budget`);
    }

    let crc = 0;
    const sha = createHash("sha256");
    let actualUncompressed = 0n;
    const ioBuf = Buffer.allocUnsafe(ZIP_CHUNK_SIZE);

    if (entry.method === ZIP_METHOD_STORE) {
      if (entry.compressedSize !== entry.uncompressedSize) {
        throw new ServiceError("CORRUPT_STORE", `Stored entry size mismatch for ${entry.name}`);
      }
      let remaining = entry.compressedSize;
      let pos = dataOffset;
      while (remaining > 0n) {
        checkAbort(options.signal);
        const want = Number(remaining < BigInt(ioBuf.length) ? remaining : BigInt(ioBuf.length));
        await readFull(this.fh, ioBuf, 0, want, toSafeOffset(pos, "store-read"));
        const slice = ioBuf.subarray(0, want);
        actualUncompressed += BigInt(want);
        if (actualUncompressed > maxBudget) {
          throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", `Decompressed output exceeded budget for ${entry.name}`);
        }
        crc = zlib.crc32(slice, crc);
        sha.update(slice);
        await onChunk(slice);
        pos += BigInt(want);
        remaining -= BigInt(want);
      }
    } else {
      // chunkSize < 4096 uses Node's pooled Buffer slab instead of unpooled ArrayBuffers,
      // preventing 64 MiB external-memory buildup on high-ratio Deflate streams.
      const inflate = zlib.createInflateRaw({ chunkSize: 2 * 1024 });
      let streamError: unknown = null;
      let pendingAsync = 0;
      let ended = false;
      const { promise: donePromise, resolve: finishResolve, reject: finishReject } = Promise.withResolvers<void>();
      // Prevent unhandled rejection if inflate fails asynchronously before await donePromise.
      donePromise.catch(() => {});

      const failStream = (err: unknown) => {
        if (streamError) return;
        streamError =
          err instanceof ServiceError
            ? err
            : new ServiceError("CORRUPT_STORE", `Corrupt Deflate stream for ${entry.name}: ${(err as Error).message}`);
        inflate.destroy();
        finishReject(streamError);
      };

      inflate.on("error", failStream);
      inflate.once("close", () => {
        if (!streamError) finishResolve();
      });
      inflate.on("data", (outChunk: Buffer) => {
        if (streamError) return;
        actualUncompressed += BigInt(outChunk.length);
        if (actualUncompressed > maxBudget) {
          failStream(
            new ServiceError(
              "RESOURCE_LIMIT_EXCEEDED",
              `Decompressed stream exceeded declared size/budget for ${entry.name}`,
            ),
          );
          return;
        }
        crc = zlib.crc32(outChunk, crc);
        sha.update(outChunk);
        try {
          const res = onChunk(outChunk);
          if (res && typeof (res as Promise<void>).then === "function") {
            pendingAsync++;
            inflate.pause();
            (res as Promise<void>).then(
              () => {
                pendingAsync--;
                if (!streamError) {
                  if (pendingAsync === 0) inflate.resume();
                  if (ended && pendingAsync === 0) finishResolve?.();
                }
              },
              err => {
                pendingAsync--;
                failStream(err);
              },
            );
          }
        } catch (err) {
          failStream(err);
        }
      });
      inflate.once("end", () => {
        ended = true;
        if (!streamError && pendingAsync === 0) finishResolve?.();
      });

      try {
        let remaining = entry.compressedSize;
        let pos = dataOffset;
        const INFLATE_SLICE = 2 * 1024;
        while (remaining > 0n) {
          checkAbort(options.signal);
          if (streamError) throw streamError;
          const want = Number(remaining < BigInt(ioBuf.length) ? remaining : BigInt(ioBuf.length));
          await readFull(this.fh, ioBuf, 0, want, toSafeOffset(pos, "deflate-read"));
          pos += BigInt(want);
          remaining -= BigInt(want);
          for (let off = 0; off < want; off += INFLATE_SLICE) {
            checkAbort(options.signal);
            if (streamError) throw streamError;
            const slice = ioBuf.subarray(off, Math.min(off + INFLATE_SLICE, want));
            await new Promise<void>((resolve, reject) => {
              let cbDone = false;
              let needDrain = false;
              let drained = false;
              const maybeResolve = () => {
                if (cbDone && (!needDrain || drained)) {
                  cleanup();
                  resolve();
                }
              };
              const onDrain = () => {
                drained = true;
                maybeResolve();
              };
              const onError = (err: unknown) => {
                cleanup();
                reject(err);
              };
              const onClose = () => {
                cleanup();
                if (streamError) reject(streamError);
                else resolve();
              };
              const onAbort = () => {
                cleanup();
                reject(new ServiceError("CANCEL_BLOCKED", "Transfer operation was cancelled", { cancelled: true }));
              };
              const cleanup = () => {
                inflate.off("drain", onDrain);
                inflate.off("error", onError);
                inflate.off("close", onClose);
                options.signal?.removeEventListener("abort", onAbort);
              };
              inflate.once("error", onError);
              inflate.once("close", onClose);
              options.signal?.addEventListener("abort", onAbort, { once: true });
              const ok = inflate.write(slice, err => {
                if (err) {
                  cleanup();
                  reject(err);
                  return;
                }
                cbDone = true;
                maybeResolve();
              });
              if (!ok) {
                needDrain = true;
                inflate.once("drain", onDrain);
              }
            });
          }
        }
        inflate.end();
        await donePromise;
      } catch (err) {
        inflate.destroy();
        finishResolve();
        await donePromise.catch(() => {});
        throw streamError ?? err;
      }
    }

    if (actualUncompressed !== entry.uncompressedSize) {
      throw new ServiceError(
        "CORRUPT_STORE",
        `Decompressed byte count mismatch for ${entry.name}: expected ${entry.uncompressedSize}, got ${actualUncompressed}`,
      );
    }
    const finalCrc = crc >>> 0;
    if (finalCrc !== entry.crc32) {
      throw new ServiceError(
        "CORRUPT_STORE",
        `CRC32 checksum mismatch for ${entry.name}: expected ${entry.crc32.toString(16)}, got ${finalCrc.toString(16)}`,
      );
    }

    let ddBytes = 0n;
    if ((entry.flags & FLAG_DATA_DESCRIPTOR) !== 0) {
      const isZip64Dd = hasZip64Lfh || entry.compressedSize >= UINT32_MAX || entry.uncompressedSize >= UINT32_MAX;
      ddBytes = await this.verifyDataDescriptor(entry, dataOffset + entry.compressedSize, isZip64Dd);
    }

    const actualLocalEnd = dataOffset + entry.compressedSize + ddBytes;
    if (actualLocalEnd > this.cdOffset) {
      throw new ServiceError("CORRUPT_STORE", `Local entry record extends into Central Directory: ${entry.name}`);
    }

    return {
      crc32: finalCrc,
      sha256: sha.digest("hex"),
      uncompressedSize: actualUncompressed,
      compressedSize: entry.compressedSize,
      actualLocalEnd,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.fh.close();
  }
}

export { PROJECT_ARCHIVE_MIMETYPE };
