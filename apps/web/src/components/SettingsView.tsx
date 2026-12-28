import React from "react";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Cpu,
  Globe,
  KeyRound,
  Keyboard,
  Lock,
  Moon,
  Palette,
  Pencil,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Sun,
  Trash2,
  Wifi,
  WifiOff,
  Zap,
} from "lucide-react";
import {
  PERMISSION_RANK,
  type AuthSourceKind,
  type CredentialGrantCheck,
  type HarnessDiagnosticRecord,
  type HarnessModelsResult,
  type HarnessProfile,
  type HostConfig,
  type HostConfigPatch,
  type HostConfigProblem,
  type KeychainStatus,
  type PermissionMode,
} from "../../../../packages/contracts/src/browser.ts";
import type { ConnectionState } from "../transport/client.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { visibleText } from "../lib/approvals.ts";
import { errorText } from "../lib/errorText.ts";
import { grantProblemKey } from "../lib/startError.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";

export type SettingsTab =
  "harnesses" | "credentials" | "science" | "permissions" | "languages" | "appearance" | "shortcuts";

export type HarnessProbeSummary = {
  cliStatus: string;
  authStatus: string;
  activeSource?: AuthSourceKind;
  cliVersion?: string | null;
  credentialGrant?: CredentialGrantCheck;
  /** False: the program of the agent, or the bridge that it needs, was not found, so that no turn can start. */
  canStart: boolean;
};

type Props = {
  locale: Locale;
  theme: "dark" | "light";
  agentLang: Locale;
  manuscriptLang: Locale;
  connection: ConnectionState;
  harnesses: HarnessProfile[];
  probeMap: Record<string, HarnessProbeSummary>;
  modelsByProfile?: Record<string, HarnessModelsResult>;
  diagnosticsByProfile?: Record<string, HarnessDiagnosticRecord | null>;
  hostDir?: string | null;
  hostConfig?: HostConfig | null;
  hostConfigProblem?: HostConfigProblem | null;
  keychainStatus?: KeychainStatus | null;
  isDesktop?: boolean;
  loadingProfileId?: string | null;
  runningDiagnosticId?: string | null;
  conformanceErrorByProfile?: Record<string, string>;
  reviewerHarness: string;
  reviewerModelPin?: string;
  permissionMode: PermissionMode;
  activeTab: SettingsTab;
  onSelectTab: (tab: SettingsTab) => void;
  onBack: () => void;
  onSetLocale: (loc: Locale) => Promise<void>;
  onSetAgentLang: (loc: Locale) => Promise<void>;
  onSetManuscriptLang: (loc: Locale) => Promise<void>;
  onToggleTheme: () => void;
  /** Notifications about approval requests; only the desktop app has them. */
  approvalNotices?: { on: boolean; onChange: (on: boolean) => void };
  onProbeHarnesses: () => void;
  onLoadModels?: (profileId: string) => void;
  onResetModelHealth?: (profileId: string) => void;
  onRunConformance?: (profileId: string) => void;
  onRunLiveProbe?: (profileId: string) => void;
  onUpdateHostConfig?: (patch: HostConfigPatch) => Promise<void> | void;
  onUpdateSecurityPolicy?: (patch: HostConfigPatch) => Promise<void> | void;
  onSetSecret?: (envRef: string, value: string) => Promise<unknown>;
  onDeleteSecret?: (envRef: string) => Promise<{ fallbackWarning?: string | null } | void>;
  onRefreshKeychain?: () => void;
  onOpenCustomAcpModal: () => void;
  onEditCustomAcp?: (profile: HarnessProfile) => void;
  onRevokeGrant: (profileId: string) => void;
  onRemoveCustomAcp?: (profileId: string) => void;
  onSelectReviewerHarness: (id: string) => Promise<void>;
  onChangeReviewerModelPin?: (pin: string) => Promise<void>;
  onResetPanelSizes: () => void;
};

function localizeCliStatus(locale: Locale, status?: string): string {
  if (!status) return translate(locale, "settings.notProbed");
  if (status === "found" || status === "installed") return translate(locale, "settings.cliInstalled");
  if (status === "missing") return translate(locale, "settings.cliMissing");
  return status;
}

function localizeAuthStatus(locale: Locale, status?: string, activeSource?: AuthSourceKind): string {
  if (activeSource === "keychain") return translate(locale, "settings.authSourceKeychain");
  if (activeSource === "env") return translate(locale, "settings.authSourceEnv");
  if (activeSource === "vendor-cli") return translate(locale, "settings.authSourceVendorCli");
  if (!status) return "—";
  if (status === "ready" || status === "authenticated") return translate(locale, "settings.authConfigDetected");
  if (status === "needs-login") return translate(locale, "settings.authNeedsLogin");
  if (status === "unknown") return translate(locale, "settings.authUnknown");
  return status;
}

function formatShortTime(iso?: string | null): string {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  } catch {
    return "";
  }
}

export function SettingsView(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);

  useLayer({
    id: "settings-view",
    active: true,
    priority: LAYER_PRIORITY.SETTINGS,
    onEscape: props.onBack,
  });

  const [harnessQuery, setHarnessQuery] = React.useState("");
  const [harnessFilter, setHarnessFilter] = React.useState<"all" | "installed" | "unavailable">("all");
  const [expandedHarness, setExpandedHarness] = React.useState<Record<string, boolean>>({});
  const [editingSecretRef, setEditingSecretRef] = React.useState<string | null>(null);
  const [secretInput, setSecretInput] = React.useState("");
  const [secretBusy, setSecretBusy] = React.useState(false);
  const [secretFeedback, setSecretFeedback] = React.useState<{ kind: "ok" | "warn"; text: string } | null>(null);
  const [copiedCmd, setCopiedCmd] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string>("");
  const [customReviewerModelMode, setCustomReviewerModelMode] = React.useState(false);

  React.useEffect(() => {
    if (
      props.activeTab === "science" &&
      props.reviewerHarness &&
      !props.modelsByProfile?.[props.reviewerHarness] &&
      props.onLoadModels
    ) {
      props.onLoadModels(props.reviewerHarness);
    }
  }, [props.activeTab, props.reviewerHarness]);

  const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
  const mod = isMac ? "⌘" : "Ctrl+";
  const isDesktop = Boolean(props.isDesktop && typeof window !== "undefined" && window.adeptDesktop?.setSecret);

  const tabs: Array<{ id: SettingsTab; label: string; icon: React.ReactNode }> = [
    { id: "harnesses", label: `${t("settings.tabHarnesses")} (${props.harnesses.length})`, icon: <Cpu size={14} /> },
    { id: "credentials", label: t("settings.tabCredentials"), icon: <KeyRound size={14} /> },
    { id: "science", label: t("settings.tabScience"), icon: <ShieldCheck size={14} /> },
    { id: "permissions", label: t("settings.tabPermissions"), icon: <Lock size={14} /> },
    { id: "languages", label: t("settings.tabLanguages"), icon: <Globe size={14} /> },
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

  const filteredHarnesses = React.useMemo(() => {
    const q = harnessQuery.trim().toLowerCase();
    return props.harnesses.filter(h => {
      if (q && !h.name.toLowerCase().includes(q) && !h.id.toLowerCase().includes(q)) return false;
      const pr = props.probeMap[h.id];
      const installed = pr?.cliStatus === "found" || pr?.cliStatus === "installed";
      if (harnessFilter === "installed") return installed;
      if (harnessFilter === "unavailable") return !installed;
      return true;
    });
  }, [props.harnesses, props.probeMap, harnessQuery, harnessFilter]);

  const { hostDir } = props;
  const logFile = hostDir && `${hostDir}${hostDir.includes("\\") ? "\\" : "/"}host.log`;

  const handleCopyCommand = async (cmd: string) => {
    setSaveError("");
    try {
      await navigator.clipboard.writeText(cmd);
      setCopiedCmd(cmd);
      window.setTimeout(() => setCopiedCmd(cur => (cur === cmd ? null : cur)), 1800);
    } catch {
      // The browser refuses it, for example without the focus. The command is next to the button.
      setSaveError(t("settings.copyFailed"));
    }
  };

  /** What is shown is the config of the host, so a change that was refused goes back, and the user must hear why. */
  const report = async (saving: Promise<void> | void) => {
    setSaveError("");
    try {
      await saving;
    } catch (err) {
      setSaveError(errorText(t, err));
    }
  };

  const handleSaveSecret = async (envRef: string) => {
    const value = secretInput;
    setSecretInput(""); // Always clear secret input immediately on submit
    if (!value.trim() || !props.onSetSecret) {
      setEditingSecretRef(null);
      return;
    }
    setSecretBusy(true);
    setSecretFeedback(null);
    try {
      await props.onSetSecret(envRef, value);
      setSecretFeedback({ kind: "ok", text: `${envRef}: ${t("settings.authSourceKeychain")}` });
      setEditingSecretRef(null);
    } catch (err) {
      setSecretFeedback({ kind: "warn", text: errorText(t, err) });
      setEditingSecretRef(null);
    } finally {
      setSecretInput("");
      setSecretBusy(false);
    }
  };

  const handleDeleteSecret = async (envRef: string) => {
    if (!props.onDeleteSecret) return;
    setSecretBusy(true);
    setSecretFeedback(null);
    try {
      const res = await props.onDeleteSecret(envRef);
      if (res && res.fallbackWarning) {
        setSecretFeedback({ kind: "warn", text: res.fallbackWarning });
      } else {
        setSecretFeedback({ kind: "ok", text: `${envRef}: ${t("settings.secretDelete")}` });
      }
    } catch (err) {
      setSecretFeedback({ kind: "warn", text: errorText(t, err) });
    } finally {
      setSecretBusy(false);
    }
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number) => {
    if (e.key === "ArrowDown" || e.key === "ArrowRight") {
      e.preventDefault();
      const next = tabs[(idx + 1) % tabs.length];
      props.onSelectTab(next.id);
    } else if (e.key === "ArrowUp" || e.key === "ArrowLeft") {
      e.preventDefault();
      const prev = tabs[(idx - 1 + tabs.length) % tabs.length];
      props.onSelectTab(prev.id);
    }
  };

  const currentCeiling: PermissionMode = props.hostConfig?.maxPermissionCeiling ?? "supervised";
  const currentDefaultMode: "supervised" | "auto-edit" | "auto" =
    props.hostConfig?.defaultPermissionMode ?? "supervised";
  const customAcpWithRefs = props.harnesses.filter(h => !h.builtin && h.envRefs.length > 0);

  return (
    <div className="settings-shell" data-testid="settings-view">
      <header className="settings-topbar">
        <div className="row-nowrap">
          <button type="button" className="ghost" onClick={props.onBack} data-testid="settings-back-btn">
            <ArrowLeft size={14} />
            <span>{t("settings.backToWorkspace")}</span>
          </button>
          <span className="breadcrumb-sep">/</span>
          <strong>{t("settings.title")}</strong>
        </div>
        {props.hostConfig && (
          <span className="pill mono" style={{ fontSize: 11 }} data-testid="settings-config-rev">
            {t("settings.hostConfigRevision", { rev: props.hostConfig.meta.revision })}
          </span>
        )}
      </header>

      {props.hostConfigProblem && (
        <div
          role="status"
          className="banner warn"
          style={{ margin: "6px 12px", overflowWrap: "anywhere" }}
          data-testid="settings-config-problem"
        >
          {t(`settings.configProblem.${props.hostConfigProblem.kind}`, props.hostConfigProblem)}
        </div>
      )}

      {saveError && (
        <div
          role="alert"
          className="banner warn"
          style={{ margin: "6px 12px", overflowWrap: "anywhere" }}
          data-testid="settings-save-error"
        >
          {saveError}
        </div>
      )}

      <div className="settings-body">
        <nav className="settings-nav" role="tablist" aria-orientation="vertical" aria-label={t("settings.title")}>
          {tabs.map((tab, idx) => (
            <button
              key={tab.id}
              type="button"
              role="tab"
              aria-selected={props.activeTab === tab.id}
              className={`list-item ${props.activeTab === tab.id ? "active" : ""}`}
              style={{ justifyContent: "flex-start" }}
              onClick={() => props.onSelectTab(tab.id)}
              onKeyDown={e => handleTabKeyDown(e, idx)}
              data-testid={`settings-tab-${tab.id}`}
            >
              {tab.icon}
              <span>{tab.label}</span>
            </button>
          ))}
        </nav>

        <section className="settings-content" role="tabpanel">
          <div className="settings-inner">
            {props.activeTab === "harnesses" && (
              <>
                <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
                  <div>
                    <h2 className="settings-heading">{t("settings.tabHarnesses")}</h2>
                    <p className="settings-row-desc" style={{ margin: 0 }}>
                      {t("settings.harnessesDesc")}
                    </p>
                  </div>
                  <div className="row">
                    <button type="button" onClick={props.onProbeHarnesses} data-testid="btn-probe-harnesses">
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

                <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
                  <div className="row" style={{ flex: 1, minWidth: 200, position: "relative" }}>
                    <Search size={13} style={{ position: "absolute", left: 9, opacity: 0.6, pointerEvents: "none" }} />
                    <input
                      type="search"
                      value={harnessQuery}
                      onChange={e => setHarnessQuery(e.target.value)}
                      placeholder={t("settings.searchHarnesses")}
                      style={{ paddingLeft: 28, width: "100%" }}
                      data-testid="settings-harness-search"
                    />
                  </div>
                  <div className="lang-group" role="group" aria-label="Filter harnesses">
                    {(["all", "installed", "unavailable"] as const).map(f => (
                      <button
                        key={f}
                        type="button"
                        className={harnessFilter === f ? "active" : ""}
                        onClick={() => setHarnessFilter(f)}
                        data-testid={`settings-harness-filter-${f}`}
                      >
                        {f === "all"
                          ? t("settings.filterAll")
                          : f === "installed"
                            ? t("settings.filterInstalled")
                            : t("settings.filterUnavailable")}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="settings-card">
                  {filteredHarnesses.map(h => {
                    const pr = props.probeMap[h.id];
                    const cliOk = pr?.cliStatus === "found" || pr?.cliStatus === "installed";
                    const authOk = pr?.authStatus === "ready" || pr?.authStatus === "authenticated";
                    const modelEntry = props.modelsByProfile?.[h.id];
                    const models = (modelEntry?.models ?? []).filter(m => Boolean(m.id));
                    const diag = props.diagnosticsByProfile?.[h.id] ?? null;
                    const profilePref = props.hostConfig?.profileModelDefaults?.[h.id];
                    const enabled = profilePref?.enabled !== false;
                    const defaultModel = profilePref?.defaultModel ?? "";
                    const isExpanded = Boolean(expandedHarness[h.id]);
                    const diagBusy = props.runningDiagnosticId === h.id;
                    const verifiedSet = new Set(modelEntry?.verifiedModels ?? []);
                    const unavailMap = new Map((modelEntry?.unavailableModels ?? []).map(u => [u.id, u.reason]));

                    return (
                      <div key={h.id} className="settings-row harness-entry" data-testid={`settings-harness-${h.id}`}>
                        <div className="harness-summary">
                          <div className="row harness-identity">
                            <button
                              type="button"
                              className="ghost"
                              style={{ padding: "2px 4px" }}
                              aria-label={h.name}
                              aria-expanded={isExpanded}
                              onClick={() => {
                                setExpandedHarness(prev => ({ ...prev, [h.id]: !prev[h.id] }));
                                if (!isExpanded && !modelEntry && props.onLoadModels) {
                                  props.onLoadModels(h.id);
                                }
                              }}
                              data-testid={`btn-expand-harness-${h.id}`}
                            >
                              {isExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                            </button>
                            <div className="settings-row-meta">
                              <span className="settings-row-title" style={{ opacity: enabled ? 1 : 0.55 }}>
                                {h.name}
                              </span>
                              {diag?.stale && (
                                <span className="pill warn" title={diag.staleReason || ""}>
                                  {t("settings.diagStale")}
                                </span>
                              )}
                              <span className="settings-row-desc mono">
                                {h.id}
                                {pr?.cliVersion ? ` · v${pr.cliVersion}` : ""}
                              </span>
                            </div>
                          </div>

                          <label className="row harness-enabled">
                            <input
                              type="checkbox"
                              checked={enabled}
                              onChange={e =>
                                void report(
                                  props.onUpdateHostConfig?.({
                                    profileModelDefaults: {
                                      [h.id]: {
                                        defaultModel: defaultModel || null,
                                        enabled: e.target.checked,
                                      },
                                    },
                                  }),
                                )
                              }
                              data-testid={`toggle-harness-enabled-${h.id}`}
                            />
                            <span>{enabled ? t("settings.harnessEnabled") : t("settings.harnessDisabled")}</span>
                          </label>
                          <div className="harness-diagnostics">
                            <span className={`pill ${pr ? (cliOk ? "ok" : "warn") : ""}`}>
                              {t("settings.statusCli")}: {localizeCliStatus(props.locale, pr?.cliStatus)}
                            </span>
                            <span
                              className={`pill ${pr ? (authOk ? "ok" : pr.authStatus === "needs-login" ? "warn" : "") : ""}`}
                            >
                              {t("settings.statusAuth")}:{" "}
                              {localizeAuthStatus(props.locale, pr?.authStatus, pr?.activeSource)}
                            </span>
                            {(() => {
                              const checks = diag?.conformanceChecks ?? [];
                              const total = checks.length;
                              const passedCount = checks.filter(c => c.passed).length;
                              const ratioPrefix = total > 0 ? `${passedCount}/${total} ` : "";
                              return (
                                <span
                                  className={`pill ${diag?.conformancePassed === true ? (diag.stale ? "warn" : "ok") : diag?.conformancePassed === false ? "err" : ""}`}
                                  data-testid={`diag-conformance-${h.id}`}
                                >
                                  {t("settings.statusConformance")}:{" "}
                                  {diag?.conformancePassed === true
                                    ? `${ratioPrefix}${t("settings.conformancePassed")}`
                                    : diag?.conformancePassed === false
                                      ? `${ratioPrefix}${t("settings.conformanceFailed")}`
                                      : t("settings.notVerified")}
                                </span>
                              );
                            })()}
                            <span
                              className={`pill ${diag?.liveVerified === true ? (diag.stale ? "warn" : "ok") : diag?.liveVerified === false ? "err" : ""}`}
                              data-testid={`diag-live-${h.id}`}
                            >
                              {t("settings.statusLive")}:{" "}
                              {diag?.liveVerified === true
                                ? t("settings.liveVerified")
                                : diag?.liveVerified === false
                                  ? t("settings.liveFailed")
                                  : t("settings.notVerified")}
                            </span>
                          </div>
                        </div>

                        {isExpanded && (
                          <div
                            style={{
                              padding: "8px 10px",
                              borderRadius: 6,
                              background: "var(--bg-elevated)",
                              display: "flex",
                              flexDirection: "column",
                              gap: 8,
                            }}
                          >
                            {(diag?.liveModel || diag?.lastLiveTurnAt) && (
                              <div className="harness-history">
                                {diag.liveModel && (
                                  <span data-testid={`diag-live-model-${h.id}`}>
                                    {t("settings.statusLive")}: <strong className="mono">{diag.liveModel}</strong>
                                  </span>
                                )}
                                {diag?.lastLiveTurnAt && (
                                  <span className="muted" data-testid={`diag-last-turn-${h.id}`}>
                                    {t("settings.lastLiveTurn")}:{" "}
                                    {diag.lastLiveTurnModel ? `${diag.lastLiveTurnModel} · ` : ""}
                                    {formatShortTime(diag.lastLiveTurnAt)}
                                  </span>
                                )}
                              </div>
                            )}
                            <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
                              <label className="row" style={{ gap: 6, fontSize: 12 }}>
                                <span className="muted">{t("settings.defaultModelLabel")}:</span>
                                <select
                                  value={defaultModel}
                                  onChange={e =>
                                    void report(
                                      props.onUpdateHostConfig?.({
                                        profileModelDefaults: {
                                          [h.id]: {
                                            defaultModel: e.target.value || null,
                                            enabled,
                                          },
                                        },
                                      }),
                                    )
                                  }
                                  data-testid={`select-default-model-${h.id}`}
                                >
                                  <option value="">{t("settings.vendorDefault")}</option>
                                  {models.map(m => (
                                    <option key={m.id} value={m.id}>
                                      {m.label}
                                      {verifiedSet.has(m.id) ? ` (${t("settings.modelVerifiedBadge")})` : ""}
                                      {unavailMap.has(m.id) ? ` (${t("settings.modelUnavailableBadge")})` : ""}
                                    </option>
                                  ))}
                                </select>
                              </label>

                              <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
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
                                        ? t("settings.modelsCount", { count: models.length })
                                        : t("settings.refreshModels")}
                                    </span>
                                  </button>
                                )}
                                {props.onResetModelHealth && (
                                  <button
                                    type="button"
                                    className="ghost"
                                    onClick={() => props.onResetModelHealth?.(h.id)}
                                    data-testid={`btn-reset-health-${h.id}`}
                                    style={{ fontSize: 11, padding: "2px 7px" }}
                                  >
                                    <RotateCcw size={11} />
                                    <span>{t("settings.resetModelHealth")}</span>
                                  </button>
                                )}
                                {props.onRunConformance && (
                                  <button
                                    type="button"
                                    disabled={diagBusy}
                                    onClick={() => props.onRunConformance?.(h.id)}
                                    data-testid={`btn-run-conformance-${h.id}`}
                                    style={{ fontSize: 11, padding: "2px 8px" }}
                                  >
                                    <Play size={11} />
                                    <span>{t("settings.runConformance")}</span>
                                  </button>
                                )}
                                {props.onRunLiveProbe && (
                                  <button
                                    type="button"
                                    disabled={diagBusy || !cliOk}
                                    title={t("settings.liveQuotaWarn")}
                                    onClick={() => props.onRunLiveProbe?.(h.id)}
                                    data-testid={`btn-run-live-${h.id}`}
                                    style={{ fontSize: 11, padding: "2px 8px" }}
                                  >
                                    <Zap size={11} />
                                    <span>{t("settings.testLive")}</span>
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

                            {props.conformanceErrorByProfile?.[h.id] && (
                              <div
                                className="banner warn"
                                style={{ fontSize: 11 }}
                                data-testid={`conformance-error-${h.id}`}
                              >
                                <AlertTriangle size={12} />
                                <span>{props.conformanceErrorByProfile[h.id]}</span>
                              </div>
                            )}
                            {diag?.conformanceChecks && diag.conformanceChecks.length > 0 && (
                              <details
                                className="conformance-details"
                                style={{
                                  border: "1px solid var(--border)",
                                  borderRadius: 6,
                                  padding: "6px 8px",
                                  background: "var(--bg-surface)",
                                  fontSize: 11.5,
                                }}
                                data-testid={`conformance-details-${h.id}`}
                              >
                                <summary
                                  style={{
                                    cursor: "pointer",
                                    fontWeight: 500,
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    gap: 8,
                                  }}
                                >
                                  <span>
                                    {t("settings.conformanceDetails", {
                                      passed: diag.conformanceChecks.filter(c => c.passed).length,
                                      total: diag.conformanceChecks.length,
                                    })}
                                  </span>
                                  {diag.conformanceAt && (
                                    <span className="muted mono" style={{ fontSize: 10.5 }}>
                                      {t("settings.conformanceCheckedAt", {
                                        time: formatShortTime(diag.conformanceAt),
                                      })}
                                    </span>
                                  )}
                                </summary>
                                <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 4 }}>
                                  {diag.conformanceChecks.map((ck, idx) => (
                                    <div
                                      key={`${ck.check}-${idx}`}
                                      className="row-between"
                                      style={{
                                        gap: 8,
                                        padding: "2px 0",
                                        borderTop:
                                          idx > 0 ? "1px solid var(--border-subtle, var(--border))" : undefined,
                                      }}
                                      data-testid={`conformance-check-${h.id}-${idx}`}
                                    >
                                      <span className="mono" style={{ fontSize: 11 }}>
                                        {ck.check}
                                      </span>
                                      <div className="row" style={{ gap: 6, minWidth: 0 }}>
                                        {ck.detail && (
                                          <span
                                            className="muted"
                                            style={{
                                              fontSize: 10.5,
                                              overflow: "hidden",
                                              textOverflow: "ellipsis",
                                              whiteSpace: "nowrap",
                                              maxWidth: 260,
                                            }}
                                            title={ck.detail}
                                          >
                                            {ck.detail}
                                          </span>
                                        )}
                                        <span className={`pill ${ck.passed ? "ok" : "err"}`} style={{ fontSize: 10 }}>
                                          {ck.passed
                                            ? t("settings.conformanceCheckPass")
                                            : t("settings.conformanceCheckFail")}
                                        </span>
                                      </div>
                                    </div>
                                  ))}
                                  {diag.liveError && (
                                    <div
                                      className="muted mono"
                                      style={{ fontSize: 10.5, color: "var(--danger)", marginTop: 4 }}
                                    >
                                      {diag.liveError}
                                    </div>
                                  )}
                                </div>
                              </details>
                            )}
                            {modelEntry?.status === "timeout" && (
                              <div className="banner warn row-between" style={{ fontSize: 11 }}>
                                <span>{modelEntry.message || t("picker.discoveryTimeout")}</span>
                                {props.onLoadModels && (
                                  <button
                                    type="button"
                                    className="ghost"
                                    style={{ fontSize: 11, padding: "1px 6px" }}
                                    onClick={() => props.onLoadModels?.(h.id)}
                                  >
                                    {t("picker.retryDiscovery")}
                                  </button>
                                )}
                              </div>
                            )}
                            {models.length > 0 && (
                              <div className="row" style={{ gap: 5, flexWrap: "wrap" }}>
                                {models.slice(0, 12).map(m => {
                                  const isVer = verifiedSet.has(m.id);
                                  const unavailReason = unavailMap.get(m.id);
                                  return (
                                    <span
                                      key={m.id}
                                      className={`pill mono ${isVer ? "ok" : unavailReason ? "err" : ""}`}
                                      style={{ fontSize: 11 }}
                                      title={unavailReason || m.id}
                                    >
                                      {m.label}
                                      {isVer ? ` · ${t("settings.modelVerifiedBadge")}` : ""}
                                      {unavailReason ? ` · ${t("settings.modelUnavailableBadge")}` : ""}
                                    </span>
                                  );
                                })}
                              </div>
                            )}
                            <span className="muted" style={{ fontSize: 11 }}>
                              {t("settings.liveQuotaWarn")}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                <p className="muted" style={{ fontSize: 12, margin: 0 }}>
                  {t("settings.verifyLegend")}
                </p>
              </>
            )}

            {props.activeTab === "credentials" && (
              <>
                <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
                  <div>
                    <h2 className="settings-heading">{t("settings.tabCredentials")}</h2>
                    <p className="settings-row-desc" style={{ margin: 0 }}>
                      {t("settings.credentialsDesc")}
                    </p>
                  </div>
                  {props.onRefreshKeychain && (
                    <button type="button" onClick={props.onRefreshKeychain} data-testid="btn-refresh-keychain">
                      <RefreshCw size={13} />
                      <span>{t("settings.refreshKeychain")}</span>
                    </button>
                  )}
                </div>

                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("settings.keychainBackend")}</span>
                      <span className="settings-row-desc mono">{props.keychainStatus?.backend ?? "—"}</span>
                    </div>
                    <span
                      className={`pill ${props.keychainStatus?.available ? "ok" : "warn"}`}
                      data-testid="keychain-backend-status"
                    >
                      {props.keychainStatus?.available
                        ? t("settings.keychainAvailable")
                        : t("settings.keychainUnavailable")}
                    </span>
                  </div>
                  {props.keychainStatus && !props.keychainStatus.available && (
                    <div className="banner warn" style={{ margin: "0 12px 10px", fontSize: 12 }}>
                      <AlertTriangle size={13} />
                      <span>{props.keychainStatus.reason || t("settings.keychainUnavailableHint")}</span>
                    </div>
                  )}
                </div>

                {secretFeedback && (
                  <div
                    className={`banner ${secretFeedback.kind === "warn" ? "warn" : "status"}`}
                    style={{ fontSize: 12 }}
                    data-testid="keychain-feedback"
                  >
                    <span>{secretFeedback.text}</span>
                  </div>
                )}

                <div className="settings-card">
                  {(props.keychainStatus?.refs ?? []).map(ref => {
                    const cliCmd = `adept secret set ${ref.envRef}`;
                    const isEditing = editingSecretRef === ref.envRef;
                    return (
                      <div
                        key={ref.envRef}
                        className="settings-row"
                        style={{ flexDirection: "column", alignItems: "stretch", gap: 8 }}
                        data-testid={`secret-row-${ref.envRef}`}
                      >
                        <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
                          <div className="settings-row-meta">
                            <span className="settings-row-title mono">{ref.envRef}</span>
                            <span className="settings-row-desc">
                              {t("settings.secretProfiles")}: {ref.assignedProfiles.join(", ") || "—"}
                            </span>
                          </div>
                          <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                            <span
                              className={`pill ${ref.activeSource === "keychain" ? "ok" : ref.activeSource === "env" ? "warn" : ""}`}
                            >
                              {ref.activeSource === "keychain"
                                ? t("settings.authSourceKeychain")
                                : ref.activeSource === "env"
                                  ? t("settings.authSourceEnv")
                                  : t("settings.authSourceNone")}
                            </span>
                            {isDesktop && props.keychainStatus?.available ? (
                              <>
                                {!isEditing && (
                                  <button
                                    type="button"
                                    disabled={secretBusy}
                                    onClick={() => {
                                      setSecretInput("");
                                      setEditingSecretRef(ref.envRef);
                                    }}
                                    data-testid={`btn-secret-edit-${ref.envRef}`}
                                    style={{ fontSize: 11, padding: "3px 8px" }}
                                  >
                                    <KeyRound size={11} />
                                    <span>{t("settings.secretSave")}</span>
                                  </button>
                                )}
                                {ref.inKeychain && (
                                  <button
                                    type="button"
                                    className="ghost"
                                    disabled={secretBusy}
                                    onClick={() => void handleDeleteSecret(ref.envRef)}
                                    data-testid={`btn-secret-delete-${ref.envRef}`}
                                    style={{ fontSize: 11, padding: "3px 8px", color: "var(--danger)" }}
                                  >
                                    <Trash2 size={11} />
                                    <span>{t("settings.secretDelete")}</span>
                                  </button>
                                )}
                              </>
                            ) : (
                              <button
                                type="button"
                                className="ghost"
                                onClick={() => void handleCopyCommand(cliCmd)}
                                data-testid={`btn-secret-copy-${ref.envRef}`}
                                style={{ fontSize: 11, padding: "3px 8px" }}
                              >
                                {copiedCmd === cliCmd ? <Check size={11} /> : <Copy size={11} />}
                                <span>{copiedCmd === cliCmd ? t("settings.copied") : t("settings.copyCommand")}</span>
                              </button>
                            )}
                          </div>
                        </div>

                        {isEditing && isDesktop && (
                          <form
                            className="row"
                            style={{ gap: 6, flexWrap: "wrap" }}
                            onSubmit={e => {
                              e.preventDefault();
                              void handleSaveSecret(ref.envRef);
                            }}
                          >
                            <input
                              type="password"
                              autoComplete="off"
                              value={secretInput}
                              onChange={e => setSecretInput(e.target.value)}
                              placeholder={t("settings.secretValuePlaceholder")}
                              style={{ flex: 1, minWidth: 200 }}
                              data-testid={`input-secret-${ref.envRef}`}
                            />
                            <button
                              type="submit"
                              className="primary"
                              disabled={secretBusy || !secretInput.trim()}
                              data-testid={`btn-secret-submit-${ref.envRef}`}
                            >
                              {t("settings.secretSave")}
                            </button>
                            <button
                              type="button"
                              className="ghost"
                              onClick={() => {
                                setSecretInput("");
                                setEditingSecretRef(null);
                              }}
                            >
                              {t("settings.secretCancel")}
                            </button>
                          </form>
                        )}

                        {!isDesktop && (
                          <div className="muted" style={{ fontSize: 11 }}>
                            {t("settings.secretBrowserHint")} <code className="mono">{cliCmd}</code>
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {customAcpWithRefs.length > 0 && (
                  <div className="settings-card">
                    <div className="settings-row">
                      <div className="settings-row-meta">
                        <span className="settings-row-title">{t("settings.customAcpGrantsTitle")}</span>
                        <span className="settings-row-desc">{t("settings.customAcpGrantsDesc")}</span>
                      </div>
                    </div>
                    {customAcpWithRefs.map(h => {
                      // The host judges the approval, and the user approves the command that the host has named.
                      const check = props.probeMap[h.id]?.credentialGrant;
                      return (
                        <div
                          key={h.id}
                          className="settings-row"
                          style={{ flexWrap: "wrap", gap: 8 }}
                          data-testid={`grant-row-${h.id}`}
                        >
                          <div className="settings-row-meta">
                            <span className="settings-row-title">{h.name}</span>
                            <span className="settings-row-desc mono">{h.envRefs.join(", ")}</span>
                            {check && (
                              // Any client can register an agent, so its command must not look like another one.
                              <span
                                className="settings-row-desc mono"
                                style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}
                                dir="ltr"
                              >
                                {[check.executable, ...check.arguments]
                                  .map(visibleText)
                                  .map(part => (/^[^\s"]+$/.test(part) ? part : `"${part.replaceAll('"', '\\"')}"`))
                                  .join(" ")}
                              </span>
                            )}
                          </div>
                          <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                            {check && (
                              <span className={`pill ${check.problem ? "warn" : "ok"}`}>
                                {t(check.problem ? grantProblemKey[check.problem] : "settings.grantActive")}
                              </span>
                            )}
                            {Object.hasOwn(props.hostConfig?.profileCredentialGrants ?? {}, h.id) && (
                              <button
                                type="button"
                                className="ghost"
                                aria-label={t("settings.revokeAccessOf", { agent: h.name })}
                                onClick={() => props.onRevokeGrant(h.id)}
                              >
                                {t("settings.revokeAccess")}
                              </button>
                            )}
                            {check?.problem && check.executableDigest && isDesktop && props.onUpdateSecurityPolicy && (
                              <button
                                type="button"
                                className="primary"
                                onClick={() =>
                                  void report(
                                    props.onUpdateSecurityPolicy?.({
                                      profileCredentialGrants: {
                                        [h.id]: {
                                          envRefs: h.envRefs,
                                          executableDigest: check.executableDigest,
                                          argumentsDigest: check.argumentsDigest,
                                          grantedAt: new Date().toISOString(),
                                        },
                                      },
                                    }),
                                  )
                                }
                              >
                                {t("settings.grantAccess")}
                              </button>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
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
                      onChange={e => void report(props.onSelectReviewerHarness(e.target.value))}
                      data-testid="settings-reviewer-harness-select"
                    >
                      {props.harnesses.map(h => (
                        <option key={h.id} value={h.id}>
                          {h.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="settings-row" style={{ flexWrap: "wrap", gap: 8 }}>
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("settings.reviewerModelPinLabel")}</span>
                    </div>
                    {(() => {
                      const revModels = (props.modelsByProfile?.[props.reviewerHarness]?.models ?? []).filter(m =>
                        Boolean(m.id),
                      );
                      const curPin = props.reviewerModelPin ?? "";
                      const pinInCatalog = !curPin || revModels.some(m => m.id === curPin);
                      const showCustomInput = customReviewerModelMode || !pinInCatalog;
                      return (
                        <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                          <select
                            aria-label={t("settings.reviewerModelPinLabel")}
                            value={showCustomInput ? "__custom__" : curPin}
                            onChange={e => {
                              const v = e.target.value;
                              if (v === "__custom__") {
                                setCustomReviewerModelMode(true);
                              } else {
                                setCustomReviewerModelMode(false);
                                void report(props.onChangeReviewerModelPin?.(v));
                              }
                            }}
                            data-testid="settings-reviewer-model-select"
                          >
                            <option value="">{t("settings.vendorDefault")}</option>
                            {revModels.map(m => (
                              <option key={m.id} value={m.id}>
                                {m.label}
                              </option>
                            ))}
                            <option value="__custom__">{t("settings.reviewerModelCustom")}</option>
                          </select>
                          {showCustomInput && (
                            <input
                              type="text"
                              value={curPin}
                              onChange={e => void report(props.onChangeReviewerModelPin?.(e.target.value))}
                              placeholder={t("settings.reviewerModelCustom")}
                              style={{ minWidth: 180 }}
                              data-testid="settings-reviewer-model-pin"
                            />
                          )}
                        </div>
                      );
                    })()}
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
                      <div
                        className="banner warn"
                        style={{ margin: "0 12px 10px", fontSize: 12 }}
                        data-testid="reviewer-unavailable-warn"
                      >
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
                    <span className="pill ok mono">supervised</span>
                  </div>
                </div>
              </>
            )}

            {props.activeTab === "permissions" && (
              <>
                <div>
                  <h2 className="settings-heading">{t("settings.tabPermissions")}</h2>
                  <p className="settings-row-desc" style={{ margin: 0 }}>
                    {t("settings.permissionsDesc")}
                  </p>
                </div>

                <div className="settings-card">
                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("settings.defaultPermissionLabel")}</span>
                      <span className="settings-row-desc">{t("settings.defaultPermissionDesc")}</span>
                    </div>
                    <select
                      aria-label={t("settings.defaultPermissionLabel")}
                      value={currentDefaultMode}
                      onChange={e => {
                        const next = e.target.value as "supervised" | "auto-edit" | "auto";
                        void report(props.onUpdateHostConfig?.({ defaultPermissionMode: next }));
                      }}
                      data-testid="settings-default-permission-select"
                    >
                      {(["supervised", "auto-edit", "auto"] as const).map(m => (
                        <option key={m} value={m} disabled={PERMISSION_RANK[m] > PERMISSION_RANK[currentCeiling]}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("settings.maxCeilingLabel")}</span>
                      <span className="settings-row-desc">{t("settings.maxCeilingDesc")}</span>
                    </div>
                    <select
                      aria-label={t("settings.maxCeilingLabel")}
                      value={currentCeiling}
                      onChange={e => {
                        const next = e.target.value as PermissionMode;
                        const raising = PERMISSION_RANK[next] > PERMISSION_RANK[currentCeiling];
                        const handler = raising ? props.onUpdateSecurityPolicy : props.onUpdateHostConfig;
                        if (raising && !isDesktop) {
                          setSaveError(
                            `${t("settings.ceilingBrowserHint")} adept config set '{"maxPermissionCeiling":"${next}"}'`,
                          );
                          return;
                        }
                        void report(handler?.({ maxPermissionCeiling: next }));
                      }}
                      data-testid="settings-max-ceiling-select"
                    >
                      {(["supervised", "auto-edit", "auto", "full"] as const).map(m => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </div>

                  {!isDesktop && (
                    <div className="settings-row">
                      <span className="muted" style={{ fontSize: 11 }}>
                        {t("settings.ceilingBrowserHint")}{" "}
                        <code className="mono">
                          adept config set
                          &apos;&#123;&quot;maxPermissionCeiling&quot;:&quot;auto-edit&quot;&#125;&apos;
                        </code>
                      </span>
                    </div>
                  )}

                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("settings.planGateLabel")}</span>
                      <span className="settings-row-desc">{t("settings.planGateDesc")}</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={props.hostConfig?.requirePlanGateForMutating !== false}
                      onChange={e =>
                        void report(props.onUpdateHostConfig?.({ requirePlanGateForMutating: e.target.checked }))
                      }
                      data-testid="settings-plan-gate-toggle"
                    />
                  </div>

                  <div className="settings-row">
                    <div className="settings-row-meta">
                      <span className="settings-row-title">{t("settings.fallbackVerifiedLabel")}</span>
                      <span className="settings-row-desc">{t("settings.fallbackVerifiedDesc")}</span>
                    </div>
                    <input
                      type="checkbox"
                      checked={Boolean(props.hostConfig?.allowFallbackToVerifiedModel)}
                      onChange={e =>
                        void report(props.onUpdateHostConfig?.({ allowFallbackToVerifiedModel: e.target.checked }))
                      }
                      data-testid="settings-fallback-verified-toggle"
                    />
                  </div>
                </div>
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
                        onClick={() => void report(props.onSetLocale("en"))}
                      >
                        EN
                      </button>
                      <button
                        type="button"
                        className={props.locale === "ru" ? "active" : ""}
                        onClick={() => void report(props.onSetLocale("ru"))}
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
                        onClick={() => void report(props.onSetAgentLang("en"))}
                      >
                        EN
                      </button>
                      <button
                        type="button"
                        className={props.agentLang === "ru" ? "active" : ""}
                        onClick={() => void report(props.onSetAgentLang("ru"))}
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
                        onClick={() => void report(props.onSetManuscriptLang("en"))}
                      >
                        EN
                      </button>
                      <button
                        type="button"
                        className={props.manuscriptLang === "ru" ? "active" : ""}
                        onClick={() => void report(props.onSetManuscriptLang("ru"))}
                      >
                        RU
                      </button>
                    </div>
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
                  {props.approvalNotices && (
                    <div className="settings-row">
                      <div className="settings-row-meta">
                        <label className="settings-row-title" htmlFor="settings-approval-notices">
                          {t("settings.approvalNoticesLabel")}
                        </label>
                        <span className="settings-row-desc" id="settings-approval-notices-desc">
                          {t("settings.approvalNoticesDesc")}
                        </span>
                      </div>
                      <input
                        type="checkbox"
                        id="settings-approval-notices"
                        aria-describedby="settings-approval-notices-desc"
                        checked={props.approvalNotices.on}
                        onChange={e => props.approvalNotices?.onChange(e.target.checked)}
                        data-testid="settings-approval-notices"
                      />
                    </div>
                  )}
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
                          : props.connection === "reconnecting" || props.connection === "hostStarting"
                            ? t("status.reconnecting")
                            : t("status.disconnected")}
                      </span>
                    </span>
                  </div>
                  {logFile && (
                    <div className="settings-row" data-testid="settings-host-log">
                      <div style={{ minWidth: 0 }}>
                        <div className="settings-row-title">{t("settings.hostLog")}</div>
                        <div className="settings-row-desc">{t("settings.hostLogDesc")}</div>
                        <div className="mono" style={{ fontSize: 11.5, overflowWrap: "anywhere", userSelect: "text" }}>
                          {logFile}
                        </div>
                      </div>
                      <button
                        type="button"
                        className="ghost"
                        style={{ flexShrink: 0 }}
                        onClick={() => void handleCopyCommand(logFile)}
                        data-testid="settings-host-log-copy"
                      >
                        {copiedCmd === logFile ? <Check size={11} /> : <Copy size={11} />}
                        <span>{copiedCmd === logFile ? t("settings.copied") : t("settings.copyPath")}</span>
                      </button>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
