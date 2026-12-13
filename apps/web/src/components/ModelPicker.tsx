import React from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Loader2, RefreshCw, Search, Shield, Sparkles, Star, Terminal, Zap } from "lucide-react";
import type {
  DiscoveredModel,
  HarnessModelsResult,
  HarnessProfile,
  PermissionMode,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";

export type ReasoningEffort = string;
export type SpeedMode = "standard" | "fast";

type ModelChoice = {
  harnessId: string;
  harnessName: string;
  modelId: string;
  label: string;
  description?: string;
  reasoningEfforts?: string[];
  supportsFast?: boolean;
};

const FAV_STORAGE_KEY = "adept.modelPicker.favorites.v2";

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

function effortLabel(locale: Locale, effort: string): string {
  const k = effort.toLowerCase();
  if (k === "low") return translate(locale, "picker.reasoningLow");
  if (k === "medium") return translate(locale, "picker.reasoningMedium");
  if (k === "high") return translate(locale, "picker.reasoningHigh");
  if (k === "xhigh" || k === "extra-high" || k === "extra_high") {
    return translate(locale, "picker.reasoningExtraHigh");
  }
  if (k === "max") return translate(locale, "picker.reasoningMax");
  if (k === "ultra") return translate(locale, "picker.reasoningUltra");
  return effort;
}

type Props = {
  locale: Locale;
  harnesses: HarnessProfile[];
  probeMap: Record<string, { cliStatus: string; authStatus: string }>;
  modelsByProfile: Record<string, HarnessModelsResult>;
  loadingProfileId: string | null;
  selectedHarness: string;
  modelPin: string;
  reasoning: ReasoningEffort;
  speed: SpeedMode;
  permissionMode: PermissionMode;
  onLoadModels: (profileId: string, refresh?: boolean) => void;
  onSelectModel: (harnessId: string, modelPin: string) => void;
  onChangeReasoning: (r: ReasoningEffort) => void;
  onChangeSpeed: (s: SpeedMode) => void;
  onChangePermissionMode: (p: PermissionMode) => void;
};

export function ModelPicker(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);

  const [open, setOpen] = React.useState(false);
  const [providerTab, setProviderTab] = React.useState<string>(props.selectedHarness || "codex");
  const [query, setQuery] = React.useState("");
  const [favorites, setFavorites] = React.useState<string[]>(loadFavorites);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const popoverRef = React.useRef<HTMLDivElement>(null);
  const searchRef = React.useRef<HTMLInputElement>(null);
  const [popoverStyle, setPopoverStyle] = React.useState<React.CSSProperties>({});

  const updatePopoverPos = React.useCallback(() => {
    const triggerEl = rootRef.current;
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const width = Math.min(680, window.innerWidth - 24);
    const height = Math.min(390, window.innerHeight - 24);
    const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
    const top = Math.max(12, rect.top - height - 8);
    setPopoverStyle({ position: "fixed", left, top, width, zIndex: 900 });
  }, []);

  // Fetch live models for the active harness on mount / switch, and whenever a provider tab is opened.
  React.useEffect(() => {
    if (props.selectedHarness && !props.modelsByProfile[props.selectedHarness]) {
      props.onLoadModels(props.selectedHarness, false);
    }
  }, [props.selectedHarness]);

  React.useEffect(() => {
    if (open && providerTab !== "favorites" && !props.modelsByProfile[providerTab]) {
      props.onLoadModels(providerTab, false);
    }
  }, [open, providerTab]);

  const allChoices = React.useMemo<ModelChoice[]>(() => {
    const out: ModelChoice[] = [];
    for (const h of props.harnesses) {
      const discovered: DiscoveredModel[] = props.modelsByProfile[h.id]?.models ?? [
        { id: "", label: `${h.name} Default`, isDefault: true },
      ];
      for (const m of discovered) {
        out.push({
          harnessId: h.id,
          harnessName: h.name,
          modelId: m.id,
          label: m.label,
          description: m.description,
          reasoningEfforts: m.reasoningEfforts,
          supportsFast: m.supportsFast,
        });
      }
    }
    return out;
  }, [props.harnesses, props.modelsByProfile]);

  const toggleFavorite = (key: string) => {
    setFavorites(prev => {
      const next = prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key];
      try {
        window.localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(next));
      } catch {}
      return next;
    });
  };

  React.useEffect(() => {
    if (!open) return;
    updatePopoverPos();
    setTimeout(() => searchRef.current?.focus(), 0);
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        rootRef.current &&
        !rootRef.current.contains(target) &&
        (!popoverRef.current || !popoverRef.current.contains(target))
      ) {
        setOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDocClick);
    window.addEventListener("keydown", onKey);
    window.addEventListener("resize", updatePopoverPos);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", updatePopoverPos);
    };
  }, [open, updatePopoverPos]);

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
  const activeHarnessName = activeHarness?.name ?? props.selectedHarness;
  const activeModelLabel = props.modelPin ? activeChoice?.label ?? props.modelPin : t("picker.defaultModel");

  const efforts =
    activeChoice?.reasoningEfforts && activeChoice.reasoningEfforts.length > 0
      ? activeChoice.reasoningEfforts
      : ["low", "medium", "high", "xhigh"];

  const currentTabInfo = providerTab !== "favorites" ? props.modelsByProfile[providerTab] : undefined;
  const isLoadingTab = providerTab !== "favorites" && props.loadingProfileId === providerTab;
  const targetHarnessForCustom = providerTab !== "favorites" ? providerTab : props.selectedHarness;

  return (
    <div className="model-picker" ref={rootRef}>
      <button
        type="button"
        className="model-picker-trigger"
        onClick={() => {
          setOpen(v => {
            const next = !v;
            if (next) setProviderTab(props.selectedHarness || "favorites");
            return next;
          });
        }}
        data-testid="model-picker-trigger"
      >
        <Sparkles size={12} className="accent-icon" />
        <strong>{activeHarnessName}</strong>
        <span className="muted">· {activeModelLabel}</span>
        <span className="muted">· {effortLabel(props.locale, props.reasoning)}</span>
        <ChevronDown size={12} />
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="model-picker-popover model-picker-portal"
            style={popoverStyle}
            data-testid="model-picker-popover"
          >
          <div className="model-picker-body">
            {/* Left readable provider list with full harness names */}
            <div className="picker-rail">
              <button
                type="button"
                className={`picker-rail-btn ${providerTab === "favorites" ? "active" : ""}`}
                onClick={() => setProviderTab("favorites")}
                data-testid="provider-tab-favorites"
              >
                <Star size={13} />
                <span className="picker-rail-name">{t("picker.favorites")}</span>
              </button>
              {props.harnesses.map(h => {
                const pr = props.probeMap[h.id];
                const isReady = pr?.cliStatus === "found" || pr?.cliStatus === "installed";
                return (
                  <button
                    key={h.id}
                    type="button"
                    className={`picker-rail-btn ${providerTab === h.id ? "active" : ""}`}
                    onClick={() => setProviderTab(h.id)}
                    title={`${h.name} (${h.id})`}
                    data-testid={`provider-tab-${h.id}`}
                  >
                    <Terminal size={12} className="muted" />
                    <span className="picker-rail-name">{h.name}</span>
                    {isReady && <span className="rail-dot" />}
                  </button>
                );
              })}
            </div>

            {/* Center search + real discovered models */}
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
                {providerTab !== "favorites" && (
                  <button
                    type="button"
                    className="ghost"
                    style={{ padding: "2px 4px" }}
                    disabled={isLoadingTab}
                    onClick={() => props.onLoadModels(providerTab, true)}
                    title={t("picker.refreshModels")}
                    data-testid="model-refresh-btn"
                  >
                    <RefreshCw size={12} className={isLoadingTab ? "spin" : ""} />
                  </button>
                )}
              </div>

              <div className="picker-list">
                {isLoadingTab && (
                  <div className="picker-hint row">
                    <Loader2 size={13} className="spin" />
                    <span>{t("picker.loadingModels")}</span>
                  </div>
                )}

                {!isLoadingTab && currentTabInfo?.status === "auth_required" && (
                  <div className="picker-hint">{t("picker.authRequired")}</div>
                )}
                {!isLoadingTab && currentTabInfo?.status === "not_installed" && (
                  <div className="picker-hint">{t("picker.notInstalled")}</div>
                )}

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
                      title={c.description || c.modelId || c.label}
                      data-testid={`model-option-${c.harnessId}-${c.modelId || "default"}`}
                    >
                      <span className="picker-row-label">
                        {providerTab === "favorites" ? `${c.harnessName} · ${c.label}` : c.label}
                      </span>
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
                    <span className="picker-row-label">
                      {t("picker.useCustom", { model: query.trim() })}
                    </span>
                  </div>
                )}
              </div>
            </div>

            {/* Right reasoning column (dynamic per selected model) */}
            <div className="picker-reasoning">
              <div className="picker-col-header">
                <span>{t("picker.reasoning")}</span>
              </div>
              {efforts.map(eff => (
                <button
                  key={eff}
                  type="button"
                  className={`picker-reason-btn ${props.reasoning === eff ? "active" : ""}`}
                  onClick={() => props.onChangeReasoning(eff)}
                  data-testid={`reasoning-${eff}`}
                >
                  <span>{effortLabel(props.locale, eff)}</span>
                  {props.reasoning === eff && <Check size={12} />}
                </button>
              ))}
            </div>
          </div>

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
        </div>,
          document.body,
        )}
    </div>
  );
}
