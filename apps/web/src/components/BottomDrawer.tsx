import React from "react";
import { ChevronDown, ChevronUp, Radio, ScrollText, Terminal } from "lucide-react";
import type { WireRecord } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";
import type { LogState } from "../lib/logJob.ts";
import type { RunOutput } from "../lib/runOutput.ts";
import { ProcessOutput } from "./ProcessOutput.tsx";
import { TerminalPane, type TerminalChunk } from "./TerminalPane.tsx";

export type DrawerTab = "terminal" | "wire" | "logs";

type Props = {
  locale: Locale;
  theme: "dark" | "light";
  open: boolean;
  height: number;
  isOverlay: boolean;
  resizing: boolean;
  tab: DrawerTab;
  onToggleOpen: () => void;
  onSelectTab: (tab: DrawerTab) => void;
  onStartResize: (e: React.MouseEvent) => void;
  onNudgeHeight: (delta: number) => void;
  onResetHeight: () => void;
  terminalId: string | null;
  terminalChunks: TerminalChunk[];
  terminalOutput: string;
  onOpenTerminal: () => void;
  onCloseTerminal: () => void;
  onSendTerminal: (cmd: string) => void;
  onResizeTerminal: (cols: number, rows: number) => void;
  wireRecords: WireRecord[];
  runOutputs: RunOutput[];
  logState: LogState;
  showBenchControls?: boolean;
  onRunLoad: () => void;
  onCancelLoad: () => void;
};

export function BottomDrawer(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);

  useLayer({
    id: "bottom-drawer",
    active: props.open,
    priority: props.isOverlay ? LAYER_PRIORITY.OVERLAY_DRAWER : LAYER_PRIORITY.DRAWER,
    onEscape: () => {
      if (props.open) props.onToggleOpen();
    },
    restoreFocus: false,
  });

  return (
    <section
      className={`drawer ${props.open ? "" : "collapsed"} ${props.open && props.isOverlay ? "drawer-overlay" : ""}`}
      style={props.open ? { height: props.height } : undefined}
      data-testid="bottom-drawer"
    >
      {props.open && (
        <div
          className={`resize-handle-h ${props.resizing ? "active" : ""}`}
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("resize.bottomDrawer")}
          aria-valuenow={props.height}
          tabIndex={0}
          title={t("resize.bottomDrawer")}
          data-testid="resize-bottom-drawer"
          onMouseDown={props.onStartResize}
          onDoubleClick={props.onResetHeight}
          onKeyDown={e => {
            if (e.key === "ArrowUp") {
              e.preventDefault();
              props.onNudgeHeight(24);
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              props.onNudgeHeight(-24);
            }
          }}
        />
      )}

      <div className="drawer-header">
        <div className="row">
          <button type="button" className="ghost" onClick={props.onToggleOpen} data-testid="drawer-toggle">
            {props.open ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            <span>{t("drawer.toggle")}</span>
          </button>
          <button
            type="button"
            className="ghost"
            aria-current={props.tab === "terminal"}
            onClick={() => {
              props.onSelectTab("terminal");
              if (!props.open) props.onToggleOpen();
            }}
            data-testid="drawer-tab-terminal"
          >
            <Terminal size={12} />
            <span>{t("drawer.terminal")}</span>
          </button>
          <button
            type="button"
            className="ghost"
            aria-current={props.tab === "wire"}
            onClick={() => {
              props.onSelectTab("wire");
              if (!props.open) props.onToggleOpen();
            }}
            data-testid="drawer-tab-wire"
          >
            <Radio size={12} />
            <span>
              {t("drawer.wire")} ({props.wireRecords.length})
            </span>
          </button>
          <button
            type="button"
            className="ghost"
            aria-current={props.tab === "logs"}
            onClick={() => {
              props.onSelectTab("logs");
              if (!props.open) props.onToggleOpen();
            }}
            data-testid="drawer-tab-logs"
          >
            <ScrollText size={12} />
            <span>{t("drawer.logs")}</span>
          </button>
        </div>
        <span id="cursor" hidden data-count={props.logState.count} />
      </div>

      {props.open && (
        <div className="drawer-body">
          {props.tab === "terminal" && (
            <>
              <div className="row">
                {!props.terminalId ? (
                  <button
                    type="button"
                    className="primary"
                    onClick={props.onOpenTerminal}
                    data-testid="terminal-open-btn"
                  >
                    <span>{t("drawer.openTerminal")}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="danger"
                    onClick={props.onCloseTerminal}
                    data-testid="terminal-close-btn"
                  >
                    <span>{t("drawer.closeTerminal")}</span>
                  </button>
                )}
              </div>
              {props.terminalId ? (
                <TerminalPane
                  terminalId={props.terminalId}
                  theme={props.theme}
                  chunks={props.terminalChunks}
                  plainTextMirror={props.terminalOutput}
                  onSendData={props.onSendTerminal}
                  onResize={props.onResizeTerminal}
                />
              ) : (
                <pre className="terminal-output" data-testid="terminal-output">
                  {props.terminalOutput || ""}
                </pre>
              )}
            </>
          )}

          {props.tab === "wire" && (
            <pre className="terminal-output" data-testid="wire-output">
              {props.wireRecords.length === 0
                ? t("drawer.wireEmpty")
                : props.wireRecords
                    .slice(-80)
                    .map(r => `[#${r.seq} ${r.direction}] ${JSON.stringify(r.packet ?? r)}`)
                    .join("\n")}
            </pre>
          )}

          {props.tab === "logs" && (
            <>
              {props.showBenchControls && (
                <div className="row">
                  <button type="button" disabled={props.logState.job?.state === "running"} onClick={props.onRunLoad}>
                    <span>{t("drawer.runLoad")}</span>
                  </button>
                  <button
                    type="button"
                    className="danger"
                    disabled={props.logState.job?.state !== "running"}
                    onClick={props.onCancelLoad}
                  >
                    <span>{t("drawer.cancelTree")}</span>
                  </button>
                  <span className="muted mono">
                    {t("drawer.linesStatus", {
                      count: props.logState.count.toLocaleString(),
                      state: props.logState.job?.state ?? "idle",
                    })}
                  </span>
                </div>
              )}
              <ProcessOutput locale={props.locale} outputs={props.runOutputs} logTail={props.logState.tail} />
            </>
          )}
        </div>
      )}
    </section>
  );
}
