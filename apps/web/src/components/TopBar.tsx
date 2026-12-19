import React from "react";
import { Atom, Command, PanelLeft, PanelRight, Wifi, WifiOff } from "lucide-react";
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
  onToggleLeftRail: () => void;
  onToggleRightRail: () => void;
  onOpenPalette: () => void;
};

export function TopBar(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);

  const isMac = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
  const mod = isMac ? "⌘" : "Ctrl+";

  const statusPillClass =
    props.connection === "connected" ? "ok" : props.connection === "reconnecting" ? "warn" : "danger";
  const statusLabel =
    props.connection === "connected"
      ? t("status.connected")
      : props.connection === "reconnecting"
        ? t("status.reconnecting")
        : props.connection === "connecting"
          ? t("status.connecting")
          : t("status.disconnected");

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className={`ghost icon-only ${props.leftRailOpen ? "active-toggle" : ""}`}
          onClick={props.onToggleLeftRail}
          title={t("topbar.toggleLeftRail")}
          aria-label={t("topbar.toggleLeftRail")}
          data-testid="toggle-left-rail"
        >
          <PanelLeft size={15} />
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
