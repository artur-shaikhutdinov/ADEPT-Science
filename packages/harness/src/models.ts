import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import type { DiscoveredModel, HarnessModelsResult, HarnessProfile, HostConfig } from "../../contracts/src/index.ts";
import type { KeychainBackend } from "./keychain.ts";
import { buildHarnessEnv } from "./manager.ts";
import { probeHarnessProfile, type ProbeEnv } from "./probe.ts";
import { spawnHarnessProcess } from "./transports/types.ts";
import type { ModelHealthSnapshot } from "./model-health.ts";

export type DiscoverModelsOptions = {
  keychain?: KeychainBackend | null;
  policy?: HostConfig | null;
  timeoutMs?: number;
};

/**
 * Reads configured default model from ~/.codex/config.toml (strictly read-only).
 */
export function readCodexConfiguredDefault(homeDir: string): string | null {
  const cfgPath = path.join(homeDir, ".codex", "config.toml");
  try {
    if (!fs.existsSync(cfgPath)) return null;
    const text = fs.readFileSync(cfgPath, "utf8");
    const m = text.match(/^\s*model\s*=\s*["']([^"']+)["']/m);
    return m?.[1]?.trim() || null;
  } catch {
    return null;
  }
}

function defaultOnly(
  profile: HarnessProfile,
  status: HarnessModelsResult["status"],
  message?: string,
): HarnessModelsResult {
  return {
    profileId: profile.id,
    status,
    models: [{ id: "", label: `${profile.name} Default`, isDefault: true }],
    ...(message ? { message } : {}),
  };
}

function killTree(pid: number | undefined) {
  if (!pid) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true });
  } else {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // The process may already have exited.
    }
  }
}

function readCodexModelsCache(homeDir: string): DiscoveredModel[] | null {
  const file = path.join(homeDir, ".codex", "models_cache.json");
  if (!fs.existsSync(file)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Array.isArray(raw?.models) || raw.models.length === 0) return null;
    const visible = raw.models
      .filter((m: any) => m && typeof m.slug === "string" && m.visibility !== "hide")
      .sort((a: any, b: any) => Number(a.priority ?? 999) - Number(b.priority ?? 999));
    if (visible.length === 0) return null;
    const out: DiscoveredModel[] = [
      { id: "", label: "Codex Default", isDefault: true },
      ...visible.map((m: any) => {
        const efforts = Array.isArray(m.supported_reasoning_levels)
          ? m.supported_reasoning_levels.map((r: any) => String(r?.effort || r || "").trim()).filter(Boolean)
          : undefined;
        return {
          id: String(m.slug),
          label: String(m.display_name || m.slug),
          ...(typeof m.description === "string" ? { description: m.description } : {}),
          ...(efforts && efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
          ...(typeof m.default_reasoning_level === "string" ? { defaultReasoning: m.default_reasoning_level } : {}),
          supportsFast: Array.isArray(m.additional_speed_tiers) && m.additional_speed_tiers.includes("fast"),
        };
      }),
    ];
    return out;
  } catch {
    return null;
  }
}

async function queryCodexAppServerModels(
  executable: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<DiscoveredModel[] | null> {
  const child = spawnHarnessProcess(executable, ["app-server"], cwd, env);
  const rl = createInterface({ input: child.stdout! });
  child.stderr?.resume();

  return await new Promise<DiscoveredModel[] | null>(resolve => {
    let settled = false;
    const finish = (res: DiscoveredModel[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      killTree(child.pid);
      resolve(res);
    };
    const timer = setTimeout(() => finish(null), 5000);
    const send = (pkt: unknown) => {
      try {
        child.stdin?.write(JSON.stringify(pkt) + "\n");
      } catch {
        // The probe process may already have exited; the timeout or close handler finishes it.
      }
    };
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    rl.on("line", line => {
      try {
        const msg = JSON.parse(line);
        if (msg.id === 1 && !msg.error) {
          send({ jsonrpc: "2.0", method: "initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "model/list", params: { limit: 40 } });
        } else if (msg.id === 2) {
          const items = msg.result?.data ?? msg.result?.models ?? [];
          if (!Array.isArray(items) || items.length === 0) return finish(null);
          const models: DiscoveredModel[] = [
            { id: "", label: "Codex Default", isDefault: true },
            ...items.map((m: any) => ({
              id: String(m.id || m.model || m.slug),
              label: String(m.displayName || m.display_name || m.name || m.id || m.model),
              ...(typeof m.description === "string" ? { description: m.description } : {}),
              ...(Array.isArray(m.supportedReasoningEfforts)
                ? {
                    reasoningEfforts: m.supportedReasoningEfforts
                      .map((e: any) => String(e?.reasoningEffort || e?.effort || e || ""))
                      .filter(Boolean),
                  }
                : {}),
            })),
          ];
          finish(models);
        }
      } catch {
        // Not a JSON-RPC line (for example a log line): ignore it and wait for the next one.
      }
    });
    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "adept-science", version: "0.0.1" }, capabilities: { experimentalApi: true } },
    });
  });
}

function queryOpenCodeModels(executable: string, env: NodeJS.ProcessEnv): DiscoveredModel[] | null {
  const res = spawnSync(executable, ["models"], {
    encoding: "utf8",
    timeout: 8000,
    env,
    windowsHide: true,
  });
  if (res.status !== 0 || !res.stdout) return null;
  const lines = res.stdout
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith("#") && /^[a-z0-9._-]+\/[a-z0-9._:/-]+$/i.test(l));
  if (lines.length === 0) return null;
  const unique = [...new Set(lines)].slice(0, 80);
  return [{ id: "", label: "OpenCode Default", isDefault: true }, ...unique.map(id => ({ id, label: id }))];
}

function extractContextWindow(m: any): number | undefined {
  const raw =
    m?.contextWindow ??
    m?.context_window ??
    m?.maxContextTokens ??
    m?.max_context_tokens ??
    m?.contextLength ??
    m?.context_length ??
    m?.meta?.contextWindow ??
    m?.meta?.context_window;
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

export function parseAcpSessionModels(profile: HarnessProfile, sessionResult: unknown): HarnessModelsResult {
  const result = (sessionResult && typeof sessionResult === "object" ? sessionResult : {}) as any;
  const models: DiscoveredModel[] = [{ id: "", label: `${profile.name} Default`, isDefault: true }];
  const seen = new Set<string>([""]);
  let sharedEfforts: string[] | undefined;
  let sharedThinking: string[] | undefined;

  if (Array.isArray(result.configOptions)) {
    for (const opt of result.configOptions) {
      const idStr = String(opt?.id || "");
      const cat = String(opt?.category || "");
      if ((cat === "thought_level" || /reason|effort/i.test(idStr)) && Array.isArray(opt.options)) {
        sharedEfforts = opt.options.map((o: any) => String(o?.value || o?.id || "")).filter(Boolean);
      }
      if (/think/i.test(idStr) && Array.isArray(opt.options)) {
        sharedThinking = opt.options.map((o: any) => String(o?.name || o?.value || o?.id || "")).filter(Boolean);
      }
    }
  }

  const avail = result.models?.availableModels;
  const currentId = String(result.models?.currentModelId || "").trim();
  const pushModel = (m: any, rawId: string, rawLabel: string) => {
    const id = rawId.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const ctx = extractContextWindow(m);
    const modelEfforts = Array.isArray(m?.reasoningEfforts)
      ? m.reasoningEfforts.map(String).filter(Boolean)
      : sharedEfforts;
    const modelThinking = Array.isArray(m?.thinkingVariants)
      ? m.thinkingVariants.map(String).filter(Boolean)
      : sharedThinking;
    models.push({
      id,
      label: rawLabel.trim() || id,
      ...(typeof m?.description === "string" && m.description.trim() ? { description: m.description.trim() } : {}),
      ...(id === currentId ? { isDefault: true } : {}),
      ...(ctx ? { contextWindow: ctx } : {}),
      ...(modelEfforts && modelEfforts.length > 0 ? { reasoningEfforts: modelEfforts } : {}),
      ...(modelThinking && modelThinking.length > 0 ? { thinkingVariants: modelThinking } : {}),
    });
  };

  if (Array.isArray(avail)) {
    for (const m of avail) {
      pushModel(m, String(m?.modelId || m?.id || ""), String(m?.name || m?.label || m?.modelId || m?.id || ""));
    }
  }

  if (Array.isArray(result.configOptions)) {
    for (const opt of result.configOptions) {
      if ((opt?.category === "model" || opt?.id === "model") && Array.isArray(opt.options)) {
        for (const o of opt.options) {
          pushModel(o, String(o?.value || o?.id || ""), String(o?.name || o?.label || o?.value || o?.id || ""));
        }
      }
    }
  }

  // Update Default entry label if currentModelId is known
  if (currentId) {
    const matched = models.find(m => m.id === currentId);
    models[0] = {
      ...models[0],
      label: `${profile.name} Default (${matched?.label || currentId})`,
    };
  }

  return {
    profileId: profile.id,
    status: models.length > 1 ? "live" : "default_only",
    models,
    ...(currentId ? { configuredDefaultModel: currentId } : {}),
  };
}

async function queryAcpModels(
  profile: HarnessProfile,
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 25_000,
): Promise<HarnessModelsResult> {
  const child = spawnHarnessProcess(executable, args, cwd, env);
  const rl = createInterface({ input: child.stdout! });
  let stderrBuf = "";
  child.stderr?.on("data", chunk => {
    stderrBuf = (stderrBuf + String(chunk)).slice(-1024);
  });

  return await new Promise<HarnessModelsResult>(resolve => {
    let settled = false;
    const finish = (res: HarnessModelsResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      killTree(child.pid);
      resolve(res);
    };
    const effectiveTimeout = Math.max(250, timeoutMs);
    const timer = setTimeout(
      () =>
        finish(
          defaultOnly(
            profile,
            "timeout",
            `Timed out after ${Math.round(effectiveTimeout / 1000)}s waiting for ${profile.name} ACP model catalog`,
          ),
        ),
      effectiveTimeout,
    );
    const send = (pkt: unknown) => {
      try {
        child.stdin?.write(JSON.stringify(pkt) + "\n");
      } catch {
        // The probe process may already have exited; the timeout or close handler finishes it.
      }
    };
    child.on("error", err =>
      finish(defaultOnly(profile, "default_only", `Failed to launch ${profile.name}: ${err.message}`)),
    );
    child.on("close", () =>
      finish(defaultOnly(profile, "default_only", stderrBuf.trim() ? stderrBuf.trim().slice(0, 240) : undefined)),
    );

    rl.on("line", line => {
      try {
        const msg = JSON.parse(line);
        if (msg.id === 1) {
          if (msg.error) {
            const em = String(msg.error.message || "");
            return finish(defaultOnly(profile, /auth|login|unauth/i.test(em) ? "auth_required" : "default_only", em));
          }
          send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, mcpServers: [] } });
        } else if (msg.id === 2) {
          if (msg.error) {
            const em = String(msg.error.message || "");
            return finish(
              defaultOnly(profile, /auth|login|unauth|-32000/i.test(em) ? "auth_required" : "default_only", em),
            );
          }
          finish(parseAcpSessionModels(profile, msg.result));
        }
      } catch {
        // Not a JSON-RPC line (for example a log line): ignore it and wait for the next one.
      }
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: 1,
        clientInfo: { name: "adept-science", version: "0.0.1" },
        clientCapabilities: {},
      },
    });
  });
}

export async function discoverHarnessModels(
  profile: HarnessProfile,
  probeEnv: ProbeEnv = {},
  cwd: string = process.cwd(),
  healthSnapshot?: ModelHealthSnapshot | null,
  opts: DiscoverModelsOptions = {},
): Promise<HarnessModelsResult> {
  const keychainRefs = opts.keychain ? new Set(opts.keychain.listRefs()) : probeEnv.keychainRefs;
  const probe = probeHarnessProfile(profile, {
    ...probeEnv,
    ...(keychainRefs ? { keychainRefs } : {}),
    checkVersion: false,
  });
  const execPath = probe.bridgePath ?? probe.cliPath;
  if (probe.cliStatus === "missing" || !execPath) {
    return defaultOnly(profile, "not_installed", `${profile.name} CLI not found`);
  }

  // P1-4: Use the exact same isolated credential/environment resolution as HarnessManager.startSession()
  let env: NodeJS.ProcessEnv;
  try {
    env = buildHarnessEnv(
      profile,
      execPath,
      probeEnv.env ?? process.env,
      opts.keychain ?? null,
      opts.policy ?? null,
    ).env;
  } catch (err) {
    return defaultOnly(profile, "auth_required", (err as Error).message);
  }
  const homeDir = probeEnv.homeDir ?? os.homedir();

  const enrichWithHealth = (base: HarnessModelsResult): HarnessModelsResult => {
    const configured =
      base.configuredDefaultModel ?? (profile.id === "codex" ? readCodexConfiguredDefault(homeDir) : null);
    const verifiedModels = healthSnapshot?.verifiedModels ?? [];
    const unavailableModels = healthSnapshot?.unavailableModels ?? [];
    const unavailMap = new Map(unavailableModels.map(u => [u.id, u]));

    let resolvedDefaultModel: string | undefined;
    let defaultModelWarning: string | undefined;

    if (healthSnapshot?.lastVerifiedModel && !unavailMap.has(healthSnapshot.lastVerifiedModel)) {
      resolvedDefaultModel = healthSnapshot.lastVerifiedModel;
    } else if (configured && !unavailMap.has(configured)) {
      resolvedDefaultModel = configured;
    } else if (configured && unavailMap.has(configured)) {
      const reason = unavailMap.get(configured)!.reason;
      defaultModelWarning = `${configured}: ${reason}`;
    }

    const matchedLabel = resolvedDefaultModel
      ? base.models.find(m => m.id === resolvedDefaultModel)?.label || resolvedDefaultModel
      : undefined;

    const models = base.models.map(m => {
      if (m.id === "" && matchedLabel) {
        return { ...m, label: `${profile.name} Default (${matchedLabel})` };
      }
      return m;
    });

    return {
      ...base,
      models,
      ...(resolvedDefaultModel ? { resolvedDefaultModel } : {}),
      ...(configured ? { configuredDefaultModel: configured } : {}),
      ...(verifiedModels.length > 0 ? { verifiedModels } : {}),
      ...(unavailableModels.length > 0 ? { unavailableModels } : {}),
      ...(defaultModelWarning ? { defaultModelWarning } : {}),
    };
  };

  if (profile.id === "codex") {
    const cached = readCodexModelsCache(homeDir);
    if (cached && cached.length > 1) {
      return enrichWithHealth({ profileId: profile.id, status: "cache", models: cached });
    }
    const live = await queryCodexAppServerModels(execPath, cwd, env);
    if (live && live.length > 1) {
      return enrichWithHealth({ profileId: profile.id, status: "live", models: live });
    }
    return enrichWithHealth(defaultOnly(profile, "default_only"));
  }

  if (profile.id === "opencode") {
    const oc = queryOpenCodeModels(execPath, env);
    if (oc && oc.length > 1) {
      return enrichWithHealth({ profileId: profile.id, status: "live", models: oc });
    }
  }

  if (probe.effectiveTransport === "acp") {
    return enrichWithHealth(
      await queryAcpModels(profile, execPath, profile.arguments, cwd, env, opts.timeoutMs ?? 25_000),
    );
  }

  return enrichWithHealth(defaultOnly(profile, "default_only"));
}
