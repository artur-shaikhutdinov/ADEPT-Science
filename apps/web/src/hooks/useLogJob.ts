import React from "react";
import { LogJobReader, NO_LOG, type LogState } from "../lib/logJob.ts";
import type { WsTransportClient } from "../transport/client.ts";

/** The log benchmark of the open project. Unless it is `enabled`, nothing is asked. */
export function useLogJob(
  clientRef: React.RefObject<WsTransportClient | null>,
  projectId: string | null,
  connected: boolean,
  enabled: boolean,
) {
  const [shown, setShown] = React.useState<{ projectId: string; state: LogState } | null>(null);
  const readerRef = React.useRef<LogJobReader | null>(null);

  React.useEffect(() => {
    if (!enabled || !projectId || !clientRef.current) return;
    const reader = new LogJobReader(clientRef.current, projectId, state => setShown({ projectId, state }));
    readerRef.current = reader;
    return () => {
      reader.stop();
      readerRef.current = null;
    };
  }, [clientRef, enabled, projectId]);

  // After the effect above, which makes the reader. Also when the connection is back.
  React.useEffect(() => {
    if (connected) void readerRef.current?.follow();
  }, [connected, enabled, projectId]);

  return {
    // Not the job of the project that was open before.
    logState: shown?.projectId === projectId ? shown.state : NO_LOG,
    startLogJob: async () => readerRef.current?.start(),
    cancelLogJob: async () => readerRef.current?.cancel(),
  };
}
