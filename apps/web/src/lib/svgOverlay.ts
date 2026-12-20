export type ParsedTrajectory = {
  attemptId: string;
  points: Array<{ t: number; x: number }>;
  maxT: number;
  maxAbsX: number;
  unitX: string;
  unitT: string;
};

export type OverlaySvgModel =
  | {
      compatible: true;
      sharedMaxT: number;
      sharedMaxAbsX: number;
      unitX: string;
      unitT: string;
      leftPolyline: string;
      rightPolyline: string;
      leftEndX: number;
      leftEndY: number;
      rightEndX: number;
      rightEndY: number;
      leftMaxT: number;
      rightMaxT: number;
      xTicks: Array<{ px: number; label: string }>;
      yTicks: Array<{ py: number; label: string }>;
    }
  | {
      compatible: false;
      reason: string;
    };

/**
 * Parses compatible 1D oscillator SVG polylines produced by science_worker.py.
 * Note: SVG coordinates are rounded to 2 decimals for visual rendering;
 * quantitative metrics & deltas MUST come from raw manifest/input numbers.
 */
export function parseOscillatorSvg(
  attemptId: string,
  svg: string | undefined | null,
  fallbackPeriod?: number,
): ParsedTrajectory | null {
  if (!svg || typeof svg !== "string") return null;
  const polyMatch = svg.match(/<polyline[^>]*\bpoints="([^"]+)"/i);
  if (!polyMatch) return null;

  // Parse physical range from caption: "x [m], range ±1 · t = 0…6.283 s"
  const rangeMatch = svg.match(
    /x\s*\[([^\]]+)\],\s*range\s*±([0-9eE.+-]+)\s*·\s*t\s*=\s*0[…\.]+([0-9eE.+-]+)\s*([a-zA-Z]+)/,
  );
  const unitX = rangeMatch?.[1]?.trim() || "m";
  const maxAbsX = rangeMatch ? Number(rangeMatch[2]) : 1;
  const maxT = rangeMatch
    ? Number(rangeMatch[3])
    : fallbackPeriod && Number.isFinite(fallbackPeriod)
      ? 2 * fallbackPeriod
      : NaN;
  const unitT = rangeMatch?.[4]?.trim() || "s";

  if (!Number.isFinite(maxT) || maxT <= 0 || !Number.isFinite(maxAbsX) || maxAbsX <= 0) {
    return null;
  }

  const rawPairs = polyMatch[1].trim().split(/\s+/);
  const points: Array<{ t: number; x: number }> = [];
  for (const pair of rawPairs) {
    const [sx, sy] = pair.split(",").map(Number);
    if (!Number.isFinite(sx) || !Number.isFinite(sy)) continue;
    // Invert science_worker.py projection: sx = 10 + 480 * t / maxT, sy = 100 - 85 * x / maxAbsX
    const t = Math.max(0, ((sx - 10) / 480) * maxT);
    const x = ((100 - sy) / 85) * maxAbsX;
    points.push({ t, x });
  }
  if (points.length < 2) return null;
  return { attemptId, points, maxT, maxAbsX, unitX, unitT };
}

/**
 * Projects two compatible trajectories onto a shared physical time axis [0, max(T_A, T_B)]
 * and shared displacement axis [-maxAbsX, +maxAbsX].
 * The shorter trajectory terminates strictly at its actual maxT without stretching or extrapolation.
 */
export function buildOverlaySvgModel(left: ParsedTrajectory | null, right: ParsedTrajectory | null): OverlaySvgModel {
  if (!left || !right) {
    return {
      compatible: false,
      reason: "One or both artifacts do not contain a compatible 1D vector polyline for visual overlay.",
    };
  }
  if (left.unitX !== right.unitX || left.unitT !== right.unitT) {
    return {
      compatible: false,
      reason: `Incompatible axis units (${left.unitX}/${left.unitT} vs ${right.unitX}/${right.unitT}).`,
    };
  }
  const sharedMaxT = Math.max(left.maxT, right.maxT);
  const sharedMaxAbsX = Math.max(left.maxAbsX, right.maxAbsX, 1e-12);

  const projectPoint = (p: { t: number; x: number }) => ({
    px: 44 + (440 * p.t) / sharedMaxT,
    py: 105 - (82 * p.x) / sharedMaxAbsX,
  });

  const project = (pts: Array<{ t: number; x: number }>) =>
    pts
      .map(p => {
        const { px, py } = projectPoint(p);
        return `${px.toFixed(2)},${py.toFixed(2)}`;
      })
      .join(" ");

  const leftLast = projectPoint(left.points[left.points.length - 1]);
  const rightLast = projectPoint(right.points[right.points.length - 1]);

  const xTicks = [0, 0.25, 0.5, 0.75, 1].map(frac => {
    const tVal = sharedMaxT * frac;
    return {
      px: Number((44 + 440 * frac).toFixed(2)),
      label: frac === 0 ? "0" : Number(tVal.toPrecision(3)).toString(),
    };
  });
  const yTicks = [
    { py: 23, label: `+${Number(sharedMaxAbsX.toPrecision(3))}` },
    { py: 105, label: "0" },
    { py: 187, label: `-${Number(sharedMaxAbsX.toPrecision(3))}` },
  ];

  return {
    compatible: true,
    sharedMaxT,
    sharedMaxAbsX,
    unitX: left.unitX,
    unitT: left.unitT,
    leftPolyline: project(left.points),
    rightPolyline: project(right.points),
    leftEndX: Number(leftLast.px.toFixed(2)),
    leftEndY: Number(leftLast.py.toFixed(2)),
    rightEndX: Number(rightLast.px.toFixed(2)),
    rightEndY: Number(rightLast.py.toFixed(2)),
    leftMaxT: left.maxT,
    rightMaxT: right.maxT,
    xTicks,
    yTicks,
  };
}
