// Network-capable Git is deliberately separate from project Git. Only an explicit
// local library command supplies a remote. A project cannot trigger this code.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { skillIdSchema } from "../../contracts/src/skills.ts";
import { gitVersionProblem } from "./git.ts";

const execute = promisify(execFile);
const MAX_PACK_BYTES = 128 * 1024 * 1024;

async function assertDirSizeBounded(root: string, limit: number, signal?: AbortSignal) {
  let total = 0;
  let entries = 0;
  async function walk(dir: string) {
    signal?.throwIfAborted();
    let list;
    try {
      list = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return;
      throw err;
    }
    for (const e of list) {
      if (++entries > 50_000) throw Error("Git object store exceeds entry limit");
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(full);
      } else if (e.isFile()) {
        total += (await fs.lstat(full)).size;
        if (total > limit) throw Error("Git repository exceeds pack size limit");
      }
    }
  }
  await walk(root);
}

export function libraryRemote(value: string) {
  if (!value || /[\x00-\x1f\x7f]/.test(value) || value.length > 2048) throw Error("Invalid repository");
  if (path.isAbsolute(value) && !/^[/\\]{2}/.test(value)) return "file";
  if (!/^(https|ssh):\/\/[A-Za-z0-9._@:-]+\/[A-Za-z0-9._/-]+$/.test(value))
    throw Error("Expected an absolute local path or HTTPS/SSH repository URL");
  const url = new URL(value);
  if (
    !url.hostname ||
    url.password ||
    url.hostname.startsWith("-") ||
    (url.username && (url.protocol !== "ssh:" || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(url.username)))
  )
    throw Error("Invalid repository host or credentials");
  return url.protocol.slice(0, -1);
}

export async function fetchSkillFiles(stage: string, remote: string, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const transport = libraryRemote(remote);
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    "PATH",
    "HOME",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SystemRoot",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "XDG_CONFIG_HOME",
    "DBUS_SESSION_BUS_ADDRESS",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: path.join(stage, "empty.config"),
    GIT_ALLOW_PROTOCOL: transport,
    GCM_INTERACTIVE: "never",
    GIT_TERMINAL_PROMPT: "0",
    GIT_LFS_SKIP_SMUDGE: "1",
  });
  const disabledHooks = path.join(stage, "disabled-hooks");
  const configPairs: Array<[string, string]> = [
    ["core.hooksPath", disabledHooks],
    ["core.fsmonitor", "false"],
    ["core.alternateRefsCommand", ""],
    ["uploadpack.packObjectsHook", ""],
    ["core.askPass", ""],
    ["fetch.fsckObjects", "true"],
    ["transfer.fsckObjects", "true"],
    ["maintenance.auto", "false"],
    ["gc.auto", "0"],
  ];
  if (transport !== "ssh") {
    configPairs.push(["core.sshCommand", "false"]);
  }
  // Propagate safety overrides via GIT_CONFIG_COUNT so child git-upload-pack
  // processes spawned for local file:// fetches cannot execute repo-local hooks.
  env.GIT_CONFIG_COUNT = String(configPairs.length);
  configPairs.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index}`] = key;
    env[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  const args = ["--no-pager", ...configPairs.flatMap(([key, value]) => ["-c", `${key}=${value}`])];
  if (transport === "ssh") {
    env.SSH_AUTH_SOCK = process.env.SSH_AUTH_SOCK;
    env.GIT_SSH_COMMAND =
      "ssh -F none -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o IdentityFile=none -o UpdateHostKeys=no";
  } else if (transport === "https") {
    args.push(
      "-c",
      "http.sslVerify=true",
      "-c",
      "http.followRedirects=false",
      "-c",
      "credential.useHttpPath=true",
      "-c",
      "credential.helper=" +
        (process.platform === "darwin" ? "osxkeychain" : process.platform === "win32" ? "manager" : "libsecret"),
    );
  } else if (transport === "file") {
    for (const candidate of [
      path.join(remote, ".git", "objects", "info", "alternates"),
      path.join(remote, "objects", "info", "alternates"),
    ]) {
      try {
        const text = await fs.readFile(candidate, "utf8");
        if (text.trim().length > 0) throw Error("Untrusted Git alternates are not allowed");
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      }
    }
    await assertDirSizeBounded(path.join(remote, ".git", "objects"), MAX_PACK_BYTES, signal);
    await assertDirSizeBounded(path.join(remote, "objects"), MAX_PACK_BYTES, signal);
  }
  const bare = path.join(stage, "repo");
  await fs.mkdir(bare);
  async function git(command: string[], maxBuffer = 4194304) {
    signal?.throwIfAborted();
    try {
      return (
        await execute("git", [...args, ...command], {
          env,
          cwd: bare,
          timeout: 120000,
          signal,
          windowsHide: true,
          encoding: "buffer",
          maxBuffer,
        })
      ).stdout;
    } catch (err) {
      if (signal?.aborted) throw err;
      throw Error("Library Git operation failed (" + command[0] + "). Check repository, server identity and access.");
    }
  }
  const problem = gitVersionProblem((await git(["--version"])).toString());
  if (problem) throw Error(problem);
  await git(["init", "--bare", "--template="]);
  await git(["fetch", "--no-tags", "--no-recurse-submodules", "--depth=1", "--", remote, "HEAD"]);
  await assertDirSizeBounded(path.join(bare, "objects"), MAX_PACK_BYTES, signal);
  const commit = (await git(["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).toString().trim();
  if (!/^[a-f0-9]{40}$/.test(commit)) throw Error("Unsupported Git object ID");
  const tree = await git(["ls-tree", "-r", "-z", "-l", commit, "--", "skills/"]);
  const rows = new TextDecoder("utf8", { fatal: true }).decode(tree).split("\0").filter(Boolean);
  if (!rows.length || rows.length > 2048) throw Error("Expected 1–2048 files under skills/");
  const output = path.join(stage, "content");
  let remaining = 64 * 1024 * 1024;
  for (const row of rows) {
    const match = /^100(?:644|755) blob ([0-9a-f]{40}) +([0-9]+)\tskills\/(.+)$/u.exec(row);
    if (!match) throw Error("Only regular method files are allowed");
    const [, oid, length, logical] = match;
    const parts = logical.split("/");
    if (
      parts.length < 2 ||
      parts.length > 10 ||
      logical.length > 322 ||
      !skillIdSchema.safeParse(parts[0]).success ||
      parts.some(
        s =>
          !/^([\p{L}\p{N}_-][\p{L}\p{N}._ -]*)$/u.test(s) ||
          /[. ]$/.test(s) ||
          /^(con|aux|prn|nul|com\d|lpt\d)(\.|$)/i.test(s),
      )
    )
      throw Error("Unsafe method path");
    const size = Number(length);
    remaining -= size;
    if (size > 2097152 || remaining < 0) throw Error("Library exceeds size limit");
    const bytes = await git(["cat-file", "blob", oid], 2097152);
    if (bytes.length !== size) throw Error("Incomplete Git object");
    const destination = path.join(output, ...parts);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, bytes, { flag: "wx", mode: 0o600 });
  }
  return { commit, output };
}
