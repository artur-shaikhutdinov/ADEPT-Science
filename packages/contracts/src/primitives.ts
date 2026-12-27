import { z } from "zod";

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value === "object") {
    return (
      "{" +
      Object.entries(value)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => JSON.stringify(k) + ":" + canonical(v))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

export function checkHash(hash: unknown): asserts hash is string {
  if (typeof hash !== "string" || !/^[a-f0-9]{64}$/.test(hash)) {
    throw Error("Invalid object digest");
  }
}

export const bindingId = "oscillator.period";

export function identifier(value: unknown): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= 512;
}

export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "Expected 64-char hex SHA-256 digest");

export const bindingIdSchema = z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,127}$/, "Invalid bindingId format");
