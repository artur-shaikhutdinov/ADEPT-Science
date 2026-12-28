import React from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, Loader2, RefreshCw, Search, Shield, Sparkles, Star, Terminal, Zap } from "lucide-react";
import {
  PERMISSION_RANK,
  type DiscoveredModel,
  type HarnessModelsResult,
  type HarnessProfile,
  type PermissionMode,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";

export type ReasoningEffort = string;
export type SpeedMode = "standard" | "fast";

type ModelChoice = {
  harnessId: string;
  harnessName: string;
  modelId: string;
  label: string;
  description?: string;
  reasoningEfforts?: string[];
  thinkingVariants?: string[];
  contextWindow?: number;
  supportsFast?: boolean;
};

const FAV_STORAGE_KEY = "adept.modelPicker.favorites.v2";

function loadFavorites(): string[] {
  try {
    const raw = window.localStorage.getItem(FAV_STORAGE_KEY);
    if (raw) return JSON.parse(raw) as string[];
  } catch {
    // The usual favorites, then.
  }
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
  maxPermissionCeiling?: PermissionMode;
  openRequestSeq?: number;
  onLoadModels: (profileId: string, refresh?: boolean) => void;
  onSelectModel: (harnessId: string, modelPin: string) => void;
  onChangeReasoning: (r: ReasoningEffort) => void;
  onChangeSpeed: (s: SpeedMode) => void;
  onChangePermissionMode: (p: PermissionMode) => void;
};

export function ModelPicker(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);

  const [open, setOpen] = React.useState(false);
  const [providerTab, setProviderTab] = React.useState<string>(props.selectedHarness || "codex");
  const [query, setQuery] = React.useState("");
  const [favorites, setFavorites] = React.useState<string[]>(loadFavorites);
  const rootRef = React.useRef<HTMLDivElement>(null);
  const popoverRef = React.useRef<HTMLDivElement>(null);
  const searchRef = React.useRef<HTMLInputElement>(null);
  const [popoverStyle, setPopoverStyle] = React.useState<React.CSSProperties>({});

  useLayer({
    id: "model-picker-popover",
    active: open,
    priority: LAYER_PRIORITY.POPOVER,
    onEscape: () => setOpen(false),
  });

  const updatePopoverPos = React.useCallback(() => {
    const triggerEl = rootRef.current;
    if (!triggerEl) return;
    const rect = triggerEl.getBoundingClientRect();
    const minTop = 46; // Strictly below 40px TopBar drag region
    const width = Math.min(660, window.innerWidth - 24);
    const availAbove = Math.max(220, rect.top - (minTop + 8));
    const maxHeight = Math.min(410, window.innerHeight - (minTop + 12), availAbove);
    const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
    const top = Math.max(minTop, rect.top - maxHeight - 8);
    setPopoverStyle({ position: "fixed", left, top, width, maxHeight, zIndex: 900 });
  }, []);

  // Another project has a new picker. It must not open for a request that the one before it has answered.
  const answeredRequest = React.useRef(props.openRequestSeq);
  React.useEffect(() => {
    if (props.openRequestSeq === answeredRequest.current) return;
    answeredRequest.current = props.openRequestSeq;
    setProviderTab(props.selectedHarness || "favorites");
    setOpen(true);
  }, [props.openRequestSeq]);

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
          thinkingVariants: m.thinkingVariants,
          contextWindow: m.contextWindow,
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
      } catch {
        // The favorites last as long as the window.
      }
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
    document.addEventListener("mousedown", onDocClick);
    window.addEventListener("resize", updatePopoverPos);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      window.removeEventListener("resize", updatePopoverPos);
    };
  }, [open, updatePopoverPos]);

  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.code.startsWith("Digit")) {
        const digit = Number(e.code.replace("Digit", ""));
        if (digit >= 1 && digit <= 9) {
          const favChoices = allChoices.filter(c => favorites.includes(modelKey(c.harnessId, c.modelId)));
          const target = favChoices[digit - 1];
          if (target) {
            e.preventDefault();
            props.onSelectModel(target.harnessId, target.modelId);
          }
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
  const activeProfileModels = props.modelsByProfile[props.selectedHarness];
  const activeChoice = allChoices.find(c => c.harnessId === props.selectedHarness && c.modelId === props.modelPin);
  const activeHarnessName = activeHarness?.name ?? props.selectedHarness;
  const resolvedDefault = activeProfileModels?.resolvedDefaultModel;
  const friendlyDefault = React.useMemo(() => {
    if (!resolvedDefault) return "";
    const match = activeProfileModels?.models.find(m => m.id === resolvedDefault);
    if (match?.label) return match.label;
    const stripped = resolvedDefault.replace(/^[^/]+\//, "");
    return stripped || resolvedDefault;
  }, [activeProfileModels, resolvedDefault]);
  const activeModelLabel = props.modelPin
    ? (activeChoice?.label ?? props.modelPin)
    : friendlyDefault
      ? `${friendlyDefault} (${t("picker.defaultModel")})`
      : t("picker.defaultModel");
  const triggerTitle =
    !props.modelPin && resolvedDefault ? t("picker.defaultResolved", { model: resolvedDefault }) : activeModelLabel;

  const efforts =
    activeChoice?.reasoningEfforts && activeChoice.reasoningEfforts.length > 0
      ? activeChoice.reasoningEfforts
      : ["low", "medium", "high"];

  const currentTabInfo = providerTab !== "favorites" ? props.modelsByProfile[providerTab] : undefined;
  const isLoadingTab = providerTab !== "favorites" && props.loadingProfileId === providerTab;
  const targetHarnessForCustom = providerTab !== "favorites" ? providerTab : props.selectedHarness;

  return (
    <div className="model-picker" ref={rootRef}>
      <button
        type="button"
        className="model-picker-trigger"
        title={triggerTitle}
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
        <ChevronDown size={12} />
      </button>

      {open &&
        createPortal(
          <div
            ref={popoverRef}
            className="model-picker-popover"
            style={popoverStyle}
            data-testid="model-picker-popover"
          >
            <div className="model-picker-body">
              <div className="picker-rail" data-testid="model-picker-rail">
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
                      className="ghost icon-only"
                      disabled={isLoadingTab}
                      onClick={() => props.onLoadModels(providerTab, true)}
                      title={t("picker.refreshModels")}
                      aria-label={t("picker.refreshModels")}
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
                  {!isLoadingTab && currentTabInfo?.status === "timeout" && (
                    <div
                      className="picker-warning-banner row-between"
                      style={{ gap: 6 }}
                      data-testid="model-picker-timeout"
                    >
                      <span>{currentTabInfo.message || t("picker.discoveryTimeout")}</span>
                      {providerTab !== "favorites" && (
                        <button
                          type="button"
                          className="ghost"
                          style={{ fontSize: 11, padding: "1px 6px" }}
                          onClick={() => props.onLoadModels(providerTab, true)}
                          data-testid="model-picker-retry-btn"
                        >
                          {t("picker.retryDiscovery")}
                        </button>
                      )}
                    </div>
                  )}
                  {!isLoadingTab && currentTabInfo?.defaultModelWarning && (
                    <div className="picker-warning-banner" data-testid="model-picker-warning">
                      {currentTabInfo.defaultModelWarning}
                    </div>
                  )}

                  {visibleChoices.map((c, idx) => {
                    const k = modelKey(c.harnessId, c.modelId);
                    const isActive = c.harnessId === props.selectedHarness && c.modelId === props.modelPin;
                    const isFav = favorites.includes(k);
                    const profileInfo = props.modelsByProfile[c.harnessId];
                    const effectiveId = c.modelId || profileInfo?.resolvedDefaultModel || "";
                    const isVerified = Boolean(effectiveId && profileInfo?.verifiedModels?.includes(effectiveId));
                    const unavailEntry = effectiveId
                      ? profileInfo?.unavailableModels?.find(u => u.id === effectiveId)
                      : undefined;
                    return (
                      <div
                        key={k}
                        className={`picker-row ${isActive ? "active" : ""}`}
                        onClick={() => {
                          props.onSelectModel(c.harnessId, c.modelId);
                          setOpen(false);
                        }}
                        title={unavailEntry?.reason || c.description || c.modelId || c.label}
                        data-testid={`model-option-${c.harnessId}-${c.modelId || "default"}`}
                      >
                        <span className="picker-row-label">
                          {providerTab === "favorites" ? `${c.harnessName} · ${c.label}` : c.label}
                        </span>
                        {c.contextWindow && c.contextWindow >= 1000 && (
                          <span className="pill mono" style={{ fontSize: 10, padding: "1px 5px" }}>
                            {t("picker.contextBadge", { k: Math.round(c.contextWindow / 1000) })}
                          </span>
                        )}
                        {isVerified && (
                          <span className="pill ok" style={{ fontSize: 10, padding: "1px 5px" }}>
                            {t("picker.verifiedBadge")}
                          </span>
                        )}
                        {!isVerified && unavailEntry && (
                          <span
                            className="pill danger"
                            style={{ fontSize: 10, padding: "1px 5px" }}
                            title={unavailEntry.reason}
                          >
                            {t("picker.unavailableBadge")}
                          </span>
                        )}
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
                          aria-label={t("picker.favorites")}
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
                      <span className="picker-row-label">{t("picker.useCustom", { model: query.trim() })}</span>
                    </div>
                  )}
                </div>
              </div>

              {/* Model capabilities & reasoning column */}
              <div className="picker-reasoning">
                <div className="picker-col-header">
                  <span>{t("picker.reasoning")}</span>
                </div>
                {efforts.map(eff => (
                  <button
                    key={eff}
                    type="button"
                    className="picker-reason-btn"
                    disabled
                    title={t("picker.optionsNote")}
                    data-testid={`reasoning-${eff}`}
                  >
                    <span>{effortLabel(props.locale, eff)}</span>
                  </button>
                ))}
                {activeChoice?.thinkingVariants && activeChoice.thinkingVariants.length > 0 && (
                  <div className="picker-hint" style={{ marginTop: 6 }}>
                    <div style={{ fontWeight: 600, marginBottom: 3 }}>{t("picker.thinkingLabel")}</div>
                    <div className="row" style={{ gap: 4, flexWrap: "wrap" }}>
                      {activeChoice.thinkingVariants.map(tv => (
                        <span key={tv} className="pill mono" style={{ fontSize: 10 }}>
                          {tv}
                        </span>
                      ))}
                    </div>
                  </div>
                )}
                {activeChoice?.contextWindow && activeChoice.contextWindow >= 1000 && (
                  <div className="picker-hint mono">
                    {t("picker.contextBadge", { k: Math.round(activeChoice.contextWindow / 1000) })}
                  </div>
                )}
                <div className="picker-hint">{t("picker.optionsNote")}</div>
              </div>
            </div>

            <div className="model-picker-footer" data-testid="model-picker-footer">
              {activeChoice?.supportsFast && (
                <div className="lang-group" title={t("picker.optionsNote")} data-testid="picker-speed">
                  <button type="button" className="active" disabled>
                    <span>{t("picker.speedStandard")}</span>
                  </button>
                  <button type="button" disabled>
                    <Zap size={11} />
                    <span>{t("picker.speedFast")}</span>
                  </button>
                </div>
              )}

              <div className="row" style={{ marginLeft: "auto" }}>
                <Shield size={12} className="muted" />
                <select
                  aria-label={t("settings.permissionPolicyTitle")}
                  value={props.permissionMode}
                  onChange={e => props.onChangePermissionMode(e.target.value as PermissionMode)}
                  data-testid="composer-permission"
                  style={{ padding: "3px 6px", fontSize: 12 }}
                >
                  {(
                    [
                      ["supervised", t("center.permSupervised")],
                      ["auto-edit", t("center.permAutoEdit")],
                      ["auto", t("center.permAuto")],
                      ["full", t("center.permFull")],
                    ] as const
                  ).map(([val, label]) => {
                    const ceiling = props.maxPermissionCeiling ?? "supervised";
                    const blocked = PERMISSION_RANK[val] > PERMISSION_RANK[ceiling];
                    return (
                      <option key={val} value={val} disabled={blocked}>
                        {label}
                      </option>
                    );
                  })}
                </select>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
