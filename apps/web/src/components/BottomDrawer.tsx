import React from "react";
import { ChevronDown, ChevronUp, Radio, ScrollText, Terminal } from "lucide-react";
import { translate, type Locale } from "../i18n/index.ts";

export type DrawerTab = "terminal" | "wire" | "logs";

type Props = {
  locale: Locale;
  open: boolean;
  tab: DrawerTab;
  onToggleOpen: () => void;
  onSelectTab: (tab: DrawerTab) => void;
  terminalId: string | null;
  terminalOutput: string;
  onOpenTerminal: () => void;
  onCloseTerminal: () => void;
  onSendTerminal: (cmd: string) => void;
  wireRecords: any[];
  logState: { count: number; tail: string[]; job: any };
  showBenchControls?: boolean;
  onRunLoad: () => void;
  onCancelLoad: () => void;
};

export function BottomDrawer(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);
  const [cmd, setCmd] = React.useState("");

  return (
    <section className={`drawer ${props.open ? "" : "collapsed"}`} data-testid="bottom-drawer">
      <div className="drawer-header">
        <div className="row">
          <button className="ghost" onClick={props.onToggleOpen} data-testid="drawer-toggle">
            {props.open ? <ChevronDown size={13} /> : <ChevronUp size={13} />}
            {t("drawer.toggle")}
          </button>
          <button
            className="ghost"
            aria-current={props.tab === "terminal"}
            onClick={() => {
              props.onSelectTab("terminal");
              if (!props.open) props.onToggleOpen();
            }}
            data-testid="drawer-tab-terminal"
          >
            <Terminal size={12} />
            {t("drawer.terminal")}
          </button>
          <button
            className="ghost"
            aria-current={props.tab === "wire"}
            onClick={() => {
              props.onSelectTab("wire");
              if (!props.open) props.onToggleOpen();
            }}
            data-testid="drawer-tab-wire"
          >
            <Radio size={12} />
            {t("drawer.wire")} ({props.wireRecords.length})
          </button>
          <button
            className="ghost"
            aria-current={props.tab === "logs"}
            onClick={() => {
              props.onSelectTab("logs");
              if (!props.open) props.onToggleOpen();
            }}
            data-testid="drawer-tab-logs"
          >
            <ScrollText size={12} />
            {t("drawer.logs")}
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
                  <button className="primary" onClick={props.onOpenTerminal} data-testid="terminal-open-btn">
                    {t("drawer.openTerminal")}
                  </button>
                ) : (
                  <>
                    <button className="danger" onClick={props.onCloseTerminal} data-testid="terminal-close-btn">
                      {t("drawer.closeTerminal")}
                    </button>
                    <input
                      value={cmd}
                      onChange={e => setCmd(e.target.value)}
                      placeholder={t("drawer.terminalPlaceholder")}
                      style={{ flex: 1 }}
                      data-testid="terminal-input"
                      onKeyDown={e => {
                        if (e.key === "Enter" && cmd.trim()) {
                          props.onSendTerminal(cmd + "\n");
                          setCmd("");
                        }
                      }}
                    />
                  </>
                )}
              </div>
              <pre className="terminal-output" data-testid="terminal-output">
                {props.terminalOutput || ""}
              </pre>
            </>
          )}

          {props.tab === "wire" && (
            <pre className="terminal-output" data-testid="wire-output">
              {props.wireRecords.length === 0
                ? t("drawer.wireEmpty")
                : props.wireRecords
                    .slice(-80)
                    .map(r => `[#${r.seq} ${r.direction}] ${JSON.stringify(r.payload)}`)
                    .join("\n")}
            </pre>
          )}

          {props.tab === "logs" && (
            <>
              {props.showBenchControls && (
                <div className="row">
                  <button disabled={props.logState.job?.state === "running"} onClick={props.onRunLoad}>
                    {t("drawer.runLoad")}
                  </button>
                  <button
                    className="danger"
                    disabled={props.logState.job?.state !== "running"}
                    onClick={props.onCancelLoad}
                  >
                    {t("drawer.cancelTree")}
                  </button>
                  <span className="muted mono">
                    {t("drawer.linesStatus", {
                      count: props.logState.count.toLocaleString(),
                      state: props.logState.job?.state ?? "idle",
                    })}
                  </span>
                </div>
              )}
              <pre className="terminal-output">
                {props.logState.tail.length > 0 ? props.logState.tail.join("\n") : t("drawer.logsEmpty")}
              </pre>
            </>
          )}
        </div>
      )}
    </section>
  );
}
