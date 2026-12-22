// Offline only. Never imported by the server, renderer or Electron main.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { canonical, digest } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

function tree(dir: string, prefix = ""): Record<string, string> {
  const hashes: Record<string, string> = {};
  for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, item.name),
      name = prefix + item.name;
    if (item.isSymbolicLink()) throw Error("Unexpected symbolic link " + file);
    if (item.isDirectory()) Object.assign(hashes, tree(file, name + "/"));
    else hashes[name] = digest(fs.readFileSync(file));
  }
  return hashes;
}
function verify(root: string) {
  const p = new Project(root);
  try {
    return {
      ...p.verify(),
      results: [...p.results].map(([id, m]) => ({
        id,
        checks: m.checks.length,
        value: m.artifacts.find(a => a.kind === "quantity")?.value,
      })),
      accepted: p.accepted,
    };
  } finally {
    p.close();
  }
}
export function migrateArchive(archive: string, root: string) {
  const data = JSON.parse(fs.readFileSync(archive, "utf8"));
  if (fs.existsSync(root) || ![1, 2].includes(data.schema))
    throw Error("Expected a new destination and a project archive");
  const work = fs.mkdtempSync(path.join(path.dirname(root), ".upgrade-"));
  const store = path.join(work, ".adept");
  fs.mkdirSync(path.join(store, "events"), { recursive: true });
  fs.writeFileSync(
    path.join(store, "project.json"),
    JSON.stringify({ schema: 1, projectId: data.projectId ?? randomUUID() }),
  );
  fs.writeFileSync(
    path.join(store, "events", "seg-000001.ndjson"),
    data.events.map((e: unknown) => JSON.stringify(e) + "\n").join(""),
  );
  for (const [h, base64] of Object.entries(data.objects)) {
    const bytes = Buffer.from(String(base64), "base64");
    if (digest(bytes) !== h) throw Error("Invalid archived object");
    const out = path.join(store, "objects", "sha256", h.slice(0, 2));
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, h), bytes);
  }
  migrate(work, "--apply");
  fs.renameSync(work, root);
}

export function migrate(root: string, mode = "--check") {
  const base = path.resolve(root),
    source = path.join(base, ".adept");
  const info = JSON.parse(fs.readFileSync(path.join(source, "project.json"), "utf8"));
  if (!["--check", "--apply", "--rollback"].includes(mode)) throw Error("Expected --check, --apply or --rollback");
  if (info.schema === 2 && mode !== "--rollback") return { alreadyV2: true, ...verify(base) };
  const backup = path.join(base, ".adept-before-v2"),
    stage = path.join(base, ".adept-v2-stage"),
    output = path.join(stage, ".adept");
  if (mode === "--rollback") {
    if (info.schema !== 2 || !fs.existsSync(backup)) throw Error("No migration backup");
    const restored = path.join(base, ".adept-retired-v2");
    if (fs.existsSync(restored)) throw Error("Retired store exists");
    checkIdle(source);
    fs.renameSync(source, restored);
    try {
      fs.renameSync(backup, source);
    } catch (e) {
      fs.renameSync(restored, source);
      throw e;
    }
    return { restored: source };
  }
  if (info.schema !== 1 || fs.existsSync(stage) || fs.existsSync(backup))
    throw Error("Unexpected store or pending migration");
  checkIdle(source);
  const old = tree(source);
  fs.mkdirSync(stage);
  fs.cpSync(source, output, {
    recursive: true,
    filter: f =>
      path.dirname(f) !== source ||
      !/^(?:index\.sqlite.*|writer\.sqlite.*|snapshot-head.json|events)$/.test(path.basename(f)),
  });
  const objects = path.join(output, "objects", "sha256");
  for (const name of fs.readdirSync(objects)) {
    if (!/^[a-f0-9]{64}$/.test(name)) continue;
    const sub = path.join(objects, name.slice(0, 2));
    fs.mkdirSync(sub, { recursive: true });
    fs.renameSync(path.join(objects, name), path.join(sub, name));
  }
  const eventDir = path.join(source, "events");
  const events = fs
    .readdirSync(eventDir)
    .filter(n => /^(\d+\.json|seg-\d+\.ndjson)$/.test(n))
    .sort()
    .flatMap(name => {
      const raw = fs.readFileSync(path.join(eventDir, name), "utf8");
      return name.endsWith(".json")
        ? [JSON.parse(raw)]
        : raw
            .split(/\r?\n/)
            .filter(Boolean)
            .map(line => JSON.parse(line));
    });
  const cas = (h: string) => {
    if (!/^[a-f0-9]{64}$/.test(h)) throw Error("Invalid digest");
    return path.join(output, "objects", "sha256", h.slice(0, 2), h);
  };
  function put(value: unknown) {
    const bytes = canonical(value),
      hash = digest(bytes),
      dest = cas(hash);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (!fs.existsSync(dest)) fs.writeFileSync(dest, bytes, { flag: "wx" });
    if (digest(fs.readFileSync(dest)) !== hash) throw Error("Corrupt object");
    return hash;
  }
  const migrations: Record<string, string> = {};
  const bindings = new Map();
  const next = events.map((event, i) => {
    const { checksum, ...e } = event;
    if (
      e.seq !== i + 1 ||
      e.fingerprint !== digest(canonical({ type: e.type, data: e.data })) ||
      ![1, 2].includes(e.schema) ||
      (e.schema === 2 && (e.projectId !== info.projectId || digest(canonical(e)) !== checksum))
    )
      throw Error("Invalid event " + (i + 1));
    if (e.schema === 1)
      Object.assign(e, {
        schema: 2,
        actor: "unknown",
        projectId: info.projectId,
        eventId: info.projectId + "/" + e.seq,
      });
    if (e.type === "RunRequested") bindings.set(e.data.attempt, e.data.bindingId ?? "oscillator.period");
    if (e.type === "ResultCommitted") {
      const before = e.data.manifest;
      const bytes = fs.readFileSync(cas(before));
      if (digest(bytes) !== before) throw Error("Manifest hash mismatch");
      const m = JSON.parse(bytes.toString());
      if (m.schema === 1) {
        const { source, environment, inputRevision, attemptId } = m.attempt;
        const baseRef = { artifactSchemaVersion: 2, packaged: true };
        const manifest = {
          schema: 2,
          attempt: m.attempt,
          bindingId: bindings.get(attemptId),
          primaryArtifactId: "period",
          domain: "physics",
          sourceDigest: source,
          environmentDigest: environment,
          inputDigests: { target: inputRevision, originalManifest: before },
          checks: m.checks,
          metadata: { originalManifest: before, seriesAvailable: false },
          reproducibility: {
            criterion: "unavailable",
            conditions: [],
            seeds: {},
            knownNondeterminism: ["Original run has no execution specification"],
            environmentDigest: environment,
          },
          artifacts: [
            {
              ...baseRef,
              kind: "quantity",
              semanticId: "oscillator.period",
              artifactId: "period",
              role: "primary",
              label: "T",
              value: m.period,
              unit: "s",
              mediaType: "application/json",
              digest: put({ value: m.period, unit: "s" }),
            },
            {
              ...baseRef,
              kind: "figure",
              artifactId: "trajectory",
              label: "x(t)",
              origin: "historical",
              mediaType: "image/svg+xml",
              digest: m.artifact,
            },
          ],
        };
        const after = put(manifest);
        migrations[before] = after;
        e.data = { ...e.data, manifest: after };
        e.fingerprint = digest(canonical({ type: e.type, data: e.data }));
      }
    }
    return { ...e, checksum: digest(canonical(e)) };
  });
  fs.mkdirSync(path.join(output, "events"));
  fs.writeFileSync(path.join(output, "events", "seg-000001.ndjson"), next.map(e => JSON.stringify(e) + "\n").join(""));
  fs.writeFileSync(
    path.join(output, "project.json"),
    JSON.stringify({ ...info, schema: 2, journalFormat: "segmented" }),
  );
  fs.writeFileSync(path.join(output, "migration-v2.json"), JSON.stringify({ old, migrations }, null, 2));
  const report = verify(stage);
  if (
    !report.ok ||
    report.sequence !== events.length ||
    report.results.length !== events.filter(e => e.type === "ResultCommitted").length
  )
    throw Error("Replay failed");
  if (mode === "--check") {
    fs.rmSync(stage, { recursive: true });
    return report;
  }
  checkIdle(source);
  if (canonical(tree(source)) !== canonical(old)) throw Error("Source changed");
  fs.renameSync(source, backup);
  try {
    fs.renameSync(output, source);
  } catch (e) {
    fs.renameSync(backup, source);
    throw e;
  }
  fs.rmdirSync(stage);
  return { ...verify(base), backup };
}
function checkIdle(dir: string) {
  const file = path.join(dir, "writer.sqlite");
  if (!fs.existsSync(file)) return;
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA busy_timeout=0; BEGIN EXCLUSIVE; ROLLBACK");
  } finally {
    db.close();
  }
}
if (path.resolve(process.argv[1] ?? "") === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) throw Error("Project root required");
  console.log(JSON.stringify(migrate(process.argv[2], process.argv[3]), null, 2));
}
