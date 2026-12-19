// Opt-in live test. Only creates synthetic data and edits the item identified by the creation receipt.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Zotero } from "../apps/server/src/zotero.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import { Project } from "../packages/storage/src/index.ts";
import { OsKeychainStore } from "../packages/harness/src/keychain.ts";
import { resolveHostDir } from "../apps/server/src/host.ts";

const [channel, library, flag] = process.argv.slice(2);
assert(
  (channel === "desktop" || channel === "web") &&
    /^users\/\d+$/.test(library) &&
    flag === "--create-test-record",
  "Specify desktop or web, users/ID and --create-test-record",
);
const connection = { channel, library };
const service = new Zotero(
  new OsKeychainStore(path.join(resolveHostDir(), "bibliography")),
);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-zotero-"));
const project = new Project(path.join(root,"author"));
const reader = new Project(path.join(root,"reader"));
const id = randomUUID().slice(0, 8);
const name = "ADEPT Science QA " + id;
const source = {
  title: "Synthetic oscillator test " + id,
  authors: "ADEPT QA",
  year: "2026",
  citeKey: "qa" + id,
};
const citationId = "test" + id;
const preview = async (input: Record<string, unknown>) => {
  const target = input.direction === "import" ? reader : project;
  const plan = await service.rpc(target, "zotero.sync.preview", { connection, ...input });
  return {...plan, target};
};
const apply = async (plan: any) => {
  console.log("Reviewed synthetic operation", Object.keys(plan.change));
  return service.rpc(
    plan.target,
    "zotero.sync.apply",
    { planId: plan.planId },
    randomUUID(),
  );
};
try {
  console.log("Test collection", name);
  const create = await preview({ kind: "collection", direction: "send", name });
  assert.deepEqual(create.change, { name });
  const collection = (await apply(create)).key;
  assert.match(collection, /^[A-Z0-9]{8}$/);
  console.log("PASS collection created", collection);
  paperRpc(
    project,
    "citation.create",
    { citationId, source, expectedRevision: 0 },
    randomUUID(),
  );
  const outgoing = await preview({ citationId, direction: "send", collection });
  assert.equal(outgoing.change.title, source.title);
  assert.deepEqual(outgoing.change.collections, [collection]);
  const item = await apply(outgoing);
  const key = item.key;
  assert.match(key, /^[A-Z0-9]{8}$/);
  console.log("PASS item created", key);
  const incoming = await preview({
    citationId: "readback",
    direction: "import",
    key,
  });
  assert.equal(incoming.change.title, source.title);
  await apply(incoming);
  console.log("PASS import");
  const updated = { ...source, title: source.title + " (verified)" };
  paperRpc(
    project,
    "citation.update",
    { citationId, source: updated, expectedRevision: 1 },
    randomUUID(),
  );
  const update = await preview({ citationId, key, direction: "send" });
  assert.equal(update.before.title, source.title);
  assert.deepEqual(update.change, { title: updated.title });
  const stale = await preview({
    citationId: "readback",
    key,
    direction: "import",
  });
  await apply(update);
  await assert.rejects(apply(stale), /conflict/);
  const fresh = await preview({
    citationId: "readback",
    key,
    direction: "import",
  });
  assert.equal(fresh.change.title, updated.title);
  await apply(fresh);
  assert.equal(paperRpc(reader,"citation.get",{citationId:"readback"}).title,updated.title);
  await assert.rejects(preview({direction:"import",key,citationId:"duplicate"}),/Already linked/);
  project.verify();
  reader.verify();
  console.log("PASS version conflict and updated record readback", channel);
} finally {
  service.close();
  reader.close();
  project.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
