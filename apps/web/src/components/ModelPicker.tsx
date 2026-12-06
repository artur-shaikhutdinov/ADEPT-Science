import React from "react";
import { Check, ChevronDown, Search, Shield, Star, Zap } from "lucide-react";
import type { HarnessProfile, PermissionMode } from "../../../../packages/contracts/src/index.ts";
import { translate, type Locale } from "../i18n/index.ts";

export type ReasoningEffort = "low" | "medium" | "high" | "extra-high";
export type SpeedMode = "standard" | "fast";

type ModelChoice = {
  harnessId: string;
  harnessName: string;
  modelId: string; // "" means harness default
  label: string;
  tag: string;
};

const HARNESS_MODELS: Record<string, Array<{ id: string; label: string }>> = {
  codex: [
    { id: "", label: "Codex Default" },
    { id: "gpt-5.4", label: "GPT-5.4" },
    { id: "gpt-5.4-mini", label: "GPT-5.4 Mini" },
    { id: "o3", label: "o3" },
    { id: "codex-mini-latest", label: "Codex Mini" },
  ],
  "claude-code": [
    { id: "", label: "Claude Code Default" },
    { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
  ],
  antigravity: [
    { id: "", label: "Antigravity Default" },
    { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
    { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
  ],
  kimi: [
    { id: "", label: "Kimi Code Default" },
    { id: "kimi-k2.5", label: "Kimi K2.5" },
    { id: "kimi-k2-thinking", label: "Kimi K2 Thinking" },
  ],
  minimax: [
    { id: "", label: "MiniMax Code Default" },
    { id: "MiniMax-M2.5", label: "MiniMax M2.5" },
  ],
  deepseek: [
    { id: "", label: "DeepSeek Default" },
    { id: "deepseek-reasoner", label: "DeepSeek Reasoner (R1)" },
    { id: "deepseek-chat", label: "DeepSeek Chat (V3)" },
  ],
  opencode: [
    { id: "", label: "OpenCode Default" },
    { id: "openrouter/auto", label: "OpenRouter Auto" },
    { id: "deepseek/deepseek-r1:free", label: "DeepSeek R1 (Free)" },
  ],
  cursor: [
    { id: "", label: "Cursor / Grok Default" },
    { id: "auto", label: "Auto" },
  ],
  zcode: [{ id: "", label: "ZCode Default" }],
  qoder: [{ id: "", label: "Qoder Default" }],
};

const HARNESS_BADGE: Record<string, string> = {
  codex: "CX",
  "claude-code": "CL",
  antigravity: "AG",
  kimi: "KM",
  minimax: "MM",
  deepseek: "DS",
  opencode: "OC",
  cursor: "CR",
  zcode: "ZC",
  qoder: "QD",
};

const FAV_STORAGE_KEY = "adept.modelPicker.favorites.v1";

function loadFavorites(): string[] {
  try {
    const raw = window.localStorage.getItem(FAV_STORAGE_KEY);
    if (raw) return JSON.parse(raw) as string[];
  } catch {}
  return ["codex::", "kimi::", "minimax::", "antigravity::", "opencode::"];
}

function modelKey(harnessId: string, modelId: string): string {
  return `${harnessId}::${modelId}`;
}

type Props = {
  locale: Locale;
  harnesses: HarnessProfile[];
  probeMap: Record<string, { cliStatus: string; authStatus: string }>;
  selectedHarness: string;
  modelPin: string;
  reasoning: ReasoningEffort;
  speed: SpeedMode;
  permissionMode: PermissionMode;
  onSelectModel: (harnessId: string, modelPin: string) => void;
  onChangeReasoning: (r: ReasoningEffort) => void;
  onChangeSpeed: (s: SpeedMode) => void;
  onChangePermissionMode: (p: PermissionMode) => void;
};

export function ModelPicker(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);

  const [open, setOpen] = React.useState(false);
  const [providerTab, setProviderTab] = React.useState<string>("favorites");
  const [query, setQuery] = React.useState("");
  const [favorites, setFavorites] = React.useState<string[]>(loadFavorites);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const searchRef = React.useRef<HTMLInputElement>(null);

  const allChoices = React.useMemo<ModelChoice[]>(() => {
    const out: ModelChoice[] = [];
    for (const h of props.harnesses) {
      const models = HARNESS_MODELS[h.id] ?? [{ id: "", label: `${h.name} Default` }];
      const tag = HARNESS_BADGE[h.id] ?? h.name.slice(0, 2).toUpperCase();
      for (const m of models) {
        out.push({ harnessId: h.id, harnessName: h.name, modelId: m.id, label: m.label, tag });
      }
    }
    return out;
  }, [props.harnesses]);

  const toggleFavorite = (key: string) => {
    setFavorites(prev => {
      const next = prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key];
      try {
        window.localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  // Close on outside click or Escape
  React.useEffect(() => {
    if (!open) return;
    setTimeout(() => searchRef.current?.focus(), 0);
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  // Global Ctrl+1..Ctrl+9 quick switch across favorites
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        const favChoices = allChoices.filter(c => favorites.includes(modelKey(c.harnessId, c.modelId)));
        const target = favChoices[idx];
        if (target) {
          e.preventDefault();
          props.onSelectModel(target.harnessId, target.modelId);
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [allChoices, favorites, props.onSelectModel]);

  const q = query.trim().toLowerCase();
  const visibleChoices = React.useMemo(() => {
    if (q) {
      return allChoices.filter(
        c =>
          c.label.toLowerCase().includes(q) ||
          c.modelId.toLowerCase().includes(q) ||
          c.harnessName.toLowerCase().includes(q) ||
          c.harnessId.toLowerCase().includes(q),
      );
    }
    if (providerTab === "favorites") {
      const favs = allChoices.filter(c => favorites.includes(modelKey(c.harnessId, c.modelId)));
      return favs.length > 0 ? favs : allChoices.slice(0, 9);
    }
    return allChoices.filter(c => c.harnessId === providerTab);
  }, [allChoices, favorites, providerTab, q]);

  const activeHarness = props.harnesses.find(h => h.id === props.selectedHarness);
  const activeChoice = allChoices.find(
    c => c.harnessId === props.selectedHarness && c.modelId === props.modelPin,
  );
  const activeTag = HARNESS_BADGE[props.selectedHarness] ?? activeHarness?.name.slice(0, 2).toUpperCase() ?? "AI";
  const activeLabel = props.modelPin
    ? activeChoice?.label ?? props.modelPin
    : activeHarness?.name ?? props.selectedHarness;

  const reasoningOptions: Array<{ id: ReasoningEffort; label: string }> = [
    { id: "low", label: t("picker.reasoningLow") },
    { id: "medium", label: t("picker.reasoningMedium") },
    { id: "high", label: t("picker.reasoningHigh") },
    { id: "extra-high", label: t("picker.reasoningExtraHigh") },
  ];

  const reasoningLabel = reasoningOptions.find(r => r.id === props.reasoning)?.label ?? props.reasoning;
  const targetHarnessForCustom = providerTab !== "favorites" ? providerTab : props.selectedHarness;

  return (
    <div className="model-picker" ref={rootRef}>
      <button
        type="button"
        className="model-picker-trigger"
        onClick={() => setOpen(v => !v)}
        data-testid="model-picker-trigger"
      >
        <span className="provider-chip">{activeTag}</span>
        <span>{activeLabel}</span>
        <span className="muted">· {reasoningLabel}</span>
        <ChevronDown size={12} />
      </button>

      {open && (
        <div className="model-picker-popover" data-testid="model-picker-popover">
          <div className="model-picker-body">
            {/* Left vertical provider icon rail */}
            <div className="picker-rail">
              <button
                type="button"
                className={`picker-rail-btn ${providerTab === "favorites" ? "active" : ""}`}
                onClick={() => setProviderTab("favorites")}
                title={t("picker.favorites")}
                data-testid="provider-tab-favorites"
              >
                <Star size={14} />
              </button>
              {props.harnesses.map(h => {
                const pr = props.probeMap[h.id];
                const isReady = pr?.cliStatus === "found" || pr?.cliStatus === "installed";
                const tag = HARNESS_BADGE[h.id] ?? h.name.slice(0, 2).toUpperCase();
                return (
                  <button
                    key={h.id}
                    type="button"
                    className={`picker-rail-btn ${providerTab === h.id ? "active" : ""}`}
                    onClick={() => setProviderTab(h.id)}
                    title={`${h.name} (${h.id})`}
                    data-testid={`provider-tab-${h.id}`}
                  >
                    <span className="mono" style={{ fontSize: 10, fontWeight: 700 }}>
                      {tag}
                    </span>
                    {isReady && <span className="rail-dot" />}
                  </button>
                );
              })}
            </div>

            {/* Center search + model list */}
            <div className="picker-models">
              <div className="picker-search">
                <Search size={13} className="muted" />
                <input
                  ref={searchRef}
                  value={query}
                  onChange={e => setQuery(e.target.value)}
                  placeholder={t("picker.searchPlaceholder")}
                  data-testid="model-search-input"
                />
              </div>
              <div className="picker-list">
                {visibleChoices.map((c, idx) => {
                  const k = modelKey(c.harnessId, c.modelId);
                  const isActive = c.harnessId === props.selectedHarness && c.modelId === props.modelPin;
                  const isFav = favorites.includes(k);
                  return (
                    <div
                      key={k}
                      className={`picker-row ${isActive ? "active" : ""}`}
                      onClick={() => {
                        props.onSelectModel(c.harnessId, c.modelId);
                        setOpen(false);
                      }}
                      data-testid={`model-option-${c.harnessId}-${c.modelId || "default"}`}
                    >
                      <span className="provider-chip">{c.tag}</span>
                      <span className="picker-row-label">{c.label}</span>
                      {providerTab === "favorites" && idx < 9 && (
                        <span className="muted mono" style={{ fontSize: 10 }}>
                          Ctrl+{idx + 1}
                        </span>
                      )}
                      {isActive && <Check size={12} className="ok-icon" />}
                      <button
                        type="button"
                        className={`ghost fav-btn ${isFav ? "fav" : ""}`}
                        onClick={e => {
                          e.stopPropagation();
                          toggleFavorite(k);
                        }}
                        title={t("picker.favorites")}
                      >
                        <Star size={11} />
                      </button>
                    </div>
                  );
                })}
                {q && (
                  <div
                    className="picker-row"
                    onClick={() => {
                      props.onSelectModel(targetHarnessForCustom, query.trim());
                      setQuery("");
                      setOpen(false);
                    }}
                    data-testid="model-option-custom"
                  >
                    <span className="provider-chip">+</span>
                    <span className="picker-row-label">
                      {t("picker.useCustom", { model: query.trim() })}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Right reasoning column */}
            <div className="picker-reasoning">
              <div className="picker-col-header">
                <span>{t("picker.reasoning")}</span>
                <span className="muted mono" style={{ fontSize: 10 }}>
                  {activeTag}
                </span>
              </div>
              {reasoningOptions.map(opt => (
                <button
                  key={opt.id}
                  type="button"
                  className={`picker-reason-btn ${props.reasoning === opt.id ? "active" : ""}`}
                  onClick={() => props.onChangeReasoning(opt.id)}
                  data-testid={`reasoning-${opt.id}`}
                >
                  <span>{opt.label}</span>
                  {props.reasoning === opt.id && <Check size={12} />}
                </button>
              ))}
            </div>
          </div>

          {/* Bottom bar: Standard / Fast + Permission mode */}
          <div className="model-picker-footer">
            <div className="lang-group">
              <button
                type="button"
                className={props.speed === "standard" ? "active" : ""}
                onClick={() => props.onChangeSpeed("standard")}
              >
                {t("picker.speedStandard")}
              </button>
              <button
                type="button"
                className={props.speed === "fast" ? "active" : ""}
                onClick={() => props.onChangeSpeed("fast")}
              >
                <Zap size={11} />
                {t("picker.speedFast")}
              </button>
            </div>

            <div className="row">
              <Shield size={12} className="muted" />
              <select
                value={props.permissionMode}
                onChange={e => props.onChangePermissionMode(e.target.value as PermissionMode)}
                data-testid="composer-permission"
                style={{ padding: "3px 6px", fontSize: 12 }}
              >
                <option value="supervised">{t("center.permSupervised")}</option>
                <option value="auto-edit">{t("center.permAutoEdit")}</option>
                <option value="auto">{t("center.permAuto")}</option>
                <option value="full">{t("center.permFull")}</option>
              </select>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
