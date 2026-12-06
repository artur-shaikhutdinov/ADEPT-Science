import React from "react";
import { Atom, CheckCircle2, Command, Moon, Play, ShieldCheck, Sun, Wifi, WifiOff } from "lucide-react";
import type { ConnectionState } from "../transport/client.ts";
import { translate, type Locale } from "../i18n/index.ts";

type Props = {
  locale: Locale;
  theme: "dark" | "light";
  connection: ConnectionState;
  projectName: string;
  sequence: number | null;
  busy: boolean;
  onSetLocale: (loc: Locale) => void;
  onToggleTheme: () => void;
  onOpenPalette: () => void;
  onRunOscillator: () => void;
  onVerifyStore: () => void;
};

export function TopBar(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);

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
        <span className="brand">
          <Atom size={16} />
          <span>{t("app.title")}</span>
        </span>
        <span className="muted">·</span>
        <span className="mono" data-testid="active-project-name">
          {props.projectName || t("app.subtitle")}
        </span>
        <span className={`pill ${statusPillClass}`} data-testid="connection-status">
          {props.connection === "connected" ? <Wifi size={12} /> : <WifiOff size={12} />}
          {statusLabel}
        </span>
        <span className="pill mono" data-testid="event-counter">
          {props.sequence !== null ? t("topbar.eventCount", { seq: props.sequence }) : t("status.connecting")}
        </span>
      </div>

      <div className="topbar-right">
        <button
          className="primary"
          disabled={props.busy || props.connection !== "connected"}
          onClick={props.onRunOscillator}
          data-testid="topbar-run-oscillator"
        >
          <Play size={13} />
          {props.busy ? t("topbar.working") : t("topbar.runOscillator")}
        </button>

        <button
          disabled={props.busy || props.connection !== "connected"}
          onClick={props.onVerifyStore}
          data-testid="topbar-verify"
        >
          <ShieldCheck size={13} />
          {t("topbar.verify")}
        </button>

        <button onClick={props.onOpenPalette} data-testid="cmd-palette-open" title="Ctrl+K">
          <Command size={13} />
          {t("topbar.commandPalette")}
          <span className="muted mono">Ctrl+K</span>
        </button>

        <div className="lang-group" data-testid="lang-toggle">
          <button
            className={props.locale === "en" ? "active" : ""}
            onClick={() => props.onSetLocale("en")}
            data-testid="lang-en"
          >
            EN
          </button>
          <button
            className={props.locale === "ru" ? "active" : ""}
            onClick={() => props.onSetLocale("ru")}
            data-testid="lang-ru"
          >
            RU
          </button>
        </div>

        <button onClick={props.onToggleTheme} data-testid="theme-toggle" title="Theme">
          {props.theme === "dark" ? <Sun size={13} /> : <Moon size={13} />}
        </button>
      </div>
    </header>
  );
}
