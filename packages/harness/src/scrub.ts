const SECRET_KEY_PATTERN =
  /^(api[-_]?key|token|access[-_]?token|refresh[-_]?token|authorization|password|secret|credential|cookie)$/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /\bsk-[A-Za-z0-9_-]{12,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}/g,
];

export function scrubString(input: string, extraSecrets: readonly string[] = []): string {
  let out = input;
  for (const re of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, "[REDACTED]");
  }
  for (const sec of extraSecrets) {
    if (sec && sec.length >= 4 && out.includes(sec)) {
      out = out.split(sec).join("[REDACTED]");
    }
  }
  return out;
}

/**
 * Cross-chunk streaming secret scrubber (P0-3).
 * Buffers up to `maxSecretLen - 1` trailing characters that could form a partial prefix of
 * any registered secret or token pattern across consecutive `text.delta` chunks, ensuring
 * secrets split across chunk boundaries are never emitted unredacted.
 *
 * The list is read again for each chunk: an agent that is started again within a turn may have a new key.
 */
export class StreamingSecretScrubber {
  private readonly secrets: readonly string[];
  private tail = "";

  constructor(extraSecrets: readonly string[] = []) {
    this.secrets = extraSecrets;
  }

  private holdsPotentialPrefix(str: string): number {
    let keep = 0;
    const len = str.length;
    const secrets = this.secrets.filter(s => typeof s === "string" && s.length >= 4);
    // Keep at least 24 chars tail for built-in Bearer/sk-/ghp_ token prefixes if needed
    const maxTail = Math.max(24, ...secrets.map(s => s.length - 1));
    for (const sec of secrets) {
      const limit = Math.min(len, sec.length - 1);
      for (let k = limit; k > keep; k--) {
        if (str.endsWith(sec.slice(0, k))) {
          keep = k;
          break;
        }
      }
    }
    // Also check built-in token prefixes ("Bearer ", "sk-", "ghp_", "xox")
    for (const prefix of ["Bearer ", "sk-", "ghp_", "gho_", "ghu_", "ghs_", "ghr_", "xoxb-", "xoxp-"]) {
      const idx = str.lastIndexOf(prefix);
      if (idx >= 0 && len - idx <= maxTail) {
        keep = Math.max(keep, len - idx);
      } else {
        const limit = Math.min(len, prefix.length - 1);
        for (let k = limit; k > keep; k--) {
          if (str.endsWith(prefix.slice(0, k))) {
            keep = k;
            break;
          }
        }
      }
    }
    return Math.min(keep, len);
  }

  push(chunk: string): string {
    if (!chunk) return "";
    const combined = scrubString(this.tail + chunk, this.secrets);
    const keep = this.holdsPotentialPrefix(combined);
    if (keep > 0) {
      this.tail = combined.slice(combined.length - keep);
      return combined.slice(0, combined.length - keep);
    }
    this.tail = "";
    return combined;
  }

  flush(): string {
    if (!this.tail) return "";
    const out = scrubString(this.tail, this.secrets);
    this.tail = "";
    return out;
  }
}

export function scrubWireValue(value: unknown, extraSecrets: readonly string[] = []): unknown {
  if (typeof value === "string") return scrubString(value, extraSecrets);
  if (Array.isArray(value)) return value.map(item => scrubWireValue(item, extraSecrets));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(k) && v != null) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = scrubWireValue(v, extraSecrets);
      }
    }
    return out;
  }
  return value;
}
