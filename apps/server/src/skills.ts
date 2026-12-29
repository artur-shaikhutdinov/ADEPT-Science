import { open, opendir, lstat, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import {
  canonical,
  digest,
  skillIdSchema,
  skillManifestSchema,
  ServiceError,
  type SkillPinChange,
  type SkillCatalog,
  type SkillRevision,
} from "../../../packages/contracts/src/index.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { recordedSkillPin, sameRevision } from "../../../packages/domain/src/skill-selection.ts";

// The pin records an identity only. It never grants permission to run or copy the method.
export async function pinProjectSkill(project: Project, root: string, requestId: string, change: SkillPinChange) {
  project.assertHealthy();
  if (!project.hasRequest(requestId)) {
    const catalog = await listProjectSkills(root);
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
  const result: SkillCatalog = { skills: [], issues: [] };
  const budget = { bytes: MAX_LIBRARY, entries: MAX_ENTRIES };
  try {
    const adept = path.join(await realpath(root), ".adept");
    await checkDirectory(adept);
    const base = path.join(adept, "skills");
    try {
      await checkDirectory(base);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return result;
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
