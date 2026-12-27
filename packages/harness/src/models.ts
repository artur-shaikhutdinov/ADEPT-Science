import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";
import type { DiscoveredModel, HarnessModelsResult, HarnessProfile, HostConfig } from "../../contracts/src/index.ts";
import type { KeychainBackend } from "./keychain.ts";
import { buildHarnessEnv } from "./manager.ts";
import { probeHarnessProfile, type ProbeEnv } from "./probe.ts";
import { createProbeFolder } from "./review-folder.ts";
import { spawnHarnessProcess, stopHarnessProcess } from "./transports/types.ts";
import type { ModelHealthSnapshot } from "./model-health.ts";
import { arrayOrNull, field, isRecord, textOf } from "./json-field.ts";

// Model catalogs come from vendor CLIs and their cache files, whose formats change between versions. Nothing is
// validated up front: each value stays `unknown` and is read with `field()`, and a missing or differently typed field
// falls back as it always has.
//
// - `~/.codex/models_cache.json`: `{ models: [{ slug, display_name?, description?, visibility?, priority?,
//   supported_reasoning_levels?: [{ effort } | string], default_reasoning_level?, additional_speed_tiers? }] }`.
// - Codex app-server `model/list` result: `{ data | models: [{ id | model | slug, displayName | display_name | name?,
//   description?, supportedReasoningEfforts?: [{ reasoningEffort | effort } | string] }] }`.
// - ACP `session/new` result: `{ models?: { currentModelId?, availableModels?: [{ modelId | id, name | label?,
//   description?, reasoningEfforts?, thinkingVariants?, contextWindow (and spellings)? }] }, configOptions?: [{ id?,
//   category?, options?: [{ value | id, name | label? }] }] }`.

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

/** Ends the agent that was asked. The caller goes on only then, but its answer counts even if the agent cannot be ended. */
async function endProbe(child: ChildProcess): Promise<void> {
  try {
    await stopHarnessProcess(child);
  } catch (err) {
    console.error(`The agent of a model probe (${child.pid}) could not be ended: ${(err as Error).message}`);
  }
}

function readCodexModelsCache(homeDir: string): DiscoveredModel[] | null {
  const file = path.join(homeDir, ".codex", "models_cache.json");
  if (!fs.existsSync(file)) return null;
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    const cached = arrayOrNull(field(raw, "models"));
    if (!cached || cached.length === 0) return null;
    const visible = cached
      .filter(isRecord)
      .filter(m => typeof m.slug === "string" && m.visibility !== "hide")
      .sort((a, b) => Number(a.priority ?? 999) - Number(b.priority ?? 999));
    if (visible.length === 0) return null;
    const out: DiscoveredModel[] = [
      { id: "", label: "Codex Default", isDefault: true },
      ...visible.map(m => {
        const efforts = arrayOrNull(m.supported_reasoning_levels)
          ?.map(r => String(field(r, "effort") || r || "").trim())
          .filter(Boolean);
        const description = m.description;
        const defaultReasoning = m.default_reasoning_level;
        return {
          id: String(m.slug),
          label: String(m.display_name || m.slug),
          ...(typeof description === "string" ? { description } : {}),
          ...(efforts && efforts.length > 0 ? { reasoningEfforts: efforts } : {}),
          ...(typeof defaultReasoning === "string" ? { defaultReasoning } : {}),
          supportsFast: arrayOrNull(m.additional_speed_tiers)?.includes("fast") ?? false,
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
  let child: ChildProcess;
  try {
    child = spawnHarnessProcess(executable, ["app-server"], cwd, env);
  } catch {
    // It cannot be started safely. The start of a session says why.
    return null;
  }
  const rl = createInterface({ input: child.stdout! });
  child.stderr?.resume();

  return await new Promise<DiscoveredModel[] | null>(resolve => {
    let settled = false;
    const finish = (res: DiscoveredModel[] | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rl.close();
      void endProbe(child).then(() => resolve(res));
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
    // An agent can close its input early. The timeout or the close handler finishes it.
    child.stdin?.on("error", () => {});
    child.on("close", () => finish(null));
    rl.on("line", line => {
      try {
        const msg: unknown = JSON.parse(line);
        const id = field(msg, "id");
        if (id === 1 && !field(msg, "error")) {
          send({ jsonrpc: "2.0", method: "initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "model/list", params: { limit: 40 } });
        } else if (id === 2) {
          const items = arrayOrNull(field(msg, "result", "data") ?? field(msg, "result", "models") ?? []);
          if (!items || items.length === 0) return finish(null);
          // An entry of null or undefined made this reply unreadable before R1 (#61): it is ignored, as it was then.
          if (items.some(m => m == null)) return;
          const models: DiscoveredModel[] = [
            { id: "", label: "Codex Default", isDefault: true },
            ...items.map(m => {
              const description = field(m, "description");
              const efforts = arrayOrNull(field(m, "supportedReasoningEfforts"));
              return {
                id: textOf(field(m, "id") || field(m, "model") || field(m, "slug")),
                label: textOf(
                  field(m, "displayName") ||
                    field(m, "display_name") ||
                    field(m, "name") ||
                    field(m, "id") ||
                    field(m, "model"),
                ),
                ...(typeof description === "string" ? { description } : {}),
                ...(efforts
                  ? {
                      reasoningEfforts: efforts
                        .map(e => textOf(field(e, "reasoningEffort") || field(e, "effort") || e || ""))
                        .filter(Boolean),
                    }
                  : {}),
              };
            }),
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

/** More than any list of models. */
const MAX_MODEL_LIST = 1024 * 1024;

/** What an agent prints, or null if this is not all: it failed, printed too much, or did not end in time. */
async function outputOf(
  executable: string,
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): Promise<string | null> {
  let child: ChildProcess;
  try {
    child = spawnHarnessProcess(executable, args, cwd, env);
  } catch {
    // It cannot be started safely. The start of a session says why.
    return null;
  }
  return await new Promise<string | null>(resolve => {
    let output = "";
    let settled = false;
    const finish = (res: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      void endProbe(child).then(() => resolve(res));
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    child.on("error", () => finish(null));
    child.on("close", code => finish(code === 0 ? output : null));
    // An agent can close its input early. The close handler finishes it.
    child.stdin?.on("error", () => {});
    child.stdin?.end();
    child.stderr?.resume();
    child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk;
      if (output.length > MAX_MODEL_LIST) finish(null);
    });
  });
}

async function queryOpenCodeModels(
  executable: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<DiscoveredModel[] | null> {
  const output = await outputOf(executable, ["models"], cwd, env, 8000);
  if (!output) return null;
  const lines = output
    // The last line counts without a line break too: the list is only here if the agent has ended well.
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith("#") && /^[a-z0-9._-]+\/[a-z0-9._:/-]+$/i.test(l));
  if (lines.length === 0) return null;
  const unique = [...new Set(lines)].slice(0, 80);
  return [{ id: "", label: "OpenCode Default", isDefault: true }, ...unique.map(id => ({ id, label: id }))];
}

function extractContextWindow(m: unknown): number | undefined {
  const raw =
    field(m, "contextWindow") ??
    field(m, "context_window") ??
    field(m, "maxContextTokens") ??
    field(m, "max_context_tokens") ??
    field(m, "contextLength") ??
    field(m, "context_length") ??
    field(m, "meta", "contextWindow") ??
    field(m, "meta", "context_window");
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}

export function parseAcpSessionModels(profile: HarnessProfile, sessionResult: unknown): HarnessModelsResult {
  const configOptions = arrayOrNull(field(sessionResult, "configOptions"));
  const models: DiscoveredModel[] = [{ id: "", label: `${profile.name} Default`, isDefault: true }];
  const seen = new Set<string>([""]);
  let sharedEfforts: string[] | undefined;
  let sharedThinking: string[] | undefined;

  if (configOptions) {
    for (const opt of configOptions) {
      const idStr = textOf(field(opt, "id") || "");
      const cat = textOf(field(opt, "category") || "");
      const options = arrayOrNull(field(opt, "options"));
      if ((cat === "thought_level" || /reason|effort/i.test(idStr)) && options) {
        sharedEfforts = options.map(o => textOf(field(o, "value") || field(o, "id") || "")).filter(Boolean);
      }
      if (/think/i.test(idStr) && options) {
        sharedThinking = options
          .map(o => textOf(field(o, "name") || field(o, "value") || field(o, "id") || ""))
          .filter(Boolean);
      }
    }
  }

  const avail = arrayOrNull(field(sessionResult, "models", "availableModels"));
  const currentId = textOf(field(sessionResult, "models", "currentModelId") || "").trim();
  const pushModel = (m: unknown, rawId: string, rawLabel: string) => {
    const id = rawId.trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    const ctx = extractContextWindow(m);
    const modelEfforts = arrayOrNull(field(m, "reasoningEfforts"))?.map(textOf).filter(Boolean) ?? sharedEfforts;
    const modelThinking = arrayOrNull(field(m, "thinkingVariants"))?.map(textOf).filter(Boolean) ?? sharedThinking;
    const description = field(m, "description");
    models.push({
      id,
      label: rawLabel.trim() || id,
      ...(typeof description === "string" && description.trim() ? { description: description.trim() } : {}),
      ...(id === currentId ? { isDefault: true } : {}),
      ...(ctx ? { contextWindow: ctx } : {}),
      ...(modelEfforts && modelEfforts.length > 0 ? { reasoningEfforts: modelEfforts } : {}),
      ...(modelThinking && modelThinking.length > 0 ? { thinkingVariants: modelThinking } : {}),
    });
  };

  if (avail) {
    for (const m of avail) {
      const modelId = field(m, "modelId") || field(m, "id");
      pushModel(m, textOf(modelId || ""), textOf(field(m, "name") || field(m, "label") || modelId || ""));
    }
  }

  if (configOptions) {
    for (const opt of configOptions) {
      const options = arrayOrNull(field(opt, "options"));
      if ((field(opt, "category") === "model" || field(opt, "id") === "model") && options) {
        for (const o of options) {
          const value = field(o, "value") || field(o, "id");
          pushModel(o, textOf(value || ""), textOf(field(o, "name") || field(o, "label") || value || ""));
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
  let child: ChildProcess;
  try {
    child = spawnHarnessProcess(executable, args, cwd, env);
  } catch (err) {
    return defaultOnly(profile, "default_only", (err as Error).message);
  }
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
      void endProbe(child).then(() => resolve(res));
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
    // An agent can close its input early. The timeout or the close handler finishes it.
    child.stdin?.on("error", () => {});
    child.on("close", () =>
      finish(defaultOnly(profile, "default_only", stderrBuf.trim() ? stderrBuf.trim().slice(0, 240) : undefined)),
    );

    rl.on("line", line => {
      try {
        const msg: unknown = JSON.parse(line);
        const id = field(msg, "id");
        const error = field(msg, "error");
        if (id === 1) {
          if (error) {
            const em = textOf(field(error, "message") || "");
            return finish(defaultOnly(profile, /auth|login|unauth/i.test(em) ? "auth_required" : "default_only", em));
          }
          send({ jsonrpc: "2.0", id: 2, method: "session/new", params: { cwd, mcpServers: [] } });
        } else if (id === 2) {
          if (error) {
            const em = textOf(field(error, "message") || "");
            return finish(
              defaultOnly(profile, /auth|login|unauth|-32000/i.test(em) ? "auth_required" : "default_only", em),
            );
          }
          finish(parseAcpSessionModels(profile, field(msg, "result")));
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

/** Asks an agent something in an empty folder: in any other it could read the settings of a project there. */
async function inEmptyFolder<T>(ask: (cwd: string) => Promise<T>): Promise<T> {
  const folder = createProbeFolder();
  try {
    return await ask(folder.dir);
  } finally {
    // By now the agent has ended, if it can be ended at all.
    await folder.remove();
  }
}

export async function discoverHarnessModels(
  profile: HarnessProfile,
  probeEnv: ProbeEnv = {},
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
    const live = await inEmptyFolder(cwd => queryCodexAppServerModels(execPath, cwd, env));
    if (live && live.length > 1) {
      return enrichWithHealth({ profileId: profile.id, status: "live", models: live });
    }
    return enrichWithHealth(defaultOnly(profile, "default_only"));
  }

  if (profile.id === "opencode") {
    const oc = await inEmptyFolder(cwd => queryOpenCodeModels(execPath, cwd, env));
    if (oc && oc.length > 1) {
      return enrichWithHealth({ profileId: profile.id, status: "live", models: oc });
    }
  }

  if (probe.effectiveTransport === "acp") {
    return enrichWithHealth(
      await inEmptyFolder(cwd =>
        queryAcpModels(profile, execPath, profile.arguments, cwd, env, opts.timeoutMs ?? 25_000),
      ),
    );
  }

  return enrichWithHealth(defaultOnly(profile, "default_only"));
}
