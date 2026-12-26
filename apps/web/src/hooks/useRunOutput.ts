import React from "react";
import type { ProjectSummary } from "../../../../packages/contracts/src/index.ts";
import { RunOutputReader, scriptRuns, type RunOutput } from "../lib/runOutput.ts";
import type { WsTransportClient } from "../transport/client.ts";

const NO_OUTPUT: RunOutput[] = [];

/** The output of the script runs of the open project. It is read only while it is `visible`. */
export function useRunOutput(
  clientRef: React.RefObject<WsTransportClient | null>,
  projectId: string | null,
  summary: ProjectSummary | null,
  visible: boolean,
): RunOutput[] {
  const [shown, setShown] = React.useState<{ projectId: string; outputs: RunOutput[] } | null>(null);
  const readerRef = React.useRef<RunOutputReader | null>(null);

  React.useEffect(() => {
    if (!projectId || !clientRef.current) return;
    const reader = new RunOutputReader(clientRef.current, projectId, outputs => setShown({ projectId, outputs }));
    readerRef.current = reader;
    return () => {
      reader.stop();
      readerRef.current = null;
    };
  }, [clientRef, projectId]);

  // After the effect above, which makes the reader. The window asks for a new summary after each event of the project and
  // when the connection is back. After a switch the old one stays until the new one comes.
  React.useEffect(() => {
    if (visible && summary?.projectId === projectId) readerRef.current?.follow(scriptRuns(summary));
    else readerRef.current?.pause();
  }, [projectId, summary, visible]);

  return shown?.projectId === projectId ? shown.outputs : NO_OUTPUT;
}
