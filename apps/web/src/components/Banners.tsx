import React from "react";
import type { MissingExternalDataset } from "../../../../packages/contracts/src/browser.ts";
import { useTranslate } from "../hooks/useTranslate.ts";
import type { Locale } from "../i18n/index.ts";
import { errorText } from "../lib/errorText.ts";
import { formatRootName, restoreSkipReason } from "../lib/projectFailures.ts";
import {
  formatByteSize,
  isDesktopTransferAvailable,
  progressPercent,
  rebindExternalDatasetDesktop,
} from "../lib/transferClient.ts";
import { isShown, setAlert, setNotice, useBanners } from "../store/banners.ts";
import { getOutboxStorage, subscribeOutboxStorage } from "../store/outbox.ts";
import { SAMPLE_NAMES } from "../lib/projectDisplay.ts";
import { dismissRestoreNotice, useProjectList } from "../store/projectList.ts";
import { openData, useProjectData } from "../store/projectData.ts";
import { useTransferStore } from "../store/transfer.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { ConnectionState } from "../transport/client.ts";
import { transferPhaseLabel } from "./ProjectTransferWizard.tsx";

type Props = {
  locale: Locale;
  activeProjectId: string | null;
  connection: ConnectionState;
  connectionError: string;
  dismissNarrowHint: () => void;
  onStartHost: () => void;
  onRefreshAfterRebind?: () => Promise<void>;
};

/** Everything that the window says above the workspace. */
export function Banners({
  locale,
  activeProjectId,
  connection,
  connectionError,
  dismissNarrowHint,
  onStartHost,
  onRefreshAfterRebind,
}: Props) {
  const t = useTranslate(locale);
  const { alert, notice } = useBanners();
  const { projects, recent, restore: restoreReport, dismissedRestoreAt, registryError } = useProjectList();
  const {
    wizardOpen,
    activeOperation,
    missingExternalByProject,
    openExport,
    openImport,
    rememberMissingExternal,
    clearMissingExternal,
  } = useTransferStore();
  const [rebindingKey, setRebindingKey] = React.useState<string | null>(null);
  const activeProject = projects.find(p => p.projectId === activeProjectId);
  const isExternalMissingReadOnly = Boolean(
    activeProject?.readOnly && activeProject?.readOnlyReason === "EXTERNAL_DATA_MISSING",
  );
  const missingDatasets: MissingExternalDataset[] = activeProjectId
    ? (missingExternalByProject[activeProjectId] ?? [])
    : [];
  const isDesktop = isDesktopTransferAvailable();
  const runningBackgroundTransfer =
    !wizardOpen && activeOperation && (activeOperation.state === "running" || activeOperation.state === "queued")
      ? activeOperation
      : null;

  const handleBannerRebind = async (projectId: string, ds: MissingExternalDataset) => {
    const key = `${ds.datasetId}@${ds.revision}`;
    setRebindingKey(key);
    try {
      const res = await rebindExternalDatasetDesktop(projectId, {
        datasetId: ds.datasetId,
        revision: ds.revision,
        digest: ds.digest,
      });
      if (res === null) return;
      const remaining = missingDatasets.filter(item => `${item.datasetId}@${item.revision}` !== key);
      if (remaining.length === 0) clearMissingExternal(projectId);
      else rememberMissingExternal(projectId, remaining);
      setNotice(t("transfer.rebindSuccess", { id: key }), projectId);
      if (onRefreshAfterRebind) await onRefreshAfterRebind();
    } catch (err) {
      setAlert(errorText(t, err), projectId);
    } finally {
      setRebindingKey(null);
    }
  };
  /** The list of recent projects says which of them are samples. One that is not in it any more has the name of its folder. */
  const nameOf = ({ projectId, root }: { projectId: string; root: string }) => {
    const kind = recent.find(p => p.projectId === projectId && p.root === root)?.sampleKind;
    return kind ? t(SAMPLE_NAMES[kind]) : formatRootName(root);
  };
  const chatsNotSaved = useProjectData(s => openData(s).chatsNotSaved);
  const narrowHint = useAppStore(s => s.narrowHint);
  // Read on every render and subscribed before any effect runs, so a fallback is never missed.
  const outboxStorage = React.useSyncExternalStore(subscribeOutboxStorage, getOutboxStorage, getOutboxStorage);

  return (
    <>
      {isShown(alert, activeProjectId) && (
        <div role="alert" className="banner alert" style={{ margin: "6px 12px 0" }}>
          <span>{alert.text}</span>
          <button
            type="button"
            className="ghost"
            aria-label={t("a11y.dismiss")}
            title={t("a11y.dismiss")}
            onClick={() => setAlert("")}
          >
            ×
          </button>
        </div>
      )}
      {connection === "foreignHost" && (
        <div role="alert" className="banner alert" style={{ margin: "6px 12px 0" }} data-testid="foreign-host">
          {t("status.foreignHost")}
        </div>
      )}
      {connection === "hostStarting" && (
        <div role="status" className="banner warn" style={{ margin: "6px 12px 0" }} data-testid="host-starting">
          {t("status.hostStarting")}
        </div>
      )}
      {connection === "hostFailed" && (
        <div role="alert" className="banner alert" style={{ margin: "6px 12px 0" }} data-testid="host-failed">
          <span>{t("status.hostFailed", { reason: connectionError })}</span>
          <button type="button" onClick={onStartHost} data-testid="host-start">
            {t("status.startHost")}
          </button>
        </div>
      )}
      {connectionError && connection !== "hostFailed" && (
        <div role="status" className="banner warn" style={{ margin: "6px 12px 0" }}>
          {t("status.reconnecting")} · {connectionError}
        </div>
      )}
      {outboxStorage.mode === "memory" && (
        <div role="status" className="banner warn" style={{ margin: "6px 12px 0" }} data-testid="outbox-memory-warning">
          {t("outbox.memoryOnly", { reason: outboxStorage.reason })}
        </div>
      )}
      {restoreReport?.at &&
        restoreReport.skipped.length > 0 &&
        dismissedRestoreAt !== restoreReport.at &&
        (() => {
          const at = restoreReport.at;
          return (
            <div
              role="status"
              className="banner warn"
              style={{ margin: "6px 12px 0", alignItems: "flex-start" }}
              data-testid="restore-notice"
            >
              <div>
                <div>{t("restore.title")}</div>
                <ul style={{ margin: "4px 0", paddingLeft: 18 }}>
                  {restoreReport.skipped.map(s => (
                    <li key={s.projectId} title={s.root} data-testid="restore-notice-item">
                      <span className="mono">{nameOf(s)}</span> — {restoreSkipReason(t, s)}
                    </li>
                  ))}
                </ul>
                <div className="muted">{t("restore.hint")}</div>
              </div>
              <button
                type="button"
                className="ghost"
                aria-label={t("restore.dismiss")}
                title={t("restore.dismiss")}
                onClick={() => dismissRestoreNotice(at)}
                data-testid="restore-notice-dismiss"
              >
                ×
              </button>
            </div>
          );
        })()}
      {registryError && (
        <div role="status" className="banner warn" style={{ margin: "6px 12px 0" }} data-testid="registry-error">
          {t("restore.registryError", { error: registryError })}
        </div>
      )}
      {chatsNotSaved !== null && (
        <div role="alert" className="banner warn" style={{ margin: "6px 12px 0" }} data-testid="chats-not-saved">
          {t("center.chatsNotSaved", { reason: chatsNotSaved })}
        </div>
      )}
      {narrowHint && (
        <div role="status" className="banner status" style={{ margin: "6px 12px 0" }} data-testid="narrow-panels-hint">
          <span>{t("panels.narrowHint")}</span>
          <button
            type="button"
            className="ghost"
            aria-label={t("a11y.dismiss")}
            title={t("a11y.dismiss")}
            onClick={dismissNarrowHint}
            data-testid="narrow-panels-hint-dismiss"
          >
            ×
          </button>
        </div>
      )}
      {runningBackgroundTransfer && (
        <div
          role="status"
          className="banner status"
          style={{ margin: "6px 12px 0" }}
          data-testid="transfer-background-banner"
        >
          <span>
            {t("transfer.bannerRunning", {
              phase: transferPhaseLabel(t, runningBackgroundTransfer.phase),
              pct: progressPercent(runningBackgroundTransfer.bytesProcessed, runningBackgroundTransfer.bytesTotal),
              done: formatByteSize(runningBackgroundTransfer.bytesProcessed),
              total: formatByteSize(runningBackgroundTransfer.bytesTotal),
            })}
          </span>
          <button
            type="button"
            onClick={() => {
              if (runningBackgroundTransfer.direction === "export") openExport(activeProjectId);
              else openImport(null);
            }}
            data-testid="transfer-banner-reconnect"
          >
            {t("transfer.bannerOpen")}
          </button>
        </div>
      )}
      {isExternalMissingReadOnly && activeProjectId && (
        <div
          role="alert"
          className="banner warn"
          style={{ margin: "6px 12px 0", flexDirection: "column", alignItems: "stretch", gap: 6 }}
          data-testid="external-data-missing-banner"
        >
          <div className="row-between" style={{ flexWrap: "wrap", gap: 6 }}>
            <strong>{t("transfer.readOnlyBannerTitle")}</strong>
            <span className="pill warn">{t("transfer.readOnlyBadge")}</span>
          </div>
          <div style={{ fontSize: 12 }}>{t("transfer.readOnlyBannerDesc")}</div>
          {!isDesktop && <div className="muted">{t("transfer.rebindDesktopOnly")}</div>}
          {missingDatasets.length > 0 && (
            <ul style={{ margin: 0, paddingLeft: 18, display: "flex", flexDirection: "column", gap: 4 }}>
              {missingDatasets.map(ds => {
                const key = `${ds.datasetId}@${ds.revision}`;
                return (
                  <li key={key} className="row-between" style={{ flexWrap: "wrap", gap: 6 }}>
                    <span className="mono transfer-path">
                      {ds.label || ds.datasetId} ({key}) · {formatByteSize(ds.bytes)}
                    </span>
                    {isDesktop && (
                      <button
                        type="button"
                        disabled={rebindingKey !== null}
                        onClick={() => void handleBannerRebind(activeProjectId, ds)}
                        data-testid={`banner-rebind-${ds.datasetId}-${ds.revision}`}
                      >
                        {rebindingKey === key ? t("transfer.rebinding") : t("transfer.rebindAction")}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
      {isShown(notice, activeProjectId) && (
        <div role="status" className="banner status" style={{ margin: "6px 12px 0" }}>
          <span>{notice.text}</span>
          {notice.action && (
            <button type="button" onClick={notice.action.run} data-testid={notice.action.testId}>
              {notice.action.label}
            </button>
          )}
          <button
            type="button"
            className="ghost"
            aria-label={t("a11y.dismiss")}
            title={t("a11y.dismiss")}
            onClick={() => setNotice("")}
          >
            ×
          </button>
        </div>
      )}
    </>
  );
}
