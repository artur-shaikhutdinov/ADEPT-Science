import React from "react";
import type { RpcParamsOf, ScientificPlotPayload } from "../../../../packages/contracts/src/index.ts";
import { artifact } from "../components/DataTableViewer/Workbench.tsx";
import type { WindowCommands } from "../lib/windowCommands.ts";
import { openData, useProjectData } from "../store/projectData.ts";
import { readComparison } from "../store/projectQueries.ts";
import type { WsTransportClient } from "../transport/client.ts";

/** Reads the evidence of the two attempts that the user compares. */
export function useComparison(clientRef: React.RefObject<WsTransportClient | null>, t: WindowCommands["t"]) {
  const activeProjectId = useProjectData(s => s.activeProjectId);
  const leftId = useProjectData(s => openData(s).compared.leftId);
  const rightId = useProjectData(s => openData(s).compared.rightId);

  React.useEffect(() => {
    const pid = activeProjectId;
    const client = clientRef.current;
    if (!pid || !client) return;
    const readPlot = (figure: object) =>
      artifact(
        (method: "graph.artifact.get", params: RpcParamsOf<"graph.artifact.get">) =>
          client.request(method, params, { projectId: pid }),
        figure,
        t,
      ) as Promise<ScientificPlotPayload>;
    void readComparison(client, pid, readPlot);
  }, [activeProjectId, leftId, rightId]);
}
