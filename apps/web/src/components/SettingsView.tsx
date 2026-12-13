import React from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Cpu,
  Globe,
  Keyboard,
  Moon,
  Palette,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sun,
  Trash2,
  Wifi,
  WifiOff,
} from "lucide-react";
import type {
  HarnessModelsResult,
  HarnessProfile,
  PermissionMode,
} from "../../../../packages/contracts/src/browser.ts";
import type { ConnectionState } from "../transport/client.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";

export type SettingsTab = "harnesses" | "languages" | "science" | "appearance" | "shortcuts";

type Props = {
  locale: Locale;
  theme: "dark" | "light";
  agentLang: Locale;
  manuscriptLang: Locale;
  connection: ConnectionState;
  harnesses: HarnessProfile[];
  probeMap: Record<string, { cliStatus: string; authStatus: string }>;
  modelsByProfile?: Record<string, HarnessModelsResult>;
  loadingProfileId?: string | null;
  reviewerHarness: string;
  permissionMode: PermissionMode;
  activeTab: SettingsTab;
  onSelectTab: (tab: SettingsTab) => void;
  onBack: () => void;
  onSetLocale: (loc: Locale) => void;
  onSetAgentLang: (loc: Locale) => void;
  onSetManuscriptLang: (loc: Locale) => void;
  onToggleTheme: () => void;
  onProbeHarnesses: () => void;
  onLoadModels?: (profileId: string) => void;
  onOpenCustomAcpModal: () => void;
  onEditCustomAcp?: (profile: HarnessProfile) => void;
  onRemoveCustomAcp?: (profileId: string) => void;
  onSelectReviewerHarness: (id: string) => void;
  onResetPanelSizes: () => void;
};

function localizeCliStatus(locale: Locale, status?: string): string {
  if (!status) return translate(locale, "settings.notProbed");
  if (status === "found" || status === "installed") return translate(locale, "settings.cliInstalled");
  if (status === "missing") return translate(locale, "settings.cliMissing");
  return status;
}

function localizeAuthStatus(locale: Locale, status?: string): string {
  if (!status) return "—";
  if (status === "ready" || status === "authenticated") return translate(locale, "settings.authConfigDetected");
  if (status === "needs-login") return translate(locale, "settings.authNeedsLogin");
  if (status === "unknown") return translate(locale, "settings.authUnknown");
  return status;
}

export function SettingsView(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);

  useLayer({
    id: "settings-view",
    active: true,
    priority: LAYER_PRIORITY.SETTINGS,
    onEscape: props.onBack,
  });

  const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
  const mod = isMac ? "⌘" : "Ctrl+";

  const tabs: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
    { id: "harnesses", label: `${t("settings.tabHarnesses")} (${props.harnesses.length})`, icon: <Cpu size={14} /> },
    { id: "languages", label: t("settings.tabLanguages"), icon: <Globe size={14} /> },
    { id: "science", label: t("settings.tabScience"), icon: <ShieldCheck size={14} /> },
    { id: "appearance", label: t("settings.tabAppearance"), icon: <Palette size={14} /> },
    { id: "shortcuts", label: t("settings.tabShortcuts"), icon: <Keyboard size={14} /> },
  ];

  const shortcutRows: Array<{ label: string; keys: string }> = [
    { label: t("shortcut.palette"), keys: `${mod}K` },
    { label: t("shortcut.settings"), keys: `${mod},` },
    { label: t("shortcut.leftRail"), keys: `${mod}B` },
    { label: t("shortcut.rightRail"), keys: `${mod}\\` },
    { label: t("shortcut.search"), keys: `${mod}F` },
    { label: t("shortcut.newThread"), keys: `${mod}N` },
    { label: t("shortcut.stash"), keys: `${mod}S` },
    { label: t("shortcut.escape"), keys: "Esc" },
  ];

  return (
    <div className="settings-shell" data-testid="settings-view">
      <header className="settings-topbar">
        <div className="row-nowrap">
          <button
            type="button"
            className="ghost"
            onClick={props.onBack}
            data-testid="settings-back-btn"
          >
            <ArrowLeft size={14} />
            <span>{t("settings.backToWorkspace")}</span>
          </button>
          <span className="breadcrumb-sep">/</span>
          <strong>{t("settings.title")}</strong>
        </div>
      </header>

      <div className="settings-body">
        <nav className="settings-nav" aria-label={t("settings.title")}>
          {tabs.map(tab => (
            <button
              key={tab.id}
              type="button"
              className={`list-item ${props.activeTab === tab.id ? "active" : ""}`}
              style={{ justifyContent: "flex-start" }}
              onClick={() => props.onSelectTab(tab.id)}
              data-testid={`settings-tab-${tab.id}`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </nav>

        <section className="settings-content">
          <div className="settings-inner">
            {props.activeTab === "harnesses" && (
              <>
                <div className="row-between" style={{ flexWrap: "wrap" }}>
                  <div>
                    <h2 className="settings-heading">{t("settings.tabHarnesses")}</h2>
                    <p className="settings-row-desc" style={{ margin: 0 }}>
                      {t("settings.harnessesDesc")}
                    </p>
                  </div>
                  <div className="row">
                    <button
                      type="button"
                      onClick={props.onProbeHarnesses}
                      data-testid="btn-probe-harnesses"
                    >
                      <RefreshCw size={13} />
                      <span>{t("settings.probeCli")}</span>
                    </button>
                    <button
                      type="button"
                      className="primary"
                      onClick={props.onOpenCustomAcpModal}
                      data-testid="btn-add-custom-acp"
                    >
                      <Plus size={13} />
                      <span>{t("acpModal.trigger").replace(/^\+\s*/, "")}</span>
                    </button>
                  </div>
                </div>

                <div className="settings-card">
                  {props.harnesses.map(h => {
                    const pr = props.probeMap[h.id];
                    const cliOk = pr?.cliStatus === "found" || pr?.cliStatus === "installed";
                    const authOk = pr?.authStatus === "ready" || pr?.authStatus === "authenticated";
                    const modelEntry = props.modelsByProfile?.[h.id];
                    const modelCount = (modelEntry?.models ?? []).filter(m => Boolean(m.id)).length;
                    return (
                      <div key={h.id} className="settings-row" style={{ flexWrap: "wrap", gap: 8 }} data-testid={`settings-harness-${h.id}`}>
                        <div className="settings-row-meta">
                          <span className="settings-row-title">{h.name}</span>
                          <span className="settings-row-desc mono">{h.id}</span>
                        </div>
                        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                          <span className={`pill ${pr ? (cliOk ? "ok" : "warn") : ""}`}>
                            {t("settings.statusCli")}: {localizeCliStatus(props.locale, pr?.cliStatus)}
                          </span>
                          <span className={`pill ${pr ? (authOk ? "ok" : pr.authStatus === "needs-login" ? "warn" : "") : ""}`}>
                            {t("settings.statusAuth")}: {localizeAuthStatus(props.locale, pr?.authStatus)}
                          </span>
                          <span className="pill">
                            {t("settings.statusConformance")}: {t("settings.notVerified")}
                          </span>
                          <span className="pill">
                            {t("settings.statusLive")}: {t("settings.notVerified")}
                          </span>
                          {props.onLoadModels && (
                            <button
                              type="button"
                              className="ghost"
                              disabled={props.loadingProfileId === h.id}
                              onClick={() => props.onLoadModels?.(h.id)}
                              data-testid={`btn-models-refresh-${h.id}`}
                              style={{ fontSize: 11, padding: "2px 7px" }}
                            >
                              <RefreshCw size={11} className={props.loadingProfileId === h.id ? "spin" : ""} />
                              <span>
                                {modelEntry
                                  ? t("settings.modelsCount", { count: modelCount })
                                  : t("settings.refreshModels")}
                              </span>
                            </button>
                          )}
                          {!h.builtin && props.onEditCustomAcp && (
                            <button
                              type="button"
                              className="ghost"
                              onClick={() => props.onEditCustomAcp?.(h)}
                              data-testid={`btn-edit-acp-${h.id}`}
                              style={{ fontSize: 11, padding: "2px 7px" }}
                            >
                              <Pencil size={11} />
                              <span>{t("acpModal.edit")}</span>
                            </button>
                          )}
                          {!h.builtin && props.onRemoveCustomAcp && (
                            <button
                              type="button"
                              className="ghost"
                              onClick={() => props.onRemoveCustomAcp?.(h.id)}
                              data-testid={`btn-remove-acp-${h.id}`}
                              style={{ fontSize: 11, padding: "2px 7px", color: "var(--danger)" }}
                            >
                              <Trash2 size={11} />
                              <span>{t("acpModal.remove")}</span>
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>

                <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                  {t("settings.verifyLegend")}
                </p>
              </>
            )}

            {props.activeTab === "languages" && (
              <>
                <div>
                  <h2 className="settings-heading">{t("settings.tabLanguages")}</h2>
                  <p className="settings-row-desc" style={{ margin: 0 }}>
                    {t("settings.languagesDesc")}
                  </p>
                </div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("rail.langUi")}</span>
                    </div>
                    <div className="lang-group">
                      <button
                        type="button"
                        className={props.locale === "en" ? "active" : ""}
                        onClick={() => props.onSetLocale("en")}
                      >
                        EN
                      </button>
                      <button
                        type="button"
                        className={props.locale === "ru" ? "active" : ""}
                        onClick={() => props.onSetLocale("ru")}
                      >
                        RU
                      </button>
                    </div>
                  </div>
                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("rail.langAgent")}</span>
                    </div>
                    <div className="lang-group">
                      <button
                        type="button"
                        className={props.agentLang === "en" ? "active" : ""}
                        onClick={() => props.onSetAgentLang("en")}
                      >
                        EN
                      </button>
                      <button
                        type="button"
                        className={props.agentLang === "ru" ? "active" : ""}
                        onClick={() => props.onSetAgentLang("ru")}
                      >
                        RU
                      </button>
                    </div>
                  </div>
                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("rail.langManuscript")}</span>
                    </div>
                    <div className="lang-group">
                      <button
                        type="button"
                        className={props.manuscriptLang === "en" ? "active" : ""}
                        onClick={() => props.onSetManuscriptLang("en")}
                      >
                        EN
                      </button>
                      <button
                        type="button"
                        className={props.manuscriptLang === "ru" ? "active" : ""}
                        onClick={() => props.onSetManuscriptLang("ru")}
                      >
                        RU
                      </button>
                    </div>
                  </div>
                </div>
              </>
            )}

            {props.activeTab === "science" && (
              <>
                <div>
                  <h2 className="settings-heading">{t("settings.tabScience")}</h2>
                  <p className="settings-row-desc" style={{ margin: 0 }}>
                    {t("settings.scienceDesc")}
                  </p>
                </div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("center.reviewerHarness")}</span>
                      <span className="settings-row-desc">{t("welcome.reviewDesc")}</span>
                    </div>
                    <select
                      aria-label={t("center.reviewerHarness")}
                      value={props.reviewerHarness}
                      onChange={e => props.onSelectReviewerHarness(e.target.value)}
                      data-testid="settings-reviewer-harness-select"
                    >
                      {props.harnesses.map(h => (
                        <option key={h.id} value={h.id}>
                          {h.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  {(() => {
                    const revProf = props.harnesses.find(h => h.id === props.reviewerHarness);
                    const revProbe = props.probeMap[props.reviewerHarness];
                    const revUnavailable =
                      !revProf || revProbe?.cliStatus === "missing" || revProbe?.authStatus === "needs-login";
                    if (!revUnavailable) return null;
                    const reason = !revProf
                      ? localizeCliStatus(props.locale, "missing")
                      : revProbe?.cliStatus === "missing"
                        ? localizeCliStatus(props.locale, "missing")
                        : localizeAuthStatus(props.locale, "needs-login");
                    return (
                      <div className="banner warn" style={{ margin: "0 12px 10px", fontSize: 12 }} data-testid="reviewer-unavailable-warn">
                        <AlertTriangle size={13} />
                        <span>
                          {t("settings.reviewerUnavailableWarn", {
                            name: revProf?.name ?? props.reviewerHarness,
                            reason,
                          })}
                        </span>
                      </div>
                    );
                  })()}
                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("settings.permissionPolicyTitle")}</span>
                      <span className="settings-row-desc">{t("settings.permissionPolicyDesc")}</span>
                    </div>
                    <span className="pill ok mono">{props.permissionMode}</span>
                  </div>
                </div>
              </>
            )}

            {props.activeTab === "appearance" && (
              <>
                <div>
                  <h2 className="settings-heading">{t("settings.tabAppearance")}</h2>
                  <p className="settings-row-desc" style={{ margin: 0 }}>
                    {t("settings.appearanceDesc")}
                  </p>
                </div>
                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("settings.themeLabel")}</span>
                    </div>
                    <button type="button" onClick={props.onToggleTheme}>
                      {props.theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
                      <span>{props.theme === "dark" ? t("topbar.themeDark") : t("topbar.themeLight")}</span>
                    </button>
                  </div>
                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("settings.resetLayout")}</span>
                      <span className="settings-row-desc">{t("settings.resetLayoutDesc")}</span>
                    </div>
                    <button type="button" onClick={props.onResetPanelSizes} data-testid="btn-reset-layout">
                      <RotateCcw size={13} />
                      <span>{t("settings.resetLayout")}</span>
                    </button>
                  </div>
                </div>
              </>
            )}

            {props.activeTab === "shortcuts" && (
              <>
                <div>
                  <h2 className="settings-heading">{t("settings.tabShortcuts")}</h2>
                  <p className="settings-row-desc" style={{ margin: 0 }}>
                    {t("settings.shortcutsDesc")}
                  </p>
                </div>
                <div className="settings-card">
                  {shortcutRows.map(r => (
                    <div key={r.keys} className="settings-row">
                      <span className="settings-row-title">{r.label}</span>
                      <span className="kbd-hint">{r.keys}</span>
                    </div>
                  ))}
                  <div className="settings-row">
                    <span className="settings-row-title">{t("settings.hostConnection")}</span>
                    <span className={`pill ${props.connection === "connected" ? "ok" : "warn"}`}>
                      {props.connection === "connected" ? <Wifi size={12} /> : <WifiOff size={12} />}
                      <span>
                        {props.connection === "connected"
                          ? t("status.connected")
                          : props.connection === "reconnecting"
                            ? t("status.reconnecting")
                            : t("status.disconnected")}
                      </span>
                    </span>
                  </div>
                </div>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
