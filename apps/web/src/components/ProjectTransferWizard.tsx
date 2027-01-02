import React from "react";
import { Dialog } from "@base-ui/react/dialog";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FolderOpen,
  GitBranch,
  HardDrive,
  Link2,
  Loader2,
  PackageCheck,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Upload,
  X,
  XCircle,
} from "lucide-react";
import type {
  ExternalDataChoice,
  MissingExternalDataset,
  RestoreCategoryItem,
  RestoreReport,
  TransferPhase,
  TransferPlan,
} from "../../../../packages/contracts/src/browser.ts";
import type { BootstrapConfig, DesktopArchiveHandle } from "../bootstrap.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";
import { translate, type Locale, type MessageKey } from "../i18n/index.ts";
import { errorText } from "../lib/errorText.ts";
import { formatProjectDisplayName } from "../lib/projectDisplay.ts";
import {
  cancelTransfer,
  downloadWebArchive,
  formatByteSize,
  getTransferReport,
  getTransferStatus,
  isDesktopTransferAvailable,
  pickDesktopDest,
  pickDesktopOpen,
  pickDesktopSave,
  planTransfer,
  progressPercent,
  rebindExternalDatasetDesktop,
  startTransfer,
  uploadWebArchive,
} from "../lib/transferClient.ts";
import { setNotice } from "../store/banners.ts";
import { useProjectList } from "../store/projectList.ts";
import { useTransferStore } from "../store/transfer.ts";
import type { WsTransportClient } from "../transport/client.ts";

type Props = {
  locale: Locale;
  client: WsTransportClient | null;
  bootstrap: BootstrapConfig | null;
  activeProjectId: string | null;
  onOpenRestoredProject: (projectId: string) => Promise<void>;
  onRefreshProjects: () => Promise<void>;
};

const PHASE_KEYS: Record<TransferPhase, MessageKey> = {
  queued: "transfer.phase.queued",
  planning: "transfer.phase.planning",
  snapshotting: "transfer.phase.snapshotting",
  scanning: "transfer.phase.scanning",
  "bundling-git": "transfer.phase.bundling-git",
  writing: "transfer.phase.writing",
  preflight: "transfer.phase.preflight",
  extracting: "transfer.phase.extracting",
  verifying: "transfer.phase.verifying",
  replaying: "transfer.phase.replaying",
  publishing: "transfer.phase.publishing",
  "cleaning-up": "transfer.phase.cleaning-up",
  completed: "transfer.phase.completed",
  cancelled: "transfer.phase.cancelled",
  failed: "transfer.phase.failed",
};

export function transferPhaseLabel(t: (k: MessageKey) => string, phase: TransferPhase): string {
  return t(PHASE_KEYS[phase] ?? "transfer.phase.queued");
}

function externalDatasetKey(datasetId: string, revision: number): string {
  return `${datasetId}@${revision}`;
}

export function ProjectTransferWizard({
  locale,
  client,
  bootstrap,
  activeProjectId,
  onOpenRestoredProject,
  onRefreshProjects,
}: Props) {
  const t = React.useCallback(
    (k: MessageKey, vars?: Record<string, string | number>) => translate(locale, k, vars),
    [locale],
  );
  const {
    wizardOpen,
    wizardMode,
    exportProjectId,
    activeOperation,
    pendingArchiveOpen,
    downloadsByOp,
    openExport,
    openImport,
    closeWizard,
    consumePendingArchiveOpen,
    applyProgress,
    rememberDownload,
    rememberMissingExternal,
    clearMissingExternal,
  } = useTransferStore();

  const projects = useProjectList(s => s.projects);
  const isDesktop = isDesktopTransferAvailable();

  const [selectedProjectId, setSelectedProjectId] = React.useState<string>("");
  const [saveHandle, setSaveHandle] = React.useState<DesktopArchiveHandle | null>(null);
  const [sourceHandle, setSourceHandle] = React.useState<DesktopArchiveHandle | null>(null);
  const [destHandle, setDestHandle] = React.useState<DesktopArchiveHandle | null>(null);

  const [embeddedDatasets, setEmbeddedDatasets] = React.useState<Record<string, boolean>>({});
  const [includeGitBundle, setIncludeGitBundle] = React.useState(false);
  const [exportConfirmed, setExportConfirmed] = React.useState(false);
  const [conflictPolicy, setConflictPolicy] = React.useState<"inspect-only" | "close-existing">("inspect-only");

  const [plan, setPlan] = React.useState<TransferPlan | null>(null);
  const [planning, setPlanning] = React.useState(false);
  const [uploading, setUploading] = React.useState(false);
  const [starting, setStarting] = React.useState(false);
  const [cancelling, setCancelling] = React.useState(false);
  const [downloading, setDownloading] = React.useState(false);
  const [rebindingKey, setRebindingKey] = React.useState<string | null>(null);
  const [reboundKeys, setReboundKeys] = React.useState<Record<string, boolean>>({});
  const [report, setReport] = React.useState<RestoreReport | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const uploadAbortRef = React.useRef<AbortController | null>(null);
  const fileInputRef = React.useRef<HTMLInputElement | null>(null);
  const planSeqRef = React.useRef(0);

  useLayer({
    id: "project-transfer-wizard",
    active: wizardOpen,
    priority: LAYER_PRIORITY.MODAL,
    onEscape: closeWizard,
  });

  // Sync selected project for export when wizard opens.
  React.useEffect(() => {
    if (!wizardOpen) return;
    if (wizardMode === "export") {
      const target = exportProjectId || activeProjectId || projects[0]?.projectId || "";
      setSelectedProjectId(target);
    }
  }, [wizardOpen, wizardMode, exportProjectId, activeProjectId, projects]);

  // Reconnect to any active host transfer when wizard opens.
  React.useEffect(() => {
    if (!wizardOpen || !client) return;
    let alive = true;
    void getTransferStatus(client, activeOperation ? { operationId: activeOperation.operationId } : {})
      .then(status => {
        if (!alive) return;
        const op =
          status.operation ?? status.operations.find(o => o.state === "running" || o.state === "queued") ?? null;
        if (op) applyProgress(op);
      })
      .catch(() => {
        // Ignore transient status lookup errors when opening modal.
      });
    return () => {
      alive = false;
    };
  }, [wizardOpen, client]);

  // Consume incoming Desktop OS `.adept` open event.
  React.useEffect(() => {
    if (!wizardOpen || wizardMode !== "import" || !pendingArchiveOpen) return;
    const incoming = consumePendingArchiveOpen();
    if (!incoming) return;
    setReport(null);
    setPlan(null);
    setDestHandle(null);
    if (!incoming.ok) {
      setError(t("transfer.invalidIncomingArchive", { name: incoming.displayName, reason: incoming.reason }));
      return;
    }
    setError(null);
    setSourceHandle({
      handleId: incoming.handleId,
      displayName: incoming.displayName,
      formatHint: incoming.formatHint,
      sizeBytes: incoming.sizeBytes,
    });
  }, [wizardOpen, wizardMode, pendingArchiveOpen, consumePendingArchiveOpen, t]);

  // Load report automatically once an operation finishes.
  React.useEffect(() => {
    if (!wizardOpen || !client || !activeOperation) return;
    if (activeOperation.state !== "completed" || !activeOperation.hasReport) return;
    if (report && report.operationId === activeOperation.operationId) return;
    let alive = true;
    void getTransferReport(client, activeOperation.operationId)
      .then(next => {
        if (!alive) return;
        setReport(next);
        setReboundKeys({});
        if (next.direction === "import" && !next.verifiedOnly) {
          if (next.missingExternalDatasets.length > 0) {
            rememberMissingExternal(next.projectId, next.missingExternalDatasets);
          } else {
            clearMissingExternal(next.projectId);
          }
          void onRefreshProjects();
        }
      })
      .catch(err => {
        if (alive) setError(errorText(t, err));
      });
    return () => {
      alive = false;
    };
  }, [
    wizardOpen,
    client,
    activeOperation,
    report,
    rememberMissingExternal,
    clearMissingExternal,
    onRefreshProjects,
    t,
  ]);

  const runPlan = React.useCallback(
    async (override?: {
      embedded?: Record<string, boolean>;
      gitBundle?: boolean;
      source?: DesktopArchiveHandle | null;
      dest?: DesktopArchiveHandle | null;
      save?: DesktopArchiveHandle | null;
      projectId?: string;
    }) => {
      if (!client) return;
      const seq = ++planSeqRef.current;
      const mode = wizardMode;
      const pid = override?.projectId ?? selectedProjectId;
      const activeSave = override && "save" in override ? override.save : saveHandle;
      const activeSource = override && "source" in override ? override.source : sourceHandle;
      const activeDest = override && "dest" in override ? override.dest : destHandle;
      const emb = override?.embedded ?? embeddedDatasets;
      const gitBundle = override?.gitBundle ?? includeGitBundle;

      if (mode === "export" && !pid) {
        setPlan(null);
        return;
      }
      if (mode === "import" && !activeSource) {
        setPlan(null);
        return;
      }

      setPlanning(true);
      setError(null);
      try {
        const externalData: ExternalDataChoice[] = (plan?.externalDatasets ?? []).map(item => ({
          datasetId: item.datasetId,
          revision: item.revision,
          digest: item.digest,
          mode: emb[externalDatasetKey(item.datasetId, item.revision)] ? "embed" : "link",
        }));
        const nextPlan = await planTransfer(client, {
          direction: mode,
          ...(mode === "export"
            ? {
                sourceProjectId: pid,
                ...(activeSave ? { destHandleId: activeSave.handleId } : {}),
                options: {
                  format: "adept",
                  externalData,
                  git: { mode: gitBundle ? "bundle" : "revisions" },
                  includeWorkspace: true,
                  includeStreams: true,
                  includeThreads: true,
                },
              }
            : {
                handleId: activeSource!.handleId,
                ...(activeDest ? { destHandleId: activeDest.handleId } : {}),
              }),
        });
        if (planSeqRef.current !== seq) return;
        setPlan(nextPlan);
        setExportConfirmed(false);
        if (nextPlan.projectIdConflict) {
          setConflictPolicy("inspect-only");
        }
      } catch (err) {
        if (planSeqRef.current !== seq) return;
        setPlan(null);
        setError(errorText(t, err));
      } finally {
        if (planSeqRef.current === seq) setPlanning(false);
      }
    },
    [
      client,
      wizardMode,
      selectedProjectId,
      saveHandle,
      sourceHandle,
      destHandle,
      embeddedDatasets,
      includeGitBundle,
      plan?.externalDatasets,
      t,
    ],
  );

  // Auto-plan on export project switch or import source selection.
  React.useEffect(() => {
    if (!wizardOpen || !client) return;
    if (activeOperation && (activeOperation.state === "running" || activeOperation.state === "queued")) return;
    if (report && activeOperation && report.operationId === activeOperation.operationId) return;
    if (wizardMode === "export" && selectedProjectId) {
      void runPlan({ projectId: selectedProjectId });
    } else if (wizardMode === "import" && sourceHandle) {
      void runPlan({ source: sourceHandle, dest: destHandle });
    }
  }, [wizardOpen, wizardMode, selectedProjectId, sourceHandle]);

  const isRunningOp = Boolean(
    activeOperation && (activeOperation.state === "running" || activeOperation.state === "queued"),
  );
  const isTerminalOp = Boolean(
    activeOperation &&
    (activeOperation.state === "completed" ||
      activeOperation.state === "cancelled" ||
      activeOperation.state === "failed"),
  );

  const resetForNewTransfer = () => {
    applyProgress(null);
    setReport(null);
    setPlan(null);
    setError(null);
    setSaveHandle(null);
    setSourceHandle(null);
    setDestHandle(null);
    setEmbeddedDatasets({});
    setIncludeGitBundle(false);
    setExportConfirmed(false);
    setReboundKeys({});
  };

  const handlePickSave = async () => {
    const activeProj = projects.find(p => p.projectId === selectedProjectId);
    const suggested = activeProj ? `${formatProjectDisplayName(t, activeProj.root, projects)}.adept` : "project.adept";
    setError(null);
    try {
      const picked = await pickDesktopSave(suggested);
      if (!picked) return;
      setSaveHandle(picked);
      await runPlan({ save: picked });
    } catch (err) {
      setError(errorText(t, err));
    }
  };

  const handlePickOpenDesktop = async () => {
    setError(null);
    try {
      const picked = await pickDesktopOpen();
      if (!picked) return;
      setSourceHandle(picked);
      setDestHandle(null);
      setReport(null);
      await runPlan({ source: picked, dest: null });
    } catch (err) {
      setError(errorText(t, err));
    }
  };

  const handleWebFileUpload = async (file: File) => {
    if (!bootstrap) return;
    uploadAbortRef.current?.abort();
    const ac = new AbortController();
    uploadAbortRef.current = ac;
    setUploading(true);
    setError(null);
    setPlan(null);
    setReport(null);
    try {
      const receipt = await uploadWebArchive(bootstrap, file, ac.signal);
      const handle: DesktopArchiveHandle = {
        handleId: receipt.handleId,
        displayName: receipt.displayName,
        sizeBytes: Number(receipt.bytes) || file.size,
      };
      setSourceHandle(handle);
      await runPlan({ source: handle, dest: null });
    } catch (err) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setError(errorText(t, err));
      }
    } finally {
      if (uploadAbortRef.current === ac) uploadAbortRef.current = null;
      setUploading(false);
    }
  };

  const handlePickDestDesktop = async () => {
    setError(null);
    try {
      const suggested = sourceHandle?.displayName.replace(/\.(?:adept|zip|json)$/i, "") || "restored-project";
      const picked = await pickDesktopDest(suggested);
      if (!picked) return;
      setDestHandle(picked);
      await runPlan({ dest: picked });
    } catch (err) {
      setError(errorText(t, err));
    }
  };

  const handleToggleDataset = (itemKey: string, checked: boolean) => {
    const next = { ...embeddedDatasets, [itemKey]: checked };
    setEmbeddedDatasets(next);
    void runPlan({ embedded: next });
  };

  const handleToggleGitBundle = (checked: boolean) => {
    setIncludeGitBundle(checked);
    void runPlan({ gitBundle: checked });
  };

  const handleStart = async (verifyOnly = false) => {
    if (!client || !plan || starting) return;
    setStarting(true);
    setError(null);
    setReport(null);
    try {
      const requestId = crypto.randomUUID();
      const progress = await startTransfer(client, {
        planId: plan.planId,
        planDigest: plan.planDigest,
        requestId,
        ...(wizardMode === "import" && sourceHandle ? { handleId: sourceHandle.handleId } : {}),
        ...(wizardMode === "export" && saveHandle
          ? { destHandleId: saveHandle.handleId }
          : wizardMode === "export" && !isDesktop && plan.destHandleId
            ? { destHandleId: plan.destHandleId }
            : wizardMode === "import" && !verifyOnly && destHandle
              ? { destHandleId: destHandle.handleId }
              : {}),
        ...(wizardMode === "import" && plan.projectIdConflict
          ? { onProjectIdConflict: verifyOnly ? "inspect-only" : conflictPolicy }
          : {}),
        ...(verifyOnly ? { verifyOnly: true } : {}),
      });
      if (wizardMode === "export" && !isDesktop && plan.destHandleId) {
        rememberDownload(progress.operationId, {
          handleId: plan.destHandleId,
          displayName: plan.displayName || `${plan.projectId.slice(0, 8)}.adept`,
        });
      }
      applyProgress(progress);
      if (progress.state === "completed" && progress.hasReport) {
        const rep = await getTransferReport(client, progress.operationId);
        setReport(rep);
        if (rep.direction === "import" && !rep.verifiedOnly) {
          if (rep.missingExternalDatasets.length > 0) {
            rememberMissingExternal(rep.projectId, rep.missingExternalDatasets);
          } else {
            clearMissingExternal(rep.projectId);
          }
          await onRefreshProjects();
        }
      }
    } catch (err) {
      setError(errorText(t, err));
    } finally {
      setStarting(false);
    }
  };

  const handleCancelOperation = async () => {
    if (!client || !activeOperation || cancelling) return;
    setCancelling(true);
    try {
      const next = await cancelTransfer(client, activeOperation.operationId);
      applyProgress(next);
    } catch (err) {
      setError(errorText(t, err));
    } finally {
      setCancelling(false);
    }
  };

  const handleWebDownload = async () => {
    if (!bootstrap || !activeOperation || downloading) return;
    const dl = downloadsByOp[activeOperation.operationId];
    if (!dl) return;
    setDownloading(true);
    setError(null);
    try {
      await downloadWebArchive(bootstrap, dl.handleId, dl.displayName);
    } catch (err) {
      setError(errorText(t, err));
    } finally {
      setDownloading(false);
    }
  };

  const handleRebind = async (projectId: string, item: MissingExternalDataset) => {
    const key = externalDatasetKey(item.datasetId, item.revision);
    setRebindingKey(key);
    setError(null);
    try {
      const res = await rebindExternalDatasetDesktop(projectId, {
        datasetId: item.datasetId,
        revision: item.revision,
        digest: item.digest,
      });
      if (res === null) return;
      const nextRebound = { ...reboundKeys, [key]: true };
      setReboundKeys(nextRebound);
      const remaining = (report?.missingExternalDatasets ?? []).filter(
        d => !nextRebound[externalDatasetKey(d.datasetId, d.revision)],
      );
      if (remaining.length === 0) {
        clearMissingExternal(projectId);
      } else {
        rememberMissingExternal(projectId, remaining);
      }
      await onRefreshProjects();
      setNotice(t("transfer.rebindSuccess", { id: `${item.datasetId}@${item.revision}` }), projectId);
    } catch (err) {
      setError(errorText(t, err));
    } finally {
      setRebindingKey(null);
    }
  };

  const renderCategorySection = (
    titleKey: "transfer.reportRestored" | "transfer.reportNeedsReconnect" | "transfer.reportExcluded",
    items: RestoreCategoryItem[],
    testId: string,
    pillClass: string,
  ) => (
    <details className="transfer-details" open={items.length > 0} data-testid={testId}>
      <summary>
        <span>{t(titleKey, { count: items.length })}</span>
        <span className={`pill ${pillClass}`}>{items.length}</span>
      </summary>
      {items.length === 0 ? (
        <div className="muted" style={{ padding: "4px 0" }}>
          {t("transfer.reportNone")}
        </div>
      ) : (
        <ul className="transfer-list">
          {items.map(it => (
            <li key={`${it.kind}:${it.id}`} className="transfer-list-item">
              <div className="row-between" style={{ gap: 6, flexWrap: "wrap" }}>
                <span className="transfer-path">{it.label}</span>
                <span className="pill mono">{it.kind}</span>
              </div>
              {it.reason && <div className="muted transfer-path">{it.reason}</div>}
              {it.bytes && <div className="muted mono">{formatByteSize(it.bytes)}</div>}
            </li>
          ))}
        </ul>
      )}
    </details>
  );

  const exportNeedsSavePath = wizardMode === "export" && isDesktop && !saveHandle;
  const importNeedsDestPath =
    wizardMode === "import" &&
    isDesktop &&
    !destHandle &&
    !(plan?.projectIdConflict && conflictPolicy === "inspect-only");
  const hasSecretBlocker = Boolean(plan?.issues.some(i => i.code === "SECRET_DETECTED" && i.blocking));
  const downloadTarget = activeOperation ? downloadsByOp[activeOperation.operationId] : undefined;
  const remainingMissingExternal = (report?.missingExternalDatasets ?? []).filter(
    d => !reboundKeys[externalDatasetKey(d.datasetId, d.revision)],
  );

  const pct = activeOperation ? progressPercent(activeOperation.bytesProcessed, activeOperation.bytesTotal) : 0;

  return (
    <Dialog.Root
      open={wizardOpen}
      onOpenChange={open => {
        if (!open) closeWizard();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="palette-backdrop" />
        <Dialog.Popup className="palette-modal transfer-wizard" data-testid="project-transfer-wizard">
          <div className="transfer-wizard-header">
            <div style={{ minWidth: 0 }}>
              <Dialog.Title className="acp-modal-title" style={{ marginBottom: 2 }}>
                {wizardMode === "export" ? t("transfer.exportTitle") : t("transfer.importTitle")}
              </Dialog.Title>
              <Dialog.Description className="muted" style={{ margin: 0, fontSize: 12 }}>
                {wizardMode === "export" ? t("transfer.exportDesc") : t("transfer.importDesc")}
              </Dialog.Description>
            </div>
            <button
              type="button"
              className="ghost icon-only"
              onClick={closeWizard}
              aria-label={t("common.close")}
              data-testid="transfer-close-btn"
            >
              <X size={15} />
            </button>
          </div>

          {!isRunningOp && !isTerminalOp && (
            <div className="transfer-mode-tabs" role="tablist" aria-label={t("skills.portability")}>
              <button
                type="button"
                role="tab"
                aria-selected={wizardMode === "export"}
                className={wizardMode === "export" ? "primary" : "ghost"}
                onClick={() => {
                  setPlan(null);
                  setError(null);
                  openExport(activeProjectId);
                }}
                data-testid="transfer-tab-export"
              >
                <Download size={13} />
                <span>{t("transfer.modeExport")}</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={wizardMode === "import"}
                className={wizardMode === "import" ? "primary" : "ghost"}
                onClick={() => {
                  setPlan(null);
                  setError(null);
                  openImport(null);
                }}
                data-testid="transfer-tab-import"
              >
                <Upload size={13} />
                <span>{t("transfer.modeImport")}</span>
              </button>
            </div>
          )}

          <div className="transfer-wizard-body">
            {error && (
              <div role="alert" className="banner alert" data-testid="transfer-error">
                <span className="row" style={{ alignItems: "flex-start" }}>
                  <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
                  <span className="transfer-path">{error}</span>
                </span>
              </div>
            )}

            {/* ACTIVE OPERATION PROGRESS VIEW */}
            {isRunningOp && activeOperation && (
              <section className="transfer-section" aria-live="polite" data-testid="transfer-progress-view">
                <div className="row-between">
                  <span className="row">
                    <Loader2 size={14} className="spin accent-icon" />
                    <strong>{t("transfer.progressTitle")}</strong>
                  </span>
                  <span className="pill accent mono">{pct}%</span>
                </div>
                <div className="muted">{transferPhaseLabel(t, activeOperation.phase)}</div>
                <div
                  className="transfer-progress-track"
                  role="progressbar"
                  aria-valuenow={pct}
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-label={transferPhaseLabel(t, activeOperation.phase)}
                >
                  <div className="transfer-progress-fill" style={{ width: `${pct}%` }} />
                </div>
                <div className="row-between muted mono" style={{ fontSize: 11.5 }}>
                  <span>
                    {t("transfer.progressBytes", {
                      done: formatByteSize(activeOperation.bytesProcessed),
                      total: formatByteSize(activeOperation.bytesTotal),
                    })}
                  </span>
                  <span>
                    {t("transfer.progressFiles", {
                      done: activeOperation.filesProcessed,
                      total: activeOperation.filesTotal,
                    })}
                  </span>
                </div>
                {activeOperation.currentLabel && (
                  <div className="muted mono transfer-path" style={{ fontSize: 11 }}>
                    {activeOperation.currentLabel}
                  </div>
                )}
                <div className="row" style={{ justifyContent: "flex-end", marginTop: 6 }}>
                  <button
                    type="button"
                    className="danger"
                    disabled={cancelling}
                    onClick={() => void handleCancelOperation()}
                    data-testid="transfer-cancel-btn"
                  >
                    <XCircle size={13} />
                    <span>{cancelling ? t("transfer.cancelling") : t("transfer.cancelOperation")}</span>
                  </button>
                </div>
              </section>
            )}

            {/* TERMINAL OPERATION & REPORT VIEW */}
            {isTerminalOp && activeOperation && (
              <section className="transfer-section" data-testid="transfer-result-view">
                <div className="row-between" style={{ flexWrap: "wrap" }}>
                  <span className="row">
                    {activeOperation.state === "completed" ? (
                      <CheckCircle2 size={16} style={{ color: "var(--ok)" }} />
                    ) : activeOperation.state === "cancelled" ? (
                      <AlertTriangle size={16} style={{ color: "var(--warn)" }} />
                    ) : (
                      <XCircle size={16} style={{ color: "var(--danger)" }} />
                    )}
                    <strong>
                      {activeOperation.state === "cancelled"
                        ? t("transfer.cancelledTitle")
                        : activeOperation.state === "failed"
                          ? t("transfer.failedTitle")
                          : report?.verifiedOnly
                            ? t("transfer.completedVerifyTitle")
                            : activeOperation.direction === "export"
                              ? t("transfer.completedExportTitle")
                              : t("transfer.completedImportTitle")}
                    </strong>
                  </span>
                  <span
                    className={`pill ${
                      activeOperation.state === "completed"
                        ? "ok"
                        : activeOperation.state === "cancelled"
                          ? "warn"
                          : "danger"
                    }`}
                  >
                    {transferPhaseLabel(t, activeOperation.phase)}
                  </span>
                </div>

                {activeOperation.errorMessage && (
                  <div role="alert" className="banner alert">
                    <span className="transfer-path">
                      {activeOperation.errorCode ? `${activeOperation.errorCode}: ` : ""}
                      {activeOperation.errorMessage}
                    </span>
                  </div>
                )}

                {report && (
                  <>
                    <div className="transfer-meta-grid">
                      <div>
                        <div className="muted">{t("transfer.projectIdLabel")}</div>
                        <div className="mono transfer-path">{report.projectId}</div>
                      </div>
                      {report.archiveSha256 && (
                        <div>
                          <div className="muted">{t("transfer.archiveSha")}</div>
                          <div className="mono transfer-path">{report.archiveSha256}</div>
                        </div>
                      )}
                      {report.destinationDisplay && (
                        <div>
                          <div className="muted">
                            {report.direction === "export" ? t("transfer.saveDestination") : t("transfer.destFolder")}
                          </div>
                          <div className="mono transfer-path">{report.destinationDisplay}</div>
                        </div>
                      )}
                    </div>

                    <div className="muted" style={{ fontSize: 12 }}>
                      {t("transfer.verifiedCounts", {
                        entries: report.entriesVerified,
                        objects: report.objectsVerified,
                        seq: report.sequence,
                      })}
                      {report.archiveBytes ? ` · ${formatByteSize(report.archiveBytes)}` : ""}
                    </div>

                    {report.direction === "export" && !isDesktop && downloadTarget && (
                      <div className="row" style={{ marginTop: 4 }}>
                        <button
                          type="button"
                          className="primary"
                          disabled={downloading}
                          onClick={() => void handleWebDownload()}
                          data-testid="transfer-download-btn"
                        >
                          <Download size={13} />
                          <span>{downloading ? t("transfer.downloading") : t("transfer.downloadArchive")}</span>
                        </button>
                      </div>
                    )}

                    {/* EXTERNAL_DATA_MISSING read-only banner & verified re-bind flow */}
                    {report.direction === "import" && remainingMissingExternal.length > 0 && (
                      <div
                        role="alert"
                        className="banner warn"
                        style={{ flexDirection: "column", alignItems: "stretch", gap: 6 }}
                        data-testid="report-external-missing"
                      >
                        <div className="row">
                          <ShieldAlert size={14} style={{ flexShrink: 0 }} />
                          <strong>{t("transfer.readOnlyBannerTitle")}</strong>
                        </div>
                        <div style={{ fontSize: 12 }}>{t("transfer.readOnlyBannerDesc")}</div>
                        {!isDesktop && <div className="muted">{t("transfer.rebindDesktopOnly")}</div>}
                        <ul className="transfer-list">
                          {remainingMissingExternal.map(ds => {
                            const key = externalDatasetKey(ds.datasetId, ds.revision);
                            return (
                              <li key={key} className="transfer-list-item">
                                <div className="row-between" style={{ flexWrap: "wrap", gap: 6 }}>
                                  <span className="mono transfer-path">
                                    {ds.label || ds.datasetId} ({key}) · {formatByteSize(ds.bytes)}
                                  </span>
                                  {isDesktop && !report.verifiedOnly && (
                                    <button
                                      type="button"
                                      disabled={rebindingKey !== null}
                                      onClick={() => void handleRebind(report.projectId, ds)}
                                      data-testid={`rebind-dataset-${ds.datasetId}-${ds.revision}`}
                                    >
                                      <Link2 size={12} />
                                      <span>
                                        {rebindingKey === key ? t("transfer.rebinding") : t("transfer.rebindAction")}
                                      </span>
                                    </button>
                                  )}
                                </div>
                                <div className="muted mono transfer-path" style={{ fontSize: 11 }}>
                                  SHA-256: {ds.digest}
                                </div>
                                {ds.affectedResultIds.length > 0 && (
                                  <div className="muted" style={{ fontSize: 11 }}>
                                    {t("transfer.externalAffected", { results: ds.affectedResultIds.join(", ") })}
                                  </div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      </div>
                    )}

                    {/* Security & re-verification notices (never auto-trust or auto-run) */}
                    {report.direction === "import" && (
                      <div className="transfer-notices" data-testid="restore-security-notices">
                        <div className="row" style={{ marginBottom: 4 }}>
                          <ShieldCheck size={13} className="accent-icon" />
                          <strong>{t("transfer.securityNoticesTitle")}</strong>
                        </div>
                        <ul className="transfer-notice-list">
                          <li>{t("transfer.noticeUntrusted")}</li>
                          <li>{t("transfer.noticeEnv")}</li>
                          {report.skillsRequiringApproval.length > 0 && (
                            <li data-testid="restore-notice-skills">
                              {t("transfer.noticeSkills", { count: report.skillsRequiringApproval.length })}
                            </li>
                          )}
                          {report.leanReverifyRequired && (
                            <li data-testid="restore-notice-lean">{t("transfer.noticeLean")}</li>
                          )}
                          {report.gitBundleAvailable && (
                            <li data-testid="restore-notice-git">{t("transfer.noticeGitBundle")}</li>
                          )}
                        </ul>
                      </div>
                    )}

                    {/* Restored / Needs Reconnect / Excluded */}
                    {renderCategorySection(
                      "transfer.reportRestored",
                      report.restored,
                      "restore-section-restored",
                      "ok",
                    )}
                    {renderCategorySection(
                      "transfer.reportNeedsReconnect",
                      report.needsReconnect,
                      "restore-section-reconnect",
                      report.needsReconnect.length > 0 ? "warn" : "",
                    )}
                    {renderCategorySection("transfer.reportExcluded", report.excluded, "restore-section-excluded", "")}
                  </>
                )}

                <div className="row" style={{ justifyContent: "flex-end", marginTop: 8 }}>
                  <button
                    type="button"
                    className="ghost"
                    onClick={resetForNewTransfer}
                    data-testid="transfer-reset-btn"
                  >
                    <span>{t("transfer.startAnother")}</span>
                  </button>
                  {report && report.direction === "import" && !report.verifiedOnly && (
                    <button
                      type="button"
                      className="primary"
                      onClick={() => {
                        void onOpenRestoredProject(report.projectId).then(() => closeWizard());
                      }}
                      data-testid="transfer-open-restored-btn"
                    >
                      <PackageCheck size={13} />
                      <span>{t("transfer.openRestored")}</span>
                    </button>
                  )}
                </div>
              </section>
            )}

            {/* PLANNING & CONFIGURATION FORM */}
            {!isRunningOp && !isTerminalOp && (
              <>
                {wizardMode === "export" ? (
                  <section className="transfer-section" data-testid="transfer-export-setup">
                    {projects.length === 0 ? (
                      <div className="muted">{t("transfer.noProjectToExport")}</div>
                    ) : (
                      <>
                        <label className="transfer-field">
                          <span>{t("transfer.selectProject")}</span>
                          <select
                            value={selectedProjectId}
                            onChange={e => {
                              setSelectedProjectId(e.target.value);
                              setSaveHandle(null);
                              setEmbeddedDatasets({});
                              setIncludeGitBundle(false);
                              setExportConfirmed(false);
                            }}
                            data-testid="transfer-export-project-select"
                          >
                            {projects.map(p => (
                              <option key={p.projectId} value={p.projectId}>
                                {formatProjectDisplayName(t, p.root, projects)} (seq {p.sequence})
                              </option>
                            ))}
                          </select>
                        </label>

                        {isDesktop ? (
                          <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
                            <div style={{ minWidth: 0 }}>
                              <div className="muted" style={{ fontSize: 11.5 }}>
                                {t("transfer.saveDestination")}
                              </div>
                              <div className="mono transfer-path" data-testid="transfer-save-display">
                                {saveHandle ? saveHandle.displayName : "—"}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => void handlePickSave()}
                              data-testid="transfer-pick-save-btn"
                            >
                              <FolderOpen size={13} />
                              <span>{saveHandle ? t("transfer.changeSaveFile") : t("transfer.chooseSaveFile")}</span>
                            </button>
                          </div>
                        ) : (
                          <div className="muted" style={{ fontSize: 12 }}>
                            {t("transfer.webSaveHint")}
                          </div>
                        )}
                      </>
                    )}
                  </section>
                ) : (
                  <section className="transfer-section" data-testid="transfer-import-setup">
                    <div className="row-between" style={{ flexWrap: "wrap", gap: 8 }}>
                      <div style={{ minWidth: 0 }}>
                        <div className="muted" style={{ fontSize: 11.5 }}>
                          {t("transfer.sourceArchive")}
                        </div>
                        <div className="mono transfer-path" data-testid="transfer-source-display">
                          {sourceHandle
                            ? `${sourceHandle.displayName}${
                                sourceHandle.sizeBytes ? ` (${formatByteSize(sourceHandle.sizeBytes)})` : ""
                              }`
                            : "—"}
                        </div>
                      </div>
                      {isDesktop ? (
                        <button
                          type="button"
                          onClick={() => void handlePickOpenDesktop()}
                          data-testid="transfer-pick-open-btn"
                        >
                          <FolderOpen size={13} />
                          <span>{sourceHandle ? t("transfer.changeSourceFile") : t("transfer.chooseSourceFile")}</span>
                        </button>
                      ) : (
                        <>
                          <input
                            ref={fileInputRef}
                            type="file"
                            accept=".adept,.zip,.json"
                            style={{ display: "none" }}
                            data-testid="transfer-web-file-input"
                            onChange={e => {
                              const file = e.target.files?.[0];
                              e.target.value = "";
                              if (file) void handleWebFileUpload(file);
                            }}
                          />
                          {uploading ? (
                            <button
                              type="button"
                              className="danger"
                              onClick={() => uploadAbortRef.current?.abort()}
                              data-testid="transfer-cancel-upload-btn"
                            >
                              <XCircle size={13} />
                              <span>{t("transfer.cancelUpload")}</span>
                            </button>
                          ) : (
                            <button
                              type="button"
                              onClick={() => fileInputRef.current?.click()}
                              data-testid="transfer-web-upload-btn"
                            >
                              <Upload size={13} />
                              <span>
                                {sourceHandle ? t("transfer.changeSourceFile") : t("transfer.chooseSourceFile")}
                              </span>
                            </button>
                          )}
                        </>
                      )}
                    </div>

                    {!isDesktop && (
                      <div className="muted" style={{ fontSize: 12 }}>
                        {uploading ? t("transfer.uploading") : t("transfer.webUploadHint")}
                      </div>
                    )}

                    {sourceHandle &&
                      (isDesktop ? (
                        <div className="row-between" style={{ flexWrap: "wrap", gap: 8, marginTop: 4 }}>
                          <div style={{ minWidth: 0 }}>
                            <div className="muted" style={{ fontSize: 11.5 }}>
                              {t("transfer.destFolder")}
                            </div>
                            <div className="mono transfer-path" data-testid="transfer-dest-display">
                              {destHandle ? destHandle.displayName : "—"}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => void handlePickDestDesktop()}
                            data-testid="transfer-pick-dest-btn"
                          >
                            <FolderOpen size={13} />
                            <span>{destHandle ? t("transfer.changeDestFolder") : t("transfer.chooseDestFolder")}</span>
                          </button>
                        </div>
                      ) : (
                        <div className="muted" style={{ fontSize: 12 }}>
                          {t("transfer.webDestHint")}
                        </div>
                      ))}
                  </section>
                )}

                {planning && (
                  <div className="row muted" style={{ padding: "8px 4px" }} data-testid="transfer-planning">
                    <Loader2 size={14} className="spin" />
                    <span>{t("transfer.planning")}</span>
                  </div>
                )}

                {plan && !planning && (
                  <>
                    {/* Unverified preview banner for imports */}
                    {plan.unverified && (
                      <div
                        className="banner warn"
                        style={{ alignItems: "flex-start" }}
                        data-testid="transfer-unverified-banner"
                      >
                        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <span className="row">
                            <ShieldAlert size={14} />
                            <span className="pill warn" data-testid="transfer-unverified-badge">
                              {t("transfer.unverifiedBadge")}
                            </span>
                          </span>
                          <span style={{ fontSize: 12 }}>{t("transfer.unverifiedDesc")}</span>
                        </div>
                      </div>
                    )}

                    {/* Composition & Disk Space */}
                    <section className="transfer-section" data-testid="transfer-composition">
                      <div className="row-between">
                        <strong>{t("transfer.compositionTitle")}</strong>
                        <button
                          type="button"
                          className="ghost"
                          style={{ padding: "2px 6px", fontSize: 11.5 }}
                          onClick={() => void runPlan()}
                          data-testid="transfer-replan-btn"
                        >
                          <RefreshCw size={12} />
                          <span>{t("transfer.replan")}</span>
                        </button>
                      </div>

                      <div className="transfer-meta-grid">
                        <div>
                          <div className="muted">{t("transfer.formatVersion")}</div>
                          <div className="mono">
                            {plan.manifest ? `${plan.manifest.format} v${plan.manifest.version}` : plan.format}
                          </div>
                        </div>
                        <div>
                          <div className="muted">{t("transfer.sequenceLabel")}</div>
                          <div className="mono" data-testid="transfer-plan-sequence">
                            N = {plan.sequence}
                          </div>
                        </div>
                        <div>
                          <div className="muted">{t("transfer.projectIdLabel")}</div>
                          <div className="mono transfer-path">{plan.projectId}</div>
                        </div>
                      </div>

                      <ul className="transfer-summary-list">
                        <li>
                          {t("transfer.journalSummary", {
                            segments: plan.composition.eventSegments,
                            events: plan.composition.eventCount,
                          })}
                        </li>
                        <li>
                          {t("transfer.casSummary", {
                            count: plan.composition.casObjects,
                            size: formatByteSize(plan.composition.casBytes),
                          })}
                        </li>
                        <li>
                          {t("transfer.workspaceSummary", {
                            count: plan.composition.workspaceFiles,
                            size: formatByteSize(plan.composition.workspaceBytes),
                          })}
                        </li>
                        <li>
                          {t("transfer.streamsSummary", {
                            count: plan.composition.streamFiles,
                            size: formatByteSize(plan.composition.streamBytes),
                          })}
                        </li>
                        <li className="mono" style={{ fontWeight: 500 }}>
                          {t("transfer.totalSummary", {
                            files: plan.composition.totalFiles,
                            uncompressed: formatByteSize(plan.composition.totalUncompressedBytes),
                            estimated: formatByteSize(plan.composition.estimatedArchiveBytes),
                          })}
                        </li>
                      </ul>

                      {(plan.freeDiskBytes || plan.requiredDiskBytes) && (
                        <div className="row" style={{ fontSize: 12 }} data-testid="transfer-disk-space">
                          <HardDrive size={13} className="muted" />
                          <span>
                            {t("transfer.diskSpace", {
                              free: formatByteSize(plan.freeDiskBytes),
                              required: formatByteSize(plan.requiredDiskBytes),
                            })}
                          </span>
                          {plan.issues.some(i => i.code === "DISK_SPACE_LOW") && (
                            <span className="pill danger">{t("transfer.diskSpaceLow")}</span>
                          )}
                        </div>
                      )}
                    </section>

                    {/* External datasets opt-in (Export) or summary (Import) */}
                    <section className="transfer-section" data-testid="transfer-external-section">
                      <strong>{t("transfer.externalTitle")}</strong>
                      <div className="muted" style={{ fontSize: 11.5 }}>
                        {t("transfer.externalDefaultNote")}
                      </div>
                      {plan.externalDatasets.length === 0 ? (
                        <div className="muted" style={{ fontSize: 12 }}>
                          {t("transfer.externalEmpty")}
                        </div>
                      ) : (
                        <ul className="transfer-list">
                          {plan.externalDatasets.map(ds => {
                            const key = externalDatasetKey(ds.datasetId, ds.revision);
                            const checked = Boolean(embeddedDatasets[key]);
                            const canEmbed = ds.available && ds.distributionAllowed;
                            return (
                              <li key={key} className="transfer-list-item">
                                <div className="row-between" style={{ flexWrap: "wrap", gap: 6 }}>
                                  <span className="mono transfer-path">
                                    {ds.label || ds.datasetId} ({key}) · {formatByteSize(ds.bytes)}
                                  </span>
                                  <span className="row" style={{ gap: 4 }}>
                                    {!ds.available && (
                                      <span className="pill warn">{t("transfer.externalUnavailable")}</span>
                                    )}
                                    {!ds.distributionAllowed && (
                                      <span className="pill warn">{t("transfer.externalRestricted")}</span>
                                    )}
                                    {ds.license && <span className="pill mono">{ds.license}</span>}
                                  </span>
                                </div>
                                <div className="muted mono transfer-path" style={{ fontSize: 11 }}>
                                  SHA-256: {ds.digest}
                                </div>
                                {ds.affectedResultIds.length > 0 && (
                                  <div className="muted" style={{ fontSize: 11 }}>
                                    {t("transfer.externalAffected", { results: ds.affectedResultIds.join(", ") })}
                                  </div>
                                )}
                                {wizardMode === "export" ? (
                                  <label className="transfer-checkbox">
                                    <input
                                      type="checkbox"
                                      checked={checked}
                                      disabled={!canEmbed}
                                      onChange={e => handleToggleDataset(key, e.target.checked)}
                                      data-testid={`external-embed-${ds.datasetId}-${ds.revision}`}
                                    />
                                    <span>{t("transfer.externalIncludeCopy", { size: formatByteSize(ds.bytes) })}</span>
                                  </label>
                                ) : (
                                  <div className="muted" style={{ fontSize: 11.5 }}>
                                    {ds.selectedMode === "embed"
                                      ? t("transfer.externalIncludeCopy", { size: formatByteSize(ds.bytes) })
                                      : t("transfer.externalLinkOnly")}
                                  </div>
                                )}
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </section>

                    {/* Git history opt-in */}
                    {plan.git && (
                      <section className="transfer-section" data-testid="transfer-git-section">
                        <div className="row">
                          <GitBranch size={13} className="accent-icon" />
                          <strong>{t("transfer.gitTitle")}</strong>
                        </div>
                        <div className="muted" style={{ fontSize: 11.5 }}>
                          {t("transfer.gitDefaultNote")}
                        </div>
                        {!plan.git.available ? (
                          <div className="muted" style={{ fontSize: 12 }}>
                            {t("transfer.gitUnavailable")}
                          </div>
                        ) : !plan.git.isRepo ? (
                          <div className="muted" style={{ fontSize: 12 }}>
                            {t("transfer.gitNotRepo")}
                          </div>
                        ) : (
                          <>
                            <div className="mono transfer-path" style={{ fontSize: 12 }}>
                              {t("transfer.gitBranchHead", {
                                branch: plan.git.branch || "HEAD",
                                head: plan.git.head ? plan.git.head.slice(0, 12) : "—",
                              })}
                            </div>
                            {plan.git.dirty && (
                              <div className="muted" style={{ fontSize: 12 }}>
                                {t("transfer.gitDirtyWarning", { count: plan.git.dirtyCount })}
                              </div>
                            )}
                            {plan.git.worktreeCount > 0 && (
                              <div className="muted" style={{ fontSize: 12 }}>
                                {t("transfer.gitWorktreeWarning", { count: plan.git.worktreeCount })}
                              </div>
                            )}
                            {plan.git.hasLfs && (
                              <div className="pill warn" style={{ alignSelf: "flex-start" }}>
                                {t("transfer.gitLfsNotice")}
                              </div>
                            )}
                            {plan.git.hasSubmodules && (
                              <div className="pill warn" style={{ alignSelf: "flex-start" }}>
                                {t("transfer.gitSubmodulesNotice")}
                              </div>
                            )}
                            {wizardMode === "export" && (
                              <label className="transfer-checkbox">
                                <input
                                  type="checkbox"
                                  checked={includeGitBundle}
                                  onChange={e => handleToggleGitBundle(e.target.checked)}
                                  data-testid="transfer-git-bundle-checkbox"
                                />
                                <span>{t("transfer.gitIncludeBundle")}</span>
                              </label>
                            )}
                          </>
                        )}
                      </section>
                    )}

                    {/* projectId Collision Guidance (Import) */}
                    {wizardMode === "import" && plan.projectIdConflict && (
                      <section
                        className="transfer-section transfer-collision-box"
                        role="alert"
                        data-testid="transfer-collision-guidance"
                      >
                        <div className="row">
                          <AlertTriangle size={14} style={{ color: "var(--warn)" }} />
                          <strong>{t("transfer.collisionTitle")}</strong>
                        </div>
                        <div style={{ fontSize: 12 }}>{t("transfer.collisionDesc")}</div>
                        <label className="transfer-checkbox">
                          <input
                            type="radio"
                            name="projectIdConflictPolicy"
                            checked={conflictPolicy === "inspect-only"}
                            onChange={() => setConflictPolicy("inspect-only")}
                            data-testid="collision-inspect-only"
                          />
                          <span>{t("transfer.collisionInspect")}</span>
                        </label>
                        <label className="transfer-checkbox">
                          <input
                            type="radio"
                            name="projectIdConflictPolicy"
                            checked={conflictPolicy === "close-existing"}
                            onChange={() => setConflictPolicy("close-existing")}
                            data-testid="collision-close-existing"
                          />
                          <span>{t("transfer.collisionClose")}</span>
                        </label>
                      </section>
                    )}

                    {/* Exclusions */}
                    <details className="transfer-details" open={plan.exclusions.length > 0}>
                      <summary>
                        <span>{t("transfer.exclusionsTitle", { count: plan.exclusions.length })}</span>
                      </summary>
                      {plan.exclusions.length === 0 ? (
                        <div className="muted" style={{ padding: "4px 0" }}>
                          {t("transfer.exclusionsEmpty")}
                        </div>
                      ) : (
                        <ul className="transfer-list">
                          {plan.exclusions.map(ex => (
                            <li key={`${ex.category}:${ex.reason}`} className="transfer-list-item">
                              <div className="row-between">
                                <span className="mono">{ex.category}</span>
                                <span className="pill mono">{ex.count}</span>
                              </div>
                              <div className="muted transfer-path">{ex.reason}</div>
                              {ex.samplePaths && ex.samplePaths.length > 0 && (
                                <div className="muted mono transfer-path" style={{ fontSize: 11 }}>
                                  {ex.samplePaths.join(", ")}
                                </div>
                              )}
                            </li>
                          ))}
                        </ul>
                      )}
                    </details>

                    {/* Issues / Leak Warnings */}
                    {plan.issues.length > 0 && (
                      <section className="transfer-section" data-testid="transfer-issues-section">
                        <strong>{t("transfer.issuesTitle", { count: plan.issues.length })}</strong>
                        {hasSecretBlocker && (
                          <div role="alert" className="banner alert" data-testid="transfer-secret-blocker">
                            <span>{t("transfer.secretBlockedNote")}</span>
                          </div>
                        )}
                        <ul className="transfer-list">
                          {plan.issues.map((issue, idx) => (
                            <li key={`${issue.code}:${issue.subjectId ?? idx}`} className="transfer-list-item">
                              <div className="row" style={{ gap: 6 }}>
                                <span
                                  className={`pill ${
                                    issue.blocking || issue.severity === "error"
                                      ? "danger"
                                      : issue.severity === "warning"
                                        ? "warn"
                                        : ""
                                  }`}
                                >
                                  {issue.blocking || issue.severity === "error"
                                    ? t("transfer.blockingBadge")
                                    : issue.severity === "warning"
                                      ? t("transfer.warningBadge")
                                      : t("transfer.infoBadge")}
                                </span>
                                <span className="mono">{issue.code}</span>
                                {issue.category && <span className="pill mono">{issue.category}</span>}
                                {issue.subjectId && <span className="muted mono transfer-path">{issue.subjectId}</span>}
                              </div>
                              <div className="transfer-path" style={{ fontSize: 12 }}>
                                {issue.message}
                              </div>
                            </li>
                          ))}
                        </ul>
                      </section>
                    )}

                    {/* Export Confirmation Checkbox */}
                    {wizardMode === "export" && (
                      <label className="transfer-checkbox transfer-confirm-box">
                        <input
                          type="checkbox"
                          checked={exportConfirmed}
                          disabled={!plan.canProceed}
                          onChange={e => setExportConfirmed(e.target.checked)}
                          data-testid="transfer-confirm-export-checkbox"
                        />
                        <span>{t("transfer.confirmExportLabel")}</span>
                      </label>
                    )}
                  </>
                )}
              </>
            )}
          </div>

          <div className="transfer-wizard-footer">
            <button type="button" className="ghost" onClick={closeWizard}>
              <span>{t("common.close")}</span>
            </button>

            {!isRunningOp && !isTerminalOp && plan && !planning && (
              <div className="row" style={{ gap: 8 }}>
                {wizardMode === "import" && (
                  <button
                    type="button"
                    disabled={!plan.canProceed || starting}
                    onClick={() => void handleStart(true)}
                    data-testid="transfer-verify-only-btn"
                  >
                    <ShieldCheck size={13} />
                    <span>{t("transfer.verifyOnly")}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="primary"
                  disabled={
                    !plan.canProceed ||
                    starting ||
                    (wizardMode === "export" && (!exportConfirmed || exportNeedsSavePath)) ||
                    (wizardMode === "import" && importNeedsDestPath)
                  }
                  onClick={() =>
                    void handleStart(
                      wizardMode === "import" && plan.projectIdConflict && conflictPolicy === "inspect-only",
                    )
                  }
                  data-testid="transfer-start-btn"
                >
                  {wizardMode === "export" ? <Download size={13} /> : <Upload size={13} />}
                  <span>
                    {wizardMode === "export"
                      ? t("transfer.startExport")
                      : plan.projectIdConflict && conflictPolicy === "inspect-only"
                        ? t("transfer.verifyOnly")
                        : t("transfer.startRestore")}
                  </span>
                </button>
              </div>
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
