import React from "react";
import { translate, type Locale } from "../i18n/index.ts";
import type { RunOutput } from "../lib/runOutput.ts";
import { stripAnsi } from "../lib/terminalText.ts";

type Props = {
  locale: Locale;
  outputs: RunOutput[];
  /** The last lines of the log benchmark. */
  logTail: string[];
};

/** The output of the script runs, and of the log benchmark if there is one. It stays at its end while more comes. */
export function ProcessOutput({ locale, outputs, logTail }: Props) {
  const ref = React.useRef<HTMLPreElement>(null);
  const atEnd = React.useRef(true);
  const text = React.useMemo(() => {
    const parts = outputs.map(({ attemptId, stream, text, cut }) => {
      const note = cut ? ` ${translate(locale, "drawer.outputCut")}` : "";
      return `[${attemptId} ${stream}]${note}\n${stripAnsi(text).replace(/\n$/, "")}`;
    });
    if (logTail.length > 0) parts.push(logTail.join("\n"));
    return parts.join("\n\n");
  }, [locale, outputs, logTail]);

  React.useLayoutEffect(() => {
    if (ref.current && atEnd.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [text]);

  return (
    <pre
      ref={ref}
      className="terminal-output"
      data-testid="process-output"
      onScroll={({ currentTarget: el }) => {
        atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
      }}
    >
      {text || translate(locale, "drawer.logsEmpty")}
    </pre>
  );
}
