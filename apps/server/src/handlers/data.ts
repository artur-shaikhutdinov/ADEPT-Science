// The tables of a project, their plots and the calibration that is fitted to one: `dataset.*`, `table.*`, `plot.*`,
// `data.*`, `science.calibration.run` and `calibration.preview`. All but `plot.convertAxes` are in ../data.ts, which reads
// the name of the method itself. The comparison of two tables is in comparison.ts.
import type { ScienceWorkerClient } from "../../../../packages/science/src/index.ts";
import { dataRpc } from "../data.ts";
import type { ProjectHost, RpcCall, RpcHandlers } from "./shared.ts";

/** The science worker converts the units of two axes. */
export type DataHost = ProjectHost<"project"> & { science: Pick<ScienceWorkerClient, "call"> };

export function dataHandlers(host: DataHost) {
  type Params = { projectId: string; requestId?: string | null | undefined; operationKey?: string | null | undefined };
  /**
   * Without a request ID, or with an empty one, the method makes its own. The name of the operation is not a part of the
   * query: the inputs of a calibration and the provenance of an export stay without it.
   */
  const data =
    (method: string) =>
    ({ projectId, requestId, operationKey, ...query }: Params, { conn }: RpcCall) => {
      const { project } = host.requireProject(projectId);
      // Only the local client may name a path of this computer.
      const local = conn.transport === "ipc";
      return dataRpc(project, method, query, requestId || undefined, local, operationKey || undefined);
    };

  return {
    mapped: {
      "dataset.list": data("dataset.list"),
      "dataset.history": data("dataset.history"),
      "dataset.get": data("dataset.get"),
      "table.describe": data("table.describe"),
      "dataset.verify": data("dataset.verify"),
      "dataset.relink": data("dataset.relink"),
      "dataset.import.begin": data("dataset.import.begin"),
      "dataset.import.append": data("dataset.import.append"),
      "dataset.import.preview": data("dataset.import.preview"),
      "dataset.import.commit": data("dataset.import.commit"),
      "dataset.import.cancel": data("dataset.import.cancel"),
      "table.query": data("table.query"),
      "table.statistics": data("table.statistics"),
      "plot.query": data("plot.query"),
      "plot.nearest": data("plot.nearest"),
      "plot.convertAxes": async ({ left, right }) => {
        const pairs = (["xAxis", "yAxis"] as const).flatMap(k =>
          [0, 1].map(value => [
            { unit: left[k].unit, value: 0 },
            { unit: right[k].unit, value },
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
      "calibration.preview": data("calibration.preview"),
      "science.calibration.run": data("science.calibration.run"),
      "data.export": data("data.export"),
      "data.operation.get": data("data.operation.get"),
      "data.operation.cancel": data("data.operation.cancel"),
    } satisfies Partial<RpcHandlers>,
  };
}
