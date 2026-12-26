// The tables of a project, their plots and the calibration that is fitted to one: `dataset.*`, `table.*`, `plot.*`,
// `data.*`, `science.calibration.run` and `calibration.preview`. All but `plot.convertAxes` are in ../data.ts, which reads
// the name of the method itself. The comparison of two tables is in comparison.ts.
import type { ScienceWorkerClient } from "../../../../packages/science/src/index.ts";
import { dataRpc } from "../data.ts";
import type { ProjectHost, UnmappedHandlers, UnmappedRule } from "./shared.ts";

/** The science worker converts the units of two axes. */
export type DataHost = ProjectHost<"project"> & { science: Pick<ScienceWorkerClient, "call"> };

const DATA_METHOD = /^(dataset\.|table\.|plot\.|data\.|science\.calibration\.run$|calibration\.preview$)/;

export function dataHandlers(host: DataHost) {
  return {
    unmapped: {
      "plot.convertAxes": async ({ p }) => {
        const pairs = ["xAxis", "yAxis"].flatMap(k =>
          [0, 1].map(value => [
            { unit: String(p.left[k].unit), value: 0 },
            { unit: String(p.right[k].unit), value },
          ]),
        );
        const { items } = await host.science.call<{ items: { unitsCompatible?: boolean; convertedRight: number }[] }>(
          "quantity.compare",
          { pairs },
        );
        if (items.some(a => !a.unitsCompatible)) return null;
        return [0, 2].map(i => ({
          offset: items[i].convertedRight,
          scale: items[i + 1].convertedRight - items[i].convertedRight,
        }));
      },
    } satisfies UnmappedHandlers,
    rules: [
      {
        matches: method => DATA_METHOD.test(method),
        // Only the local client may name a path of this computer.
        handler: ({ conn, method, p, projectId, requestId }) =>
          dataRpc(host.requireProject(projectId).project, method, p, requestId, conn.transport === "ipc"),
      },
    ] satisfies UnmappedRule[],
  };
}
