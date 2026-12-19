import { createHash, timingSafeEqual } from "node:crypto";

/**
 * Constant-time comparison of a presented host session token with the expected one (#50).
 *
 * Both values are hashed with SHA-256 first, so `timingSafeEqual` always compares equal-length
 * buffers and neither the matching prefix nor the length of the real token leaks through timing.
 * A missing or non-string candidate is rejected before any comparison.
 */
export function sessionTokenMatches(candidate: unknown, expected: string): boolean {
  if (typeof candidate !== "string") return false;
  const a = createHash("sha256").update(candidate, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}
