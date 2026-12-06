import * as fs from "node:fs";
import path from "node:path";
import {
  ServiceError,
  validateCustomAcpProfile,
  type HarnessProfile,
} from "../../contracts/src/index.ts";

export const BUILTIN_HARNESS_PROFILES: readonly HarnessProfile[] = [
  {
    id: "claude-code",
    name: "Claude Code",
    builtin: true,
    transport: "acp",
    executable: "claude-agent-acp",
    arguments: [],
    fallbackTransport: "stream-json",
    fallbackExecutable: "claude",
    fallbackArguments: ["--print", "--output-format", "stream-json", "--verbose"],
    nativeBinary: "claude",
    envRefs: ["ANTHROPIC_API_KEY"],
    searchSubdirs: [".claude/local", ".local/bin"],
    setupUrl: "https://docs.anthropic.com/en/docs/claude-code",
    tier: "tier-1",
  },
  {
    id: "codex",
    name: "Codex",
    builtin: true,
    transport: "codex-app-server",
    executable: "codex",
    arguments: ["app-server"],
    envRefs: ["OPENAI_API_KEY"],
    searchSubdirs: [".codex/bin", ".codex/plugins/.plugin-appserver", ".local/bin"],
    setupUrl: "https://github.com/openai/codex",
    tier: "tier-1",
  },
  {
    id: "opencode",
    name: "OpenCode",
    builtin: true,
    transport: "acp",
    executable: "opencode",
    arguments: ["acp"],
    fallbackTransport: "acp",
    fallbackExecutable: "opencode-cli",
    fallbackArguments: ["acp"],
    envRefs: [
      "ANTHROPIC_API_KEY",
      "OPENAI_API_KEY",
      "OPENROUTER_API_KEY",
      "GEMINI_API_KEY",
      "DEEPSEEK_API_KEY",
    ],
    searchSubdirs: [
      ".opencode/bin",
      "AppData/Local/Programs/ai.opencode.desktop/resources",
      ".local/bin",
    ],
    setupUrl: "https://opencode.ai",
    tier: "tier-1",
  },
  {
    id: "cursor",
    name: "Cursor",
    builtin: true,
    transport: "acp",
    executable: "agent",
    arguments: ["acp"],
    fallbackTransport: "stream-json",
    fallbackExecutable: "cursor-agent",
    fallbackArguments: ["--print", "--output-format", "stream-json", "--stream-partial-output"],
    nativeBinary: "cursor-agent",
    envRefs: ["CURSOR_API_KEY"],
    searchSubdirs: ["AppData/Local/cursor-agent", ".local/bin"],
    setupUrl: "https://cursor.com/install",
    tier: "tier-2",
  },
  {
    id: "antigravity",
    name: "Google Antigravity",
    builtin: true,
    transport: "acp",
    executable: "agy",
    arguments: ["acp"],
    envRefs: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    searchSubdirs: [
      ".gemini/antigravity/bin",
      "AppData/Local/agy/bin",
      "AppData/Roaming/Antigravity/bin",
      ".local/bin",
    ],
    setupUrl: "https://antigravity.google/cli",
    tier: "tier-1",
  },
  {
    id: "kimi",
    name: "Kimi Code",
    builtin: true,
    transport: "acp",
    executable: "kimi",
    arguments: ["acp"],
    envRefs: ["KIMI_API_KEY", "MOONSHOT_API_KEY"],
    searchSubdirs: [".kimi-code/bin", ".kimi/bin", ".local/bin"],
    setupUrl: "https://www.kimi.com/code/docs/en/kimi-code-cli/",
    tier: "tier-1",
  },
  {
    id: "minimax",
    name: "MiniMax Code",
    builtin: true,
    transport: "acp",
    executable: "mcode",
    arguments: ["acp"],
    envRefs: ["MINIMAX_API_KEY"],
    searchSubdirs: [".minimax-code", ".minimax-code/bin", ".minimax/bin", ".local/bin"],
    setupUrl: "https://github.com/MiniMax-AI/minimax-code",
    tier: "tier-1",
  },
  {
    id: "zcode",
    name: "ZCode",
    builtin: true,
    transport: "acp",
    executable: "zcode-acp-server",
    arguments: [],
    nativeBinary: "zcode",
    envRefs: ["ZHIPU_API_KEY", "ZAI_API_KEY"],
    searchSubdirs: [".zcode/runtime/bin", ".local/bin"],
    setupUrl: "https://github.com/william0wang/zcode-acp#install",
    tier: "tier-2",
  },
  {
    id: "deepseek",
    name: "DeepSeek Harness",
    builtin: true,
    transport: "acp",
    executable: "dsh",
    arguments: ["--profile", "acp"],
    envRefs: ["DEEPSEEK_API_KEY"],
    searchSubdirs: [
      ".dsh/bin",
      "AppData/Local/Programs/DeepSeek Harness/resources/runtime/cli/bin",
      "AppData/Local/Programs/DeepSeek Harness/resources/bin",
      ".local/bin",
    ],
    setupUrl: "https://github.com/deepseek-ai/deepseek-harness",
    tier: "tier-1",
  },
  {
    id: "qoder",
    name: "Qoder",
    builtin: true,
    transport: "acp",
    executable: "qodercli",
    arguments: ["--acp"],
    envRefs: ["QODER_API_KEY"],
    searchSubdirs: [".qoder/bin", ".local/bin"],
    setupUrl: "https://docs.qoder.com/cli/acp",
    tier: "tier-1",
  },
];

export class ProfileStore {
  private readonly filePath: string;
  private custom = new Map<string, HarnessProfile>();

  constructor(hostDir: string) {
    this.filePath = path.join(path.resolve(hostDir), "profiles.json");
    this.load();
  }

  private load() {
    this.custom.clear();
    if (!fs.existsSync(this.filePath)) return;
    const raw = JSON.parse(fs.readFileSync(this.filePath, "utf8"));
    if (Array.isArray(raw?.profiles)) {
      for (const entry of raw.profiles) {
        const validated = validateCustomAcpProfile(entry);
        this.custom.set(validated.id, validated);
      }
    }
  }

  private save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = this.filePath + ".tmp";
    fs.writeFileSync(
      tmp,
      JSON.stringify({ schema: 1, profiles: [...this.custom.values()] }, null, 2) + "\n",
      { mode: 0o600 },
    );
    fs.renameSync(tmp, this.filePath);
  }

  list(): HarnessProfile[] {
    return [...BUILTIN_HARNESS_PROFILES, ...this.custom.values()];
  }

  get(id: string): HarnessProfile | undefined {
    return BUILTIN_HARNESS_PROFILES.find(p => p.id === id) ?? this.custom.get(id);
  }

  register(raw: unknown): HarnessProfile {
    const profile = validateCustomAcpProfile(raw);
    if (BUILTIN_HARNESS_PROFILES.some(b => b.id === profile.id)) {
      throw new ServiceError("INVALID_REQUEST", "Cannot overwrite built-in profile: " + profile.id);
    }
    this.custom.set(profile.id, profile);
    this.save();
    return profile;
  }

  remove(id: string): boolean {
    if (BUILTIN_HARNESS_PROFILES.some(b => b.id === id)) {
      throw new ServiceError("INVALID_REQUEST", "Cannot remove built-in profile: " + id);
    }
    const deleted = this.custom.delete(id);
    if (deleted) this.save();
    return deleted;
  }
}
