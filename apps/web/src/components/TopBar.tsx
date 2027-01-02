import React from "react";
import { Atom, Command, PanelLeft, PanelRight, ShieldAlert, Wifi, WifiOff } from "lucide-react";
import type { ConnectionState } from "../transport/client.ts";
import { translate, type Locale } from "../i18n/index.ts";

type Props = {
  locale: Locale;
  connection: ConnectionState;
  projectName: string;
  threadTitle: string;
  sequence: number | null;
  leftRailOpen: boolean;
  rightRailOpen: boolean;
  compactMode: boolean;
  /** Pending harness approvals in all projects; badged on the sidebar toggle while the sidebar is closed. */
  pendingApprovalCount: number;
  projectTrusted?: boolean;
  projectReadOnly?: boolean;
  onInspectTrust?: () => void;
  onToggleLeftRail: () => void;
  onToggleRightRail: () => void;
  onOpenPalette: () => void;
};

export function TopBar(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);

  const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
  const mod = isMac ? "⌘" : "Ctrl+";

  const reconnecting = props.connection === "reconnecting" || props.connection === "hostStarting";
  const statusPillClass = props.connection === "connected" ? "ok" : reconnecting ? "warn" : "danger";
  const statusLabel =
    props.connection === "connected"
      ? t("status.connected")
      : reconnecting
        ? t("status.reconnecting")
        : props.connection === "connecting"
          ? t("status.connecting")
          : t("status.disconnected");

  const approvalBadge = !props.leftRailOpen && props.pendingApprovalCount > 0;
  const leftRailLabel = approvalBadge
    ? `${t("topbar.toggleLeftRail")}. ${t("topbar.pendingApprovals", { count: props.pendingApprovalCount })}`
    : t("topbar.toggleLeftRail");

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className={`ghost icon-only rail-toggle ${props.leftRailOpen ? "active-toggle" : ""}`}
          onClick={props.onToggleLeftRail}
          title={leftRailLabel}
          aria-label={leftRailLabel}
          data-testid="toggle-left-rail"
        >
          <PanelLeft size={15} />
          {approvalBadge && (
            <span className="rail-toggle-badge" aria-hidden="true" data-testid="left-rail-approval-badge">
              {props.pendingApprovalCount > 9 ? "9+" : props.pendingApprovalCount}
            </span>
          )}
        </button>

        <span className="brand">
          <Atom size={15} className="accent-icon" />
          <span>{t("app.title")}</span>
        </span>

        <span className="breadcrumb-sep">/</span>
        <span className="breadcrumb-item" data-testid="active-project-name" title={props.projectName}>
          {props.projectName || t("app.subtitle")}
        </span>

        {!props.compactMode && props.threadTitle && (
          <>
            <span className="breadcrumb-sep">/</span>
            <span className="breadcrumb-item active" title={props.threadTitle}>
              {props.threadTitle}
            </span>
          </>
        )}

        {props.projectTrusted === false && (
          <button
            type="button"
            className="pill warn"
            style={{ cursor: "pointer" }}
            onClick={props.onInspectTrust}
            title={t("trust.untrustedTopbarTitle")}
            aria-label={t("trust.untrustedTopbarTitle")}
            data-testid="topbar-untrusted-badge"
          >
            <ShieldAlert size={11} />
            <span>{t("trust.untrustedBadge")}</span>
          </button>
        )}

        {props.projectReadOnly === true && (
          <span className="pill warn" title={t("transfer.readOnlyBannerTitle")} data-testid="topbar-readonly-badge">
            <ShieldAlert size={11} />
            <span>{t("transfer.readOnlyBadge")}</span>
          </span>
        )}

        <span className={`pill ${statusPillClass}`} data-testid="connection-status">
          {props.connection === "connected" ? <Wifi size={11} /> : <WifiOff size={11} />}
          <span>{statusLabel}</span>
        </span>

        <span className="pill mono" data-testid="event-counter">
          {props.sequence !== null ? t("topbar.eventCount", { seq: props.sequence }) : t("status.connecting")}
        </span>
      </div>

      <div className="topbar-right">
        <button
          type="button"
          className="topbar-cmd-btn"
          onClick={props.onOpenPalette}
          aria-label={t("topbar.commandPalette")}
          data-testid="cmd-palette-open"
          title={`${t("topbar.commandPalette")} (${mod}K)`}
        >
          <Command size={12} />
          {!props.compactMode && <span>{t("topbar.commandPalette")}</span>}
          <span className="kbd-hint">{mod}K</span>
        </button>

        <button
          type="button"
          className={`ghost icon-only ${props.rightRailOpen ? "active-toggle" : ""}`}
          onClick={props.onToggleRightRail}
          title={t("topbar.toggleRightRail")}
          aria-label={t("topbar.toggleRightRail")}
          data-testid="toggle-right-rail"
        >
          <PanelRight size={15} />
        </button>
      </div>
    </header>
  );
}
