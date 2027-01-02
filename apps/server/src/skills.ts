import { fetchSkillFiles } from "../../../packages/execution/src/skill-fetch.ts";
import { randomUUID } from "node:crypto";
import {
  open,
  readFile,
  writeFile,
  mkdir,
  mkdtemp,
  rename,
  rm,
  opendir,
  lstat,
  realpath,
  readdir,
} from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { z } from "zod";
import {
  canonical,
  digest,
  skillIdSchema,
  skillManifestSchema,
  unitSkillRunSchema,
  type UnitSkillRun,
  type UnitSkillReceipt,
  type UnitsCheckResult,
  ServiceError,
  type SkillCopy,
  type SkillPinChange,
  type SkillCatalog,
  type SkillRevision,
} from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import {
  copyReceipt,
  currentSkillPolicies,
  allowSkillCopy,
  currentSkillPins,
  recordedSkillPin,
  sameRevision,
} from "../../../packages/domain/src/skill-selection.ts";

// A fixed operation of the existing science worker. No project-provided code runs here.
const manifest = skillManifestSchema.parse({
  schema: 1,
  skillId: "dimensional-analysis",
  version: "1.0.0",
  title: "Dimensional analysis",
  inputs: ["value", "fromUnit", "toUnit"],
  outputs: ["passed", "value", "unit", "dimensionality"],
  dependencies: ["Pint"],
  permissions: ["run-python"],
  distribution: "copy-permitted",
});
const builtinSources = [
  { path: "manifest.json", body: canonical(manifest) },
  {
    path: "SKILL.md",
    body: "Check dimensional compatibility and convert a scalar using science.units.check in convert mode.",
  },
];
const files = builtinSources.map(({ path, body }) => ({ path, digest: digest(body), size: Buffer.byteLength(body) }));
export const unitSkill: SkillRevision = {
  sourceId: "builtin",
  skillId: manifest.skillId,
  version: manifest.version,
  manifest,
  files,
  digest: digest(canonical(files)),
};

const connections = z.strictObject({
  allowPersonalCopy: z.boolean().default(false),
  groups: z
    .array(
      z.strictObject({
        id: skillIdSchema,
        allowCopy: z.boolean().default(false),
        projects: z.array(z.string().min(1).max(256)).max(256),
      }),
    )
    .max(16),
});

// Only a local host configuration may connect group directories. Project metadata never supplies paths.
export async function skillCatalog(root: string, local?: { hostDir: string; projectId: string }) {
  const catalog = await listProjectSkills(root);
  catalog.skills.unshift(unitSkill);
  if (!local) return catalog;
  const freshBudget = () => ({ bytes: MAX_LIBRARY, entries: MAX_ENTRIES });
  const base = path.join(await realpath(local.hostDir), "skills");
  async function include(sourceId: string, dir: string, optional = false, allowCopy = false) {
    const other = await scanLibrary(dir, freshBudget(), optional);
    for (const skill of other.skills) catalog.skills.push({ ...skill, sourceId, libraryAllowsCopy: allowCopy });
    for (const issue of other.issues) catalog.issues.push({ ...issue, name: sourceId + "/" + issue.name });
  }
  try {
    await checkDirectory(base);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") catalog.issues.push({ name: "skills", reason: reason(e) });
    return catalog;
  }
  await include("personal", path.join(base, "personal"), true);
  try {
    const gitRoot = gitFolder(base, local.projectId);
    const refs = await gitRefs(gitRoot);
    for (const ref of refs) {
      const folder = path.join(gitRoot, ref.commit);
      const content = await scanLibrary(folder, freshBudget(), false);
      if (content.issues.length || digest(canonical(content.skills)) !== ref.tree) {
        catalog.issues.push({ name: ref.id, reason: "GIT_CACHE_CHANGED" });
        continue;
      }
      for (const skill of content.skills)
        catalog.skills.push({
          ...skill,
          sourceId: "git:" + ref.id + "@" + ref.commit,
          libraryAllowsCopy: ref.allowCopy,
        });
    }
  } catch (e) {
    catalog.issues.push({ name: "git", reason: reason(e) });
  }
  try {
    const bytes = await readResource(path.join(base, "connections.json"), { bytes: 65536 });
    const parsed = connections.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (new Set(parsed.groups.map(g => g.id)).size !== parsed.groups.length)
      throw new InvalidSkill("DUPLICATE_LIBRARY");
    if (parsed.allowPersonalCopy)
      for (const s of catalog.skills) if (s.sourceId === "personal") s.libraryAllowsCopy = true;
    const selected = parsed.groups.filter(g => g.projects.includes(local.projectId));
    if (selected.length) {
      const groups = path.join(base, "groups");
      await checkDirectory(groups);
      for (const group of selected)
        await include("group:" + group.id, path.join(groups, group.id), false, group.allowCopy);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") catalog.issues.push({ name: "connections", reason: reason(e) });
  }
  return catalog;
}

const pending = new WeakMap<Project, Map<string, { identity: string; work: Promise<UnitSkillReceipt> }>>();
export function skillBusy(project: Project): boolean {
  return (pending.get(project)?.size ?? 0) > 0;
}
export async function runUnitSkill(
  project: Project,
  requestId: string,
  params: Omit<UnitSkillRun, "result">,
  check: (input: Record<string, unknown>) => Promise<UnitsCheckResult>,
): Promise<UnitSkillReceipt> {
  project.assertHealthy();
  const { pinEventId, input } = params;
  const identity = canonical(params);
  const previous = project.events.find(e => e.requestId === requestId);
  const conflict = () => new ServiceError("REQUEST_ID_REUSED", "Different request for the same ID");
  if (previous) {
    if (
      previous.type !== "UnitSkillChecked" ||
      canonical({ pinEventId: previous.data.pinEventId, input: previous.data.input }) !== identity
    )
      throw conflict();
    return { ...unitSkillRunSchema.parse(previous.data), eventId: previous.eventId, seq: previous.seq };
  }
  const jobs = pending.get(project) ?? new Map<string, { identity: string; work: Promise<UnitSkillReceipt> }>();
  const active = jobs.get(requestId);
  if (active) {
    if (active.identity !== identity) throw conflict();
    return active.work;
  }
  const current = currentSkillPins(project.events).get(unitSkill.skillId);
  if (!current || current.eventId !== pinEventId || !sameRevision(current.pin, unitSkill))
    throw new ServiceError("CONFIG_CONFLICT", "Review and pin the current built-in method first.");
  const work = (async () => {
    const output = await check({ mode: "convert", ...input });
    const result = output.passed
      ? { passed: true, value: output.value, unit: output.unit, dimensionality: output.dimensionality }
      : { passed: false, error: output.error };
    const data = unitSkillRunSchema.parse({ input, pinEventId, result });
    const { eventId, seq } = project.commit({ type: "UnitSkillChecked", requestId, data });
    return { ...data, eventId, seq };
  })();
  pending.set(project, jobs);
  jobs.set(requestId, { identity, work });
  try {
    return await work;
  } finally {
    jobs.delete(requestId);
  }
}

// The pin records an identity only. It never grants permission to run or copy the method.
export async function pinProjectSkill(
  project: Project,
  root: string,
  requestId: string,
  change: SkillPinChange,
  hostDir?: string,
) {
  project.assertHealthy();
  if (!project.hasRequest(requestId)) {
    const catalog = await skillCatalog(root, hostDir ? { hostDir, projectId: project.projectId } : undefined);
    if (!catalog.skills.some(skill => sameRevision(skill, change.pin)))
      throw new ServiceError("CONFIG_CONFLICT", "Skill content changed or is unavailable. Review the catalog.");
  }
  return recordedSkillPin(project.commit({ type: "SkillPinned", requestId, data: change }));
}

class InvalidSkill extends Error {}
const reason = (e: unknown) => (e instanceof InvalidSkill ? e.message : "UNREADABLE");
const MAX_FILE = 2 * 1024 * 1024;
const MAX_LIBRARY = 64 * 1024 * 1024;
const MAX_ENTRIES = 2048;

async function checkDirectory(dir: string) {
  const stat = await lstat(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await realpath(dir)) !== dir)
    throw new InvalidSkill("UNSAFE_DIRECTORY");
}

// Inspect untrusted bytes without evaluating scripts or exposing host paths in diagnostics.
async function readResource(file: string, budget: { bytes: number }) {
  const original = await lstat(file);
  if (!original.isFile() || original.nlink !== 1 || (await realpath(file)) !== file)
    throw new InvalidSkill("UNSAFE_FILE");
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.dev !== original.dev ||
      stat.ino !== original.ino ||
      (await realpath(file)) !== file
    )
      throw new InvalidSkill("FILE_CHANGED");
    if (stat.size > MAX_FILE || stat.size > budget.bytes) throw new InvalidSkill("SIZE_LIMIT");
    budget.bytes -= stat.size;
    const buf = Buffer.alloc(stat.size + 1);
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await handle.read(buf, offset, buf.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw new InvalidSkill("FILE_CHANGED");
    return buf.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

async function inspect(
  dir: string,
  skillId: string,
  budget: { bytes: number; entries: number },
  capture?: Map<string, Buffer>,
): Promise<SkillRevision> {
  const files: SkillRevision["files"] = [];
  let manifestBytes: Buffer | undefined;
  const names = new Set<string>();
  async function walk(folder: string, prefix: string, depth: number) {
    if (depth > 8) throw new InvalidSkill("DEPTH_LIMIT");
    await checkDirectory(folder);
    for await (const entry of await opendir(folder)) {
      if (--budget.entries < 0) throw new InvalidSkill("ENTRY_LIMIT");
      const name = entry.name;
      const logical = prefix + name;
      if (
        !/^[\p{L}\p{N}_-][\p{L}\p{N}._ -]*$/u.test(name) ||
        /[. ]$/.test(name) ||
        logical.length > 240 ||
        entry.isSymbolicLink()
      )
        throw new InvalidSkill("UNSAFE_ENTRY");
      const key = logical.normalize("NFC").toLowerCase();
      if (names.has(key)) throw new InvalidSkill("AMBIGUOUS_NAME");
      names.add(key);
      const target = path.join(folder, name);
      if (entry.isDirectory()) {
        await walk(target, logical + "/", depth + 1);
        continue;
      }
      const bytes = await readResource(target, budget);
      capture?.set(logical, bytes);
      if (logical === "manifest.json") manifestBytes = bytes;
      files.push({ path: logical, digest: digest(bytes), size: bytes.length });
    }
  }
  await walk(dir, "", 0);
  if (!manifestBytes) throw new InvalidSkill("MISSING_MANIFEST");
  if (!files.some(f => f.path === "SKILL.md" && f.size > 0)) throw new InvalidSkill("MISSING_INSTRUCTIONS");
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(manifestBytes));
  } catch {
    throw new InvalidSkill("INVALID_JSON");
  }
  const parsed = skillManifestSchema.safeParse(raw);
  if (!parsed.success) throw new InvalidSkill("INVALID_MANIFEST");
  if (parsed.data.skillId !== skillId) throw new InvalidSkill("ID_MISMATCH");
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return {
    sourceId: "project",
    skillId,
    version: parsed.data.version,
    digest: digest(canonical(files)),
    manifest: parsed.data,
    files,
  };
}

export async function listProjectSkills(root: string): Promise<SkillCatalog> {
  try {
    const adept = path.join(await realpath(root), ".adept");
    await checkDirectory(adept);
    return await scanLibrary(path.join(adept, "skills"), { bytes: MAX_LIBRARY, entries: MAX_ENTRIES }, true);
  } catch (e) {
    return { skills: [], issues: [{ name: "skills", reason: reason(e) }] };
  }
}
async function scanLibrary(
  base: string,
  budget: { bytes: number; entries: number },
  optional: boolean,
): Promise<SkillCatalog> {
  const result: SkillCatalog = { skills: [], issues: [] };
  try {
    try {
      await checkDirectory(base);
    } catch (e) {
      if (optional && (e as NodeJS.ErrnoException).code === "ENOENT") return result;
      throw e;
    }
    for await (const entry of await opendir(base)) {
      if (--budget.entries < 0) throw new InvalidSkill("ENTRY_LIMIT");
      const name = entry.name;
      try {
        if (!skillIdSchema.safeParse(name).success) throw new InvalidSkill("INVALID_ID");
        result.skills.push(await inspect(path.join(base, name), name, budget));
      } catch (e) {
        result.issues.push({ name, reason: reason(e) });
      }
    }
    result.skills.sort((a, b) => (a.skillId < b.skillId ? -1 : 1));
    result.issues.sort((a, b) => (a.name < b.name ? -1 : 1));
    return result;
  } catch (e) {
    return { skills: [], issues: [{ name: "skills", reason: reason(e) }] };
  }
}

// A pin alone never exports a private library. Read only the exact reviewed tree into memory
// before publishing any of its bytes. Imported snapshots are inert CAS objects.
export async function copyProjectSkill(
  project: Project,
  root: string,
  hostDir: string,
  requestId: string,
  change: SkillCopy,
) {
  project.assertHealthy();
  const prior = project.events.find(e => e.requestId === requestId);
  if (prior) {
    const { pinEventId, policyEventId, consent } = prior.data;
    if (prior.type !== "SkillCopied" || canonical({ pinEventId, policyEventId, consent }) !== canonical(change))
      throw new ServiceError("REQUEST_ID_REUSED", "Different method copy");
    return copyReceipt(prior);
  }
  const { consent } = change;
  const available = async () => {
    const catalog = await skillCatalog(root, { hostDir, projectId: project.projectId });
    const selected = catalog.skills.find(s => sameRevision(s, consent));
    if (
      !selected ||
      selected.libraryAllowsCopy === false ||
      !allowSkillCopy(selected, { priority: [], allowCopy: true }, consent)
    )
      throw new ServiceError("CONFIG_CONFLICT", "Library or method does not permit copying");
    return selected;
  };
  const check = () => {
    const pinned = currentSkillPins(project.events).get(consent.skillId);
    const { policies, copies } = currentSkillPolicies(project.events);
    const rule = policies.find(p => p.skillId === consent.skillId);
    if (
      !pinned ||
      pinned.eventId !== change.pinEventId ||
      !sameRevision(pinned.pin, consent) ||
      !rule?.allowCopy ||
      rule.eventId !== change.policyEventId ||
      copies.some(c => c.pinEventId === pinned.eventId)
    )
      throw new ServiceError("CONFIG_CONFLICT", "Review current pin and distribution policy");
  };
  check();
  const selected = await available();
  const capture = new Map<string, Buffer>();
  if (consent.sourceId === "builtin") {
    for (const f of builtinSources) capture.set(f.path, Buffer.from(f.body));
  } else {
    const base = path.join(await realpath(hostDir), "skills");
    const folder =
      consent.sourceId === "project"
        ? path.join(await realpath(root), ".adept", "skills")
        : consent.sourceId === "personal"
          ? path.join(base, "personal")
          : consent.sourceId.startsWith("git:")
            ? path.join(gitFolder(base, project.projectId), consent.sourceId.split("@")[1])
            : path.join(base, "groups", consent.sourceId.slice(6));
    const snapshot = await inspect(
      path.join(folder, consent.skillId),
      consent.skillId,
      { bytes: MAX_LIBRARY, entries: MAX_ENTRIES },
      capture,
    );
    if (snapshot.digest !== selected.digest) throw new ServiceError("CONFIG_CONFLICT", "Method changed");
  }
  await available();
  check();
  for (const f of selected.files) {
    const content = capture.get(f.path);
    if (!content || digest(content) !== f.digest) throw new ServiceError("CONFIG_CONFLICT", "Method content changed");
  }
  for (const bytes of capture.values()) project.put(bytes);
  return copyReceipt(project.commit({ type: "SkillCopied", requestId, data: { ...change, files: selected.files } }));
}

const gitRef = z.strictObject({
  id: skillIdSchema,
  commit: z.string().regex(/^[a-f0-9]{40}$/),
  tree: z.string().regex(/^[a-f0-9]{64}$/),
  allowCopy: z.boolean(),
});
const refsSchema = z.array(gitRef).max(32);
const gitFolder = (base: string, projectId: string) => path.join(base, "git", digest(projectId));
async function gitRefs(root: string) {
  try {
    const bytes = await readResource(path.join(root, "active.json"), { bytes: 65536 });
    return refsSchema.parse(JSON.parse(bytes.toString("utf8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw e;
  }
}
async function inspectGitTree(folder: string) {
  const catalog = await scanLibrary(folder, { entries: MAX_ENTRIES, bytes: MAX_LIBRARY }, false);
  if (!catalog.skills.length || catalog.issues.length) throw Error("Invalid Git skill tree");
  return catalog.skills;
}

function gitChanges(before: SkillRevision[], after: SkillRevision[]) {
  const prior = new Map(before.map(s => [s.skillId, s]));
  const next = new Map(after.map(s => [s.skillId, s]));
  return [...new Set([...prior.keys(), ...next.keys()])].sort().flatMap(skillId => {
    const a = prior.get(skillId),
      b = next.get(skillId);
    if (a?.digest === b?.digest) return [];
    const oldFiles = new Map(a?.files.map(f => [f.path, f.digest]));
    const files = new Map(b?.files.map(f => [f.path, f.digest]));
    const permissions = new Set(b?.manifest.permissions);
    const oldPermissions = new Set(a?.manifest.permissions);
    return [
      {
        skillId,
        change: a ? (b ? "modified" : "removed") : "added",
        addedPermissions: [...permissions].filter(p => !oldPermissions.has(p)),
        removedPermissions: [...oldPermissions].filter(p => !permissions.has(p)),
        addedFiles: [...files.keys()].filter(f => !oldFiles.has(f)),
        modifiedFiles: [...files.keys()].filter(f => oldFiles.has(f) && oldFiles.get(f) !== files.get(f)),
        removedFiles: [...oldFiles.keys()].filter(f => !files.has(f)),
      },
    ];
  });
}

async function publishAtomic(dest: string, content: string, mode = 0o600) {
  const tmp = dest + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, content, { flag: "wx", mode });
    await rename(tmp, dest);
  } finally {
    await rm(tmp, { force: true }).catch(() => {});
  }
}

async function pruneOldPreviews(root: string) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  try {
    for (const name of await readdir(root)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const file = path.join(root, name);
      const st = await lstat(file).catch(() => null);
      if (st?.isFile() && st.mtimeMs < cutoff) await rm(file, { force: true }).catch(() => {});
    }
  } catch {
    // Preview pruning is best-effort.
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function acquireActivateLock(lockPath: string) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      await handle.writeFile(JSON.stringify({ pid: process.pid, at: Date.now() }), "utf8");
      return handle;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 0) throw e;
      const st = await lstat(lockPath).catch(() => null);
      if (!st) continue;
      let stale = Date.now() - st.mtimeMs > 60_000;
      if (!stale) {
        try {
          const parsed = JSON.parse(await readFile(lockPath, "utf8")) as { pid?: unknown; at?: unknown };
          if (typeof parsed.pid === "number" && !isPidAlive(parsed.pid)) stale = true;
          if (typeof parsed.at === "number" && Date.now() - parsed.at > 60_000) stale = true;
        } catch {
          stale = Date.now() - st.mtimeMs > 10_000;
        }
      }
      if (!stale) throw e;
      await rm(lockPath, { force: true }).catch(() => {});
    }
  }
  throw Error("Could not acquire activation lock");
}

// The remote never enters the journal, the renderer, or the activation receipt.
// Old commits stay addressable after an update. Activation does not change any pin.
export async function previewGitSkills(
  hostDir: string,
  projectId: string,
  id: string,
  remote: string,
  allowCopy = false,
) {
  skillIdSchema.parse(id);
  const root = gitFolder(path.join(await realpath(hostDir), "skills"), projectId);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await checkDirectory(root);
  await pruneOldPreviews(root);
  const stage = await mkdtemp(path.join(root, "fetch-"));
  try {
    const { commit, output } = await fetchSkillFiles(stage, remote);
    const skills = await inspectGitTree(output);
    const next = { id, commit, allowCopy, tree: digest(canonical(skills)) };
    const refs = await gitRefs(root);
    const previous = refs.find(r => r.id === id);
    const before = previous ? await inspectGitTree(path.join(root, previous.commit)) : [];
    if (previous && digest(canonical(before)) !== previous.tree) throw Error("Active Git cache changed");
    const folder = path.join(root, commit);
    try {
      await rename(output, folder);
    } catch (e) {
      if (!["EEXIST", "ENOTEMPTY", "EPERM"].includes(String((e as NodeJS.ErrnoException).code))) throw e;
      if (digest(canonical(await inspectGitTree(folder))) !== next.tree) throw Error("Git cache mismatch");
    }
    const record = { next, base: digest(canonical(refs)) };
    const reviewDigest = digest(canonical(record));
    await publishAtomic(path.join(root, reviewDigest + ".json"), canonical(record), 0o600);
    return { reviewDigest, next, previous, before, skills, changes: gitChanges(before, skills) };
  } finally {
    await rm(stage, { recursive: true, force: true, maxRetries: 4 });
  }
}
export async function activateGitSkills(hostDir: string, projectId: string, reviewDigest: string) {
  if (!/^[a-f0-9]{64}$/.test(reviewDigest)) throw Error("Invalid review digest");
  const root = gitFolder(path.join(await realpath(hostDir), "skills"), projectId);
  await checkDirectory(root);
  const lockPath = path.join(root, "activate.lock");
  const lock = await acquireActivateLock(lockPath);
  try {
    const record = await readFile(path.join(root, reviewDigest + ".json"), "utf8");
    if (digest(record) !== reviewDigest) throw Error("Review changed");
    const { next, base } = z.strictObject({ next: gitRef, base: z.string() }).parse(JSON.parse(record));
    const refs = await gitRefs(root);
    if (digest(canonical(await inspectGitTree(path.join(root, next.commit)))) !== next.tree)
      throw Error("Git cache changed");
    const active = refs.find(r => r.id === next.id);
    if (active && canonical(active) === canonical(next)) return next;
    if (digest(canonical(refs)) !== base) throw Error("Library changed since preview");
    if (active && digest(canonical(await inspectGitTree(path.join(root, active.commit)))) !== active.tree)
      throw Error("Active Git cache changed");
    let candidate = [next, ...refs.filter(r => r.id !== next.id || r.commit !== next.commit)];
    if (candidate.length > 32) {
      const seenIds = new Set<string>();
      const activePerId = candidate.filter(r => (seenIds.has(r.id) ? false : (seenIds.add(r.id), true)));
      const historical = candidate.filter(r => !activePerId.includes(r));
      candidate = [...activePerId, ...historical].slice(0, 32);
    }
    const updated = refsSchema.parse(candidate);
    await publishAtomic(path.join(root, "active.json"), canonical(updated), 0o600);
    return next;
  } finally {
    await lock.close();
    await rm(lockPath, { force: true }).catch(() => {});
  }
}
