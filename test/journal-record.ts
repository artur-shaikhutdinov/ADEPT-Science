// Adds one record to the journal of a closed project, for the tests of journals that this build did not write.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { canonical, digest } from "../packages/contracts/src/index.ts";

export const SEGMENT = path.join(".adept", "events", "seg-000001.ndjson");

/** The record is a valid next one with `change` applied, sealed as every build seals it unless `seal` is false. */
export function appendRecord(root: string, change: Record<string, unknown>, seal = true) {
  const file = path.join(root, SEGMENT);
  const line = fs.readFileSync(file, "utf8").trim().split("\n").at(-1);
  assert.ok(line, "the journal needs an event to continue from");
  const { checksum: _, ...last } = JSON.parse(line) as Record<string, unknown>;
  const next: Record<string, unknown> = {
    ...last,
    seq: Number(last.seq) + 1,
    eventId: "next",
    requestId: "next",
    ...change,
  };
  next.fingerprint = digest(canonical({ type: next.type, data: next.data }));
  next.checksum = seal ? digest(canonical(next)) : "0".repeat(64);
  fs.appendFileSync(file, JSON.stringify(next) + "\n");
}
