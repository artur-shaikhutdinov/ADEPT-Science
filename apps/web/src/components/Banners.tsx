import React from "react";
import { useTranslate } from "../hooks/useTranslate.ts";
import type { Locale } from "../i18n/index.ts";
import { formatRootName, restoreSkipReason } from "../lib/projectFailures.ts";
import { isShown, setAlert, setNotice, useBanners } from "../store/banners.ts";
import { getOutboxStorage, subscribeOutboxStorage } from "../store/outbox.ts";
import { SAMPLE_NAMES } from "../lib/projectDisplay.ts";
import { dismissRestoreNotice, useProjectList } from "../store/projectList.ts";
import { openData, useProjectData } from "../store/projectData.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { ConnectionState } from "../transport/client.ts";

type Props = {
  locale: Locale;
  activeProjectId: string | null;
  connection: ConnectionState;
  connectionError: string;
  dismissNarrowHint: () => void;
  onStartHost: () => void;
};

/** Everything that the window says above the workspace. */
export function Banners({
  locale,
  activeProjectId,
  connection,
  connectionError,
  dismissNarrowHint,
  onStartHost,
}: Props) {
  const t = useTranslate(locale);
  const { alert, notice } = useBanners();
  const { recent, restore: restoreReport, dismissedRestoreAt, registryError } = useProjectList();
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
