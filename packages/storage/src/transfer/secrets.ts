import * as fs from "node:fs";
import { createHash } from "node:crypto";
import { ServiceError, type TransferIssue } from "../../../contracts/src/index.ts";

export const SECRET_SCAN_VERSION = 1 as const;

export const SECRET_SCAN_LIMITATIONS: readonly string[] = [
  "Heuristic pattern scan over UTF-8/ASCII byte streams; does not decrypt encrypted files or detect arbitrary unlabelled high-entropy strings.",
  "Diagnostics report only secret category and safe subject identifier — raw secret values are never recorded or emitted.",
];

export type SecretCategory = "private-key" | "api-token" | "bearer-credential" | "env-secret" | "synthetic-test-secret";

export type SecretFinding = {
  category: SecretCategory;
  /** Safe identifier (archive path, CAS digest, event seq, or git object label) — NEVER secret text. */
  subjectId: string;
  /** True when inside mandatory immutable evidence (journal, CAS, project.json); blocks export without rewriting. */
  immutable: boolean;
  /** Optional component ID that the user can explicitly exclude after reviewing a revised plan. */
  optionalComponentId?: string;
  lineHint?: number;
};

export type SecretScanResult = {
  passed: boolean;
  findings: SecretFinding[];
  scannedFiles: number;
  scannedBytes: bigint;
};

type SecretRule = {
  category: SecretCategory;
  pattern: RegExp;
};

const SECRET_RULES: readonly SecretRule[] = [
  {
    category: "private-key",
    pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----/,
  },
  {
    category: "synthetic-test-secret",
    pattern: /\bADEPT_TEST_SECRET_[A-Z0-9_-]{8,}\b/,
  },
  {
    category: "api-token",
    pattern:
      /\b(?:sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9_-]{24,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})\b/,
  },
  {
    category: "bearer-credential",
    pattern:
      /(?:Authorization\s*[:=]\s*Bearer\s+[A-Za-z0-9._~+/=-]{20,}|https?:\/\/[^/\s:@"'`]{1,64}:[^/\s@"'`]{8,}@[^\s"'`]+)/i,
  },
  {
    category: "env-secret",
    pattern:
      /\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|GEMINI_API_KEY|ZOTERO_API_KEY|GITHUB_TOKEN|GITLAB_TOKEN|AWS_SECRET_ACCESS_KEY|ADEPT_API_KEY|AUTH_TOKEN|PRIVATE_TOKEN|SECRET_KEY)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{16,}/,
  },
];

const SCAN_CHUNK_SIZE = 64 * 1024;
const SCAN_OVERLAP_BYTES = 512;
/** Cap per-binary-file scan on huge incompressible binary blobs (still scans header/tail cleanly). */
const DEFAULT_MAX_BINARY_SCAN_BYTES = 32n * 1024n * 1024n;

function looksBinary(chunk: Uint8Array): boolean {
  const sampleLen = Math.min(chunk.length, 4096);
  let nulCount = 0;
  for (let i = 0; i < sampleLen; i++) {
    if (chunk[i] === 0) nulCount++;
  }
  return nulCount > 4;
}

/**
 * Scans an in-memory UTF-8 text block for secret patterns.
 * Returns ONLY category + safe subjectId + optional lineHint; NEVER copies the matched value.
 */
export function scanTextForSecrets(
  text: string,
  subjectId: string,
  immutable: boolean,
  optionalComponentId?: string,
): SecretFinding[] {
  const findings: SecretFinding[] = [];
  const seenCategories = new Set<SecretCategory>();
  for (const rule of SECRET_RULES) {
    const match = rule.pattern.exec(text);
    if (match && !seenCategories.has(rule.category)) {
      seenCategories.add(rule.category);
      let lineHint: number | undefined;
      if (match.index !== undefined) {
        let lines = 1;
        for (let i = 0; i < match.index; i++) {
          if (text.charCodeAt(i) === 10) lines++;
        }
        lineHint = lines;
      }
      findings.push({
        category: rule.category,
        subjectId,
        immutable,
        ...(optionalComponentId ? { optionalComponentId } : {}),
        ...(lineHint !== undefined ? { lineHint } : {}),
      });
    }
  }
  return findings;
}

/**
 * Streams a file in fixed 64 KiB chunks with 512-byte overlap so secrets spanning chunk
 * boundaries are detected without loading large files into RAM.
 */
export async function scanFileForSecrets(
  filePath: string,
  subjectId: string,
  immutable: boolean,
  options: { maxBytes?: bigint; optionalComponentId?: string; signal?: AbortSignal } = {},
): Promise<{ findings: SecretFinding[]; bytesScanned: bigint; prefixSha256: string }> {
  const fh = await fs.promises.open(filePath, "r");
  const buf = Buffer.allocUnsafe(SCAN_CHUNK_SIZE);
  const sha = createHash("sha256");
  const findings: SecretFinding[] = [];
  const seenCategories = new Set<SecretCategory>();
  let bytesScanned = 0n;
  let overlapText = "";
  let lineOffset = 1;

  try {
    const stat = await fh.stat();
    const totalSize = BigInt(stat.size);
    const limit = options.maxBytes !== undefined && options.maxBytes < totalSize ? options.maxBytes : totalSize;
    let remaining = limit;
    let pos = 0n;
    let checkedBinary = false;
    let binaryCap = limit;

    while (remaining > 0n) {
      if (options.signal?.aborted) {
        throw new ServiceError("CANCEL_BLOCKED", "Secret scan cancelled", { cancelled: true });
      }
      const want = Number(remaining < BigInt(buf.length) ? remaining : BigInt(buf.length));
      const { bytesRead } = await fh.read(buf, 0, want, Number(pos));
      if (bytesRead === 0) break;

      const slice = buf.subarray(0, bytesRead);
      sha.update(slice);
      if (!checkedBinary) {
        checkedBinary = true;
        if (looksBinary(slice) && limit > DEFAULT_MAX_BINARY_SCAN_BYTES) {
          binaryCap = DEFAULT_MAX_BINARY_SCAN_BYTES;
          remaining = binaryCap - BigInt(bytesRead);
        }
      }

      const chunkText = slice.toString("latin1");
      const windowText = overlapText + chunkText;
      for (const rule of SECRET_RULES) {
        if (seenCategories.has(rule.category)) continue;
        const match = rule.pattern.exec(windowText);
        if (match) {
          seenCategories.add(rule.category);
          let relLines = 0;
          const idx = Math.max(0, (match.index ?? 0) - overlapText.length);
          for (let i = 0; i < idx && i < chunkText.length; i++) {
            if (chunkText.charCodeAt(i) === 10) relLines++;
          }
          findings.push({
            category: rule.category,
            subjectId,
            immutable,
            ...(options.optionalComponentId ? { optionalComponentId: options.optionalComponentId } : {}),
            lineHint: lineOffset + relLines,
          });
        }
      }

      for (let i = 0; i < chunkText.length; i++) {
        if (chunkText.charCodeAt(i) === 10) lineOffset++;
      }
      overlapText =
        windowText.length > SCAN_OVERLAP_BYTES ? windowText.slice(windowText.length - SCAN_OVERLAP_BYTES) : windowText;

      pos += BigInt(bytesRead);
      bytesScanned += BigInt(bytesRead);
      remaining -= BigInt(bytesRead);
      if (pos >= binaryCap) break;
    }

    return { findings, bytesScanned, prefixSha256: sha.digest("hex") };
  } finally {
    await fh.close();
  }
}

/**
 * Converts secret findings into safe `TransferIssue[]` objects (never including secret values).
 */
export function secretFindingsToIssues(findings: readonly SecretFinding[]): TransferIssue[] {
  return findings.map(f => ({
    code: "SECRET_DETECTED",
    severity: "error",
    category: f.category,
    subjectId: f.subjectId,
    blocking: true,
    message: f.immutable
      ? `Potential ${f.category} detected in immutable evidence (${f.subjectId}). Export blocked; immutable evidence is never rewritten.`
      : `Potential ${f.category} detected in optional component (${f.subjectId}). Exclude this component in a revised transfer plan to proceed.`,
    details: {
      immutable: f.immutable,
      ...(f.optionalComponentId ? { optionalComponentId: f.optionalComponentId } : {}),
      ...(f.lineHint !== undefined ? { lineHint: f.lineHint } : {}),
    },
  }));
}
