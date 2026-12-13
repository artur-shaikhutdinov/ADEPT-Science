import React from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";

export type TerminalChunk = {
  seq: number;
  data: string;
  ptyGeneration: number;
  isReplay?: boolean;
};

type Props = {
  terminalId: string | null;
  theme: "dark" | "light";
  chunks: TerminalChunk[];
  plainTextMirror: string;
  onSendData: (data: string) => void;
  onResize: (cols: number, rows: number) => void;
};

const DARK_THEME = {
  background: "#090b0f",
  foreground: "#d8e1f0",
  cursor: "#6ea8fe",
  selectionBackground: "rgba(96, 165, 250, 0.32)",
  black: "#111621",
  red: "#f87171",
  green: "#4ade80",
  yellow: "#facc15",
  blue: "#60a5fa",
  magenta: "#c084fc",
  cyan: "#22d3ee",
  white: "#e2e8f0",
};

const LIGHT_THEME = {
  background: "#f8fafc",
  foreground: "#0f172a",
  cursor: "#2563eb",
  selectionBackground: "rgba(37, 99, 235, 0.22)",
  black: "#0f172a",
  red: "#dc2626",
  green: "#16a34a",
  yellow: "#ca8a04",
  blue: "#2563eb",
  magenta: "#9333ea",
  cyan: "#0891b2",
  white: "#f8fafc",
};

// Orca replay-guard: ignore terminal auto-responses to DA/DSR/OSC queries during scrollback replay.
const AUTO_REPLY_RE = /^\x1b(?:\[\??[\d;]*[cRn]|\]\d+;[^\x07\x1b]*(?:\x07|\x1b\\))/;

export function stripAnsi(input: string): string {
  return input
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "")
    .replace(/\r/g, "");
}

export function TerminalPane(props: Props) {
  const hostRef = React.useRef<HTMLDivElement | null>(null);
  const termRef = React.useRef<Terminal | null>(null);
  const fitRef = React.useRef<FitAddon | null>(null);
  const lastWrittenIdxRef = React.useRef(0);
  const lastGenRef = React.useRef(0);
  const lastSeqRef = React.useRef(0);
  const replayingRef = React.useRef(false);
  const onSendRef = React.useRef(props.onSendData);
  const onResizeRef = React.useRef(props.onResize);

  onSendRef.current = props.onSendData;
  onResizeRef.current = props.onResize;

  React.useEffect(() => {
    const el = hostRef.current;
    if (!el || !props.terminalId) return;

    const term = new Terminal({
      cursorBlink: true,
      scrollback: 5000,
      fontFamily: "var(--font-mono), ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
      fontSize: 12,
      lineHeight: 1.25,
      convertEol: false,
      theme: props.theme === "light" ? LIGHT_THEME : DARK_THEME,
    });
    const fitAddon = new FitAddon();
    const webLinksAddon = new WebLinksAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(webLinksAddon);
    term.open(el);
    term.focus();
    termRef.current = term;
    fitRef.current = fitAddon;
    lastWrittenIdxRef.current = 0;
    lastGenRef.current = 0;
    lastSeqRef.current = 0;

    const doFit = () => {
      try {
        fitAddon.fit();
        if (term.cols > 0 && term.rows > 0) {
          onResizeRef.current(term.cols, term.rows);
        }
      } catch {}
    };

    const raf = requestAnimationFrame(doFit);
    const dataDisp = term.onData(data => {
      if (replayingRef.current && AUTO_REPLY_RE.test(data)) {
        return;
      }
      onSendRef.current(data);
    });

    let resizeTimer: number | null = null;
    const ro = new ResizeObserver(() => {
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      resizeTimer = window.setTimeout(doFit, 60);
    });
    ro.observe(el);

    return () => {
      cancelAnimationFrame(raf);
      if (resizeTimer !== null) window.clearTimeout(resizeTimer);
      ro.disconnect();
      dataDisp.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      lastWrittenIdxRef.current = 0;
    };
  }, [props.terminalId]);

  React.useEffect(() => {
    if (termRef.current) {
      termRef.current.options.theme = props.theme === "light" ? LIGHT_THEME : DARK_THEME;
    }
  }, [props.theme]);

  React.useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (props.chunks.length < lastWrittenIdxRef.current) {
      term.reset();
      lastWrittenIdxRef.current = 0;
    }
    for (let i = lastWrittenIdxRef.current; i < props.chunks.length; i++) {
      const chunk = props.chunks[i];
      if (!chunk) continue;
      if (lastGenRef.current > 0 && chunk.ptyGeneration !== lastGenRef.current) {
        term.reset();
        lastSeqRef.current = 0;
      }
      if (chunk.seq > 0 && chunk.ptyGeneration === lastGenRef.current && chunk.seq <= lastSeqRef.current) {
        continue;
      }
      lastGenRef.current = chunk.ptyGeneration;
      if (chunk.seq > 0) lastSeqRef.current = chunk.seq;
      if (chunk.isReplay) {
        replayingRef.current = true;
        term.write(chunk.data, () => {
          replayingRef.current = false;
        });
      } else {
        term.write(chunk.data);
      }
    }
    lastWrittenIdxRef.current = props.chunks.length;
  }, [props.chunks]);

  return (
    <div className="xterm-shell" onClick={() => termRef.current?.focus()}>
      <div ref={hostRef} className="xterm-host" data-testid="xterm-canvas-host" />
      <pre className="sr-only-terminal-mirror" data-testid="terminal-output" aria-live="off">
        {props.plainTextMirror}
      </pre>
    </div>
  );
}
