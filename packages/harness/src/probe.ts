import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import type {
  AuthSourceKind,
  HarnessCapabilities,
  HarnessDegradedControl,
  HarnessProbeResult,
  HarnessProfile,
  HarnessTransportKind,
} from "../../contracts/src/index.ts";
import { appFile } from "../../contracts/src/index.ts";
import { createProbeFolder, type AgentFolder } from "./review-folder.ts";
import { endOrphans, harnessCommand } from "./transports/types.ts";

export type ProbeEnv = {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  extraPaths?: string[];
  checkVersion?: boolean;
  keychainRefs?: ReadonlySet<string>;
};

const MB = 1024 * 1024;
/** A bigger program has no digest, so a custom agent gets no keys. `settings.grantProgramUnchecked` names this limit. */
const DIGEST_LIMIT = 256 * MB;
/**
 * A built-in agent needs no approval: its digest only shows that its last check is out of date. Many of them have more
 * than 100 MB, and the host would stand still for all of them at once when a window connects.
 */
const BUILTIN_DIGEST_LIMIT = 64 * MB;

/** The last digest of each program, and the state of the file that it was made of. */
const keptDigests = new Map<string, { state: string; digest: string }>();

/** Size and `mtime` alone are easy to keep when a file is replaced. `ctime` and `ino` are not, but it is possible. */
const fileState = (stat: fs.BigIntStats) => [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join();

/**
 * The clock of a file system goes in steps, of up to 2 s on FAT. A file that is written twice within a step has the same
 * state both times, so the digest of a file that has only just changed is not kept.
 */
const SETTLED_MS = 3000;

/**
 * The digest of the program as it is now, or null when it is missing, cannot be read or is too big. It always reads the
 * whole file, which takes about 40 ms for the 90 MB of Node: ask it before an agent gets keys.
 */
export function computeExecutableDigest(binPath: string | null): string | null {
  if (!binPath) return null;
  keptDigests.delete(binPath);
  let fd: number | undefined;
  try {
    // Before the file is read: if it changes meanwhile, the digest is kept for a state that is gone.
    const now = Date.now();
    const stat = fs.statSync(binPath, { bigint: true });
    if (!stat.isFile() || stat.size > DIGEST_LIMIT) return null;
    fd = fs.openSync(binPath, "r");
    const hash = createHash("sha256");
    const piece = Buffer.allocUnsafe(MB);
    let total = 0;
    for (let read = fs.readSync(fd, piece); read > 0; read = fs.readSync(fd, piece)) {
      total += read;
      if (total > DIGEST_LIMIT) return null;
      hash.update(piece.subarray(0, read));
    }
    const digest = hash.digest("hex");
    const changed = Math.max(Number(stat.mtimeMs), Number(stat.ctimeMs));
    if (now - changed > SETTLED_MS) keptDigests.set(binPath, { state: fileState(stat), digest });
    return digest;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The same for what is only shown. It reads the file again only when its state has changed. */
function keptExecutableDigest(binPath: string, limit: number): string | null {
  try {
    const stat = fs.statSync(binPath, { bigint: true });
    if (stat.size > limit) return null;
    const kept = keptDigests.get(binPath);
    if (kept?.state === fileState(stat)) return kept.digest;
  } catch {
    return null;
  }
  return computeExecutableDigest(binPath);
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutable(
  nameOrPath: string,
  searchSubdirs: string[] = [],
  opts: ProbeEnv = {},
): string | null {
  if (!nameOrPath) return null;
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? os.homedir();

  // A Kimi CLI that a developer installed in the .tools folder of this repository.
  if (nameOrPath === "kimi") {
    const localKimi = appFile(".tools/node_modules/@moonshot-ai/kimi-code/dist/main.mjs");
    if (fs.existsSync(localKimi)) return localKimi;
  }

  const isAbs = path.isAbsolute(nameOrPath);
  const exts =
    process.platform === "win32" ? (/\.[a-z0-9]+$/i.test(nameOrPath) ? [""] : [".exe", ".cmd", ".bat", ".mjs"]) : [""];

  if (isAbs) {
    for (const ext of exts) {
      const candidate = nameOrPath.endsWith(ext) ? nameOrPath : nameOrPath + ext;
      if (isExecutableFile(candidate)) return candidate;
    }
    return null;
  }

  const dirs: string[] = [];
  if (opts.extraPaths) dirs.push(...opts.extraPaths);
  const pathEnv = env.PATH || env.Path || "";
  for (const seg of pathEnv.split(path.delimiter)) {
    if (seg.trim()) dirs.push(seg.trim());
  }
  for (const sub of searchSubdirs) {
    dirs.push(path.join(home, sub));
  }
  if (process.platform === "win32") {
    if (env.APPDATA) dirs.push(path.join(env.APPDATA, "npm"));
    if (env.LOCALAPPDATA) {
      dirs.push(path.join(env.LOCALAPPDATA, "pnpm"));
      dirs.push(path.join(env.LOCALAPPDATA, "Programs", "ZCode"));
    }
  }
  dirs.push(path.join(home, ".local", "bin"), path.join(home, ".cargo", "bin"));

  const seen = new Set<string>();
  for (const dir of dirs) {
    const norm = process.platform === "win32" ? dir.toLowerCase() : dir;
    if (seen.has(norm)) continue;
    seen.add(norm);
    for (const ext of exts) {
      const candidate = path.join(dir, nameOrPath + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/** How long an agent may take to say its version. */
const VERSION_TIMEOUT_MS = 5000;

function readVersion(binPath: string): { ok: boolean; version: string | null } {
  // The agent starts in an empty folder, and these variables name another one.
  const env = { ...process.env };
  for (const name of ["PWD", "OLDPWD", "INIT_CWD"]) delete env[name];
  let start: ReturnType<typeof harnessCommand>;
  let folder: AgentFolder;
  try {
    start = harnessCommand(binPath, ["--version"], env);
    folder = createProbeFolder();
  } catch {
    // Its path cannot be passed safely, or there is no temporary folder. The start of a session says why.
    return { ok: false, version: null };
  }
  const from = Date.now();
  const r = spawnSync(start.command, start.args, {
    ...start.options,
    cwd: folder.dir,
    encoding: "utf8",
    timeout: VERSION_TIMEOUT_MS,
  });
  if (process.platform === "win32" && (r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
    // Only the first process has ended. Of a batch file that is the cmd.exe, and the agent still holds the folder.
    void endOrphans(r.pid, { from, to: Date.now() }).then(folder.remove);
  } else {
    folder.removeSoon();
  }
  const isScript = binPath.endsWith(".mjs") || binPath.endsWith(".js");
  if (r.error && !isScript) return { ok: false, version: null };
  const firstLine = (r.stdout || r.stderr || "").trim().split(/\r?\n/)[0]?.trim() || null;
  return { ok: r.status === 0 || (!isScript && Boolean(firstLine)), version: firstLine };
}

function detectNativeAppInstall(profile: HarnessProfile, home: string, env: NodeJS.ProcessEnv): string | null {
  if (profile.id === "zcode") {
    const candidates = [
      path.join(home, "Applications", "ZCode.app"),
      "/Applications/ZCode.app",
      ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, "Programs", "ZCode", "ZCode.exe")] : []),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return null;
}

function detectAuth(
  profile: HarnessProfile,
  home: string,
  env: NodeJS.ProcessEnv,
  keychainRefs?: ReadonlySet<string>,
): { status: "ready" | "needs-login" | "unknown"; hint: string; activeSource: AuthSourceKind } {
  // P1-01 Priority 1: OS Keychain
  if (keychainRefs && keychainRefs.size > 0) {
    for (const key of profile.envRefs) {
      if (keychainRefs.has(key)) {
        return {
          status: "ready",
          hint: `Credential stored in OS Keychain (${key})`,
          activeSource: "keychain",
        };
      }
    }
  }
  // P1-01 Priority 2: Explicitly allowed environment variable
  for (const key of profile.envRefs) {
    if (typeof env[key] === "string" && env[key]!.trim().length > 0) {
      return {
        status: "ready",
        hint: `Environment variable ${key} is set`,
        activeSource: "env",
      };
    }
  }
  const authFilesById: Record<string, string[]> = {
    codex: [path.join(home, ".codex", "auth.json")],
    "claude-code": [path.join(home, ".claude", ".credentials.json"), path.join(home, ".claude.json")],
    opencode: [
      path.join(home, ".local", "share", "opencode", "auth.json"),
      path.join(home, ".local", "share", "opencode", "opencode.db"),
      path.join(home, ".config", "opencode", "service.json"),
    ],
    antigravity: [
      path.join(home, ".gemini", "antigravity-cli", "settings.json"),
      path.join(home, ".gemini", "antigravity", "config"),
      path.join(home, ".gemini", "antigravity"),
      path.join(home, "AppData", "Roaming", "Antigravity", "Preferences"),
    ],
    kimi: [
      path.join(home, ".kimi-code", "credentials"),
      path.join(home, ".kimi-code", "config.toml"),
      path.join(home, ".kimi", "config.toml"),
      path.join(home, ".kimi", "credentials.json"),
    ],
    minimax: [
      path.join(home, ".minimax", "auth"),
      path.join(home, ".minimax", "config.yaml"),
      path.join(home, ".minimax-code", "config.json"),
      path.join(home, ".minimax-code", "auth.json"),
    ],
    zcode: [
      path.join(home, ".zcode", "auth.json"),
      path.join(home, ".zcode", "config.json"),
      path.join(home, ".zcode", "cli", "config.json"),
    ],
    deepseek: [
      path.join(home, ".dsh", ".credentials.yaml"),
      path.join(home, ".dsh", "config.toml"),
      path.join(home, ".dsh", "config.json"),
    ],
    qoder: [
      path.join(home, ".qoder", ".auth"),
      path.join(home, ".qoder", "config.json"),
      path.join(home, ".qoder", "auth.json"),
    ],
    cursor: [path.join(home, ".cursor", "cli-config.json")],
  };
  for (const file of authFilesById[profile.id] ?? []) {
    if (fs.existsSync(file)) {
      return { status: "ready", hint: "Local CLI credentials/config detected", activeSource: "vendor-cli" };
    }
  }
  if (profile.envRefs.length > 0) {
    return {
      status: "needs-login",
      hint: `Sign in via ${profile.name} CLI or configure ${profile.envRefs.join(" / ")}`,
      activeSource: "none",
    };
  }
  return {
    status: "unknown",
    hint: "Custom ACP profile; authentication verified on first session",
    activeSource: "none",
  };
}

export function capabilitiesForTransport(transport: HarnessTransportKind | null): {
  capabilities: HarnessCapabilities;
  degraded: HarnessDegradedControl[];
} {
  if (transport === "acp") {
    return {
      capabilities: {
        streaming: true,
        toolCalls: true,
        approvals: true,
        steering: false,
        cancellation: true,
        resume: true,
        usage: true,
        subagents: false,
        modelPinning: true,
        rawWireInspection: true,
      },
      degraded: [
        { control: "steering", reason: "ACP v1 cancels and starts a follow-up turn instead of mid-turn steer" },
        { control: "subagents", reason: "Sub-agent delegation is orchestrated by ADEPT host sessions" },
      ],
    };
  }
  if (transport === "codex-app-server") {
    return {
      capabilities: {
        streaming: true,
        toolCalls: true,
        approvals: true,
        steering: false,
        cancellation: true,
        resume: true,
        usage: true,
        subagents: false,
        modelPinning: true,
        rawWireInspection: true,
      },
      degraded: [
        { control: "steering", reason: "Codex app-server uses turn/interrupt followed by a new turn" },
        { control: "subagents", reason: "Sub-agent delegation is orchestrated by ADEPT host sessions" },
      ],
    };
  }
  if (transport === "stream-json") {
    return {
      capabilities: {
        streaming: true,
        toolCalls: true,
        approvals: false,
        steering: false,
        cancellation: true,
        resume: false,
        usage: true,
        subagents: false,
        modelPinning: true,
        rawWireInspection: true,
      },
      degraded: [
        {
          control: "approvals",
          reason:
            "Native stream-json print mode has no interactive approval callback; install ACP bridge for interactive approvals",
        },
        { control: "steering", reason: "Stream-json mode does not support mid-turn steering" },
        { control: "resume", reason: "Install ACP bridge for stateful session resume" },
        { control: "subagents", reason: "Sub-agent delegation is orchestrated by ADEPT host sessions" },
      ],
    };
  }
  return {
    capabilities: {
      streaming: false,
      toolCalls: false,
      approvals: false,
      steering: false,
      cancellation: false,
      resume: false,
      usage: false,
      subagents: false,
      modelPinning: false,
      rawWireInspection: false,
    },
    degraded: [{ control: "streaming", reason: "Harness CLI or bridge is not installed" }],
  };
}

export function probeHarnessProfile(profile: HarnessProfile, opts: ProbeEnv = {}): HarnessProbeResult {
  const env = opts.env ?? process.env;
  const home = opts.homeDir ?? os.homedir();
  const checkVersion = opts.checkVersion ?? true;
  const hasSeparateBridge = Boolean(profile.nativeBinary && profile.nativeBinary !== profile.executable);

  const primaryPath = resolveExecutable(profile.executable, profile.searchSubdirs, opts);
  const nativePath = hasSeparateBridge
    ? (resolveExecutable(profile.nativeBinary!, profile.searchSubdirs, opts) ??
      detectNativeAppInstall(profile, home, env))
    : primaryPath;
  const fallbackPath = profile.fallbackExecutable
    ? resolveExecutable(profile.fallbackExecutable, profile.searchSubdirs, opts)
    : null;

  let cliStatus: "found" | "missing" | "broken" = "missing";
  let cliPath: string | null = null;
  let cliVersion: string | null = null;

  let bridgeStatus: "not-needed" | "found" | "missing" = hasSeparateBridge ? "missing" : "not-needed";
  let bridgePath: string | null = null;
  let bridgeVersion: string | null = null;

  if (hasSeparateBridge) {
    if (nativePath) {
      cliStatus = "found";
      cliPath = nativePath;
      if (checkVersion && !nativePath.endsWith(".app") && !nativePath.endsWith("ZCode.exe")) {
        const v = readVersion(nativePath);
        cliVersion = v.version;
      }
    }
    if (primaryPath) {
      bridgeStatus = "found";
      bridgePath = primaryPath;
      if (checkVersion) {
        const v = readVersion(primaryPath);
        bridgeVersion = v.version;
      }
      if (!cliPath) {
        cliStatus = "found";
        cliPath = primaryPath;
        cliVersion = bridgeVersion;
      }
    }
  } else if (primaryPath) {
    cliStatus = "found";
    cliPath = primaryPath;
    if (checkVersion) {
      const v = readVersion(primaryPath);
      cliVersion = v.version;
      if (!v.ok && !v.version) cliStatus = "broken";
    }
  }

  let effectiveTransport: HarnessTransportKind | null = null;
  if (primaryPath) {
    effectiveTransport = profile.transport;
  } else if (fallbackPath && profile.fallbackTransport) {
    effectiveTransport = profile.fallbackTransport;
    if (cliStatus === "missing") {
      cliStatus = "found";
      cliPath = fallbackPath;
      if (checkVersion) {
        cliVersion = readVersion(fallbackPath).version;
      }
    }
  }

  const auth = detectAuth(profile, home, env, opts.keychainRefs);
  const resolvedExecutableForDigest =
    (effectiveTransport === profile.fallbackTransport ? fallbackPath : primaryPath) ?? cliPath;
  const executableDigest = resolvedExecutableForDigest
    ? keptExecutableDigest(resolvedExecutableForDigest, profile.builtin ? BUILTIN_DIGEST_LIMIT : DIGEST_LIMIT)
    : null;
  const { capabilities, degraded } = capabilitiesForTransport(effectiveTransport);
  const degradedControls = [...degraded];
  if (bridgeStatus === "missing" && cliStatus === "found") {
    degradedControls.unshift({
      control: "approvals",
      reason: `CLI found (${cliPath}), but required ACP bridge '${profile.executable}' is missing`,
    });
  }

  const ready =
    effectiveTransport !== null &&
    cliStatus === "found" &&
    (bridgeStatus !== "missing" || effectiveTransport === profile.fallbackTransport) &&
    auth.status !== "needs-login";

  return {
    profileId: profile.id,
    name: profile.name,
    builtin: profile.builtin,
    tier: profile.tier,
    cliStatus,
    cliPath,
    cliVersion,
    bridgeStatus,
    bridgePath,
    bridgeVersion,
    authStatus: auth.status,
    authHint: auth.hint,
    activeSource: auth.activeSource,
    executableDigest,
    effectiveTransport,
    capabilities,
    degradedControls,
    ready,
  };
}
