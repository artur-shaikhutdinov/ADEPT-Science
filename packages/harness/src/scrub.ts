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
    if (sec && sec.length >= 8 && out.includes(sec)) {
      out = out.split(sec).join("[REDACTED]");
    }
  }
  return out;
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
