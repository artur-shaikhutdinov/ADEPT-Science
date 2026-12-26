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
import { batchFileCommand, isBatchFile } from "./transports/batch-file.ts";

export type ProbeEnv = {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  extraPaths?: string[];
  checkVersion?: boolean;
  keychainRefs?: ReadonlySet<string>;
};

export function computeExecutableDigest(binPath: string | null): string | null {
  if (!binPath) return null;
  try {
    const stat = fs.statSync(binPath);
    if (!stat.isFile() || stat.size > 64 * 1024 * 1024) return null;
    return createHash("sha256").update(fs.readFileSync(binPath)).digest("hex");
  } catch {
    return null;
  }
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

  // Special project-local Kimi CLI support under .tools/node_modules
  if (nameOrPath === "kimi") {
    const localKimi = path.resolve(".tools/node_modules/@moonshot-ai/kimi-code/dist/main.mjs");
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

function readVersion(binPath: string): { ok: boolean; version: string | null } {
  if (binPath.endsWith(".mjs") || binPath.endsWith(".js")) {
    const r = spawnSync(process.execPath, [binPath, "--version"], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    });
    const out = (r.stdout || r.stderr || "").trim().split(/\r?\n/)[0] || null;
    return { ok: r.status === 0, version: out };
  }
  let start: { command: string; args: string[]; windowsVerbatimArguments?: boolean };
  try {
    start = isBatchFile(binPath) ? batchFileCommand(binPath, ["--version"]) : { command: binPath, args: ["--version"] };
  } catch {
    // Its path cannot be passed safely. The start of a session says why.
    return { ok: false, version: null };
  }
  const r = spawnSync(start.command, start.args, {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true,
    windowsVerbatimArguments: start.windowsVerbatimArguments,
  });
  if (r.error) return { ok: false, version: null };
  const firstLine = (r.stdout || r.stderr || "").trim().split(/\r?\n/)[0]?.trim() || null;
  return { ok: r.status === 0 || Boolean(firstLine), version: firstLine };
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
  const executableDigest = resolvedExecutableForDigest ? computeExecutableDigest(resolvedExecutableForDigest) : null;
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
