import type {
  ComparisonReport,
  ScientificPlotPayload as ScientificPlot,
} from "../../../../packages/contracts/src/browser.ts";
import type { ProjectSummary, RpcResultOf } from "../../../../packages/contracts/src/rpc.ts";
import type { WsTransportClient } from "../transport/client.ts";
import { logError } from "./logError.ts";
import { deriveScientificStatuses } from "./scientificStatus.ts";

type Client = Pick<WsTransportClient, "request">;

export type ComparedPair = { leftId: string; rightId: string };
/** A plot in the units of the one that it is compared with has the `conversion` for both axes. */
export type ComparedPlot = ScientificPlot & { conversion?: RpcResultOf<"plot.convertAxes"> };
export type ComparedEvidence = RpcResultOf<"graph.evidence.get"> & { plot?: ComparedPlot | null };
export type ComparedResults = {
  comparison: ComparisonReport | null;
  left: ComparedEvidence | null;
  right: ComparedEvidence | null;
};

/** What is compared now: what was chosen, as long as it can be, else the first result with R2 or the last one. */
export function comparablePair(summary: ProjectSummary, { leftId, rightId }: ComparedPair): ComparedPair | null {
  // Objections do not matter for this.
  const ids = summary.attempts
    .filter(a => deriveScientificStatuses(a, []).eligibleForQuantitativeComparison)
    .map(a => a.id);
  if (ids.length < 2) return null;
  return {
    leftId: ids.includes(leftId) ? leftId : ids[0],
    rightId: ids.includes(rightId) && rightId !== ids[0] ? rightId : ids.includes("R2") ? "R2" : ids[ids.length - 1],
  };
}

/** The comparison shows a dash for what is null. */
const unread = (what: string) => (error: unknown) => {
  logError(`${what} was not read for the comparison`, error);
  return null;
};

/** The plot in the units of `to`, or null if the two cannot be drawn on the same axes. */
async function onSameAxes(client: Client, projectId: string, to: ScientificPlot, plot: ScientificPlot) {
  const axes = ["xAxis", "yAxis"] as const;
  if (axes.some(k => to[k].semanticId !== plot[k].semanticId)) return null;
  if (axes.every(k => to[k].unit === plot[k].unit)) return plot;
  const fields = (g: ScientificPlot) => ({ xAxis: g.xAxis, yAxis: g.yAxis });
  const conversion = await client
    .request("plot.convertAxes", { left: fields(to), right: fields(plot) }, { projectId })
    .catch(unread("The conversion of the units"));
  if (!conversion) return null;
  const [x, y] = conversion;
  const value = (n: number | null) => (n == null ? null : n * y.scale + y.offset);
  return {
    ...plot,
    xAxis: to.xAxis,
    yAxis: to.yAxis,
    conversion,
    series: plot.series.map(s => ({
      ...s,
      x: s.x.map(n => n * x.scale + x.offset),
      y: s.y.map(value),
      yErr: s.yErr?.map(n => (n == null ? null : n * Math.abs(y.scale))),
      yLow: s.yLow?.map(value),
      yHigh: s.yHigh?.map(value),
    })),
  };
}

/** Reads two results to be compared. What cannot be read is null. */
export async function readCompared(
  client: Client,
  projectId: string,
  { leftId, rightId }: ComparedPair,
  readPlot: (figure: { attemptId: string; artifactId: string; digest: string }) => Promise<ScientificPlot>,
): Promise<ComparedResults> {
  const evidenceOf = async (attemptId: string): Promise<ComparedEvidence> => {
    const evidence = await client.request("graph.evidence.get", { attemptId }, { projectId });
    const figure = evidence.manifest.artifacts.find(a => a.kind === "figure" && a.origin === "numeric");
    // A figure from numbers always has them.
    const digest = figure && "seriesDigest" in figure ? figure.seriesDigest : undefined;
    if (!figure || !digest) return evidence;
    const { artifactId } = figure;
    return { ...evidence, plot: await readPlot({ attemptId, artifactId, digest }) };
  };
  const [comparison, left, right] = await Promise.all([
    client.request("graph.compare", { leftId, rightId }, { projectId }).catch(unread("The difference")),
    evidenceOf(leftId).catch(unread(leftId)),
    evidenceOf(rightId).catch(unread(rightId)),
  ]);
  if (left?.plot && right?.plot) right.plot = await onSameAxes(client, projectId, left.plot, right.plot);
  return { comparison, left, right };
}
