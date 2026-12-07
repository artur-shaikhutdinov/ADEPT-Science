import { createHash } from "node:crypto";

export const digest = (bytes: string | Uint8Array) =>
  createHash("sha256").update(bytes).digest("hex");

export * from "./browser.ts";
