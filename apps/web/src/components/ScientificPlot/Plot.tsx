import { Context } from "../ScientificWorkspace.tsx";
import React, { useState as state, useRef, useMemo } from "react";
import { initialScienceView, registerScienceView } from "../../lib/scientificSelection.ts";
import { createPortal } from "react-dom";
import { logError } from "../../lib/logError.ts";
import { sample, extent, save, sha } from "../../lib/plot/sample.ts";
import { useLayer } from "../../hooks/useLayerStack.ts";
import type { Translate } from "../../i18n/index.ts";
import type { ScientificPlotPayload, TablePage } from "../../../../../packages/contracts/src/browser.ts";
import { errorText } from "../../lib/errorText.ts";

type Samples = (number | null)[];
export type PlotSeries = Pick<ScientificPlotPayload["series"][number], "id" | "label" | "role"> & {
  x: Samples;
  y: Samples;
  yErr?: Samples | null;
  yLow?: Samples | null;
  yHigh?: Samples | null;
};
export type PlotData = Pick<ScientificPlotPayload, "title" | "xAxis" | "yAxis"> & {
  series: PlotSeries[];
  /** How many points a series has, if these are only some of them. */
  total?: number;
};
/** Where the data come from. A saved figure has all of it beside it. */
export type PlotSource = {
  attemptId?: string;
  datasetId?: string;
  warning?: string;
  A?: object;
  [more: string]: unknown;
};
export type Range = [number, number];
export type Row = TablePage["rows"][number];
/** Finds the row of a series that is next to `at` on the x axis, for a plot that shows only some rows. */
export type Nearest = (
  at: number,
  series: string,
  location: { nearY: number; spanX: number; spanY: number },
) => Promise<Row | null>;
type Pin = { i: number; j: number; at: number; nearY: number; spanX: number; spanY: number };
type PlotView = {
  hidden: string[];
  style: string;
  bars: boolean;
  res: boolean;
  logX?: boolean;
  logY?: boolean;
  std?: boolean;
  band?: boolean;
  box?: boolean;
  axis?: string;
  /** What the axes show, in their scale. All of it if null. */
  x?: Range | null;
  y?: Range | null;
  pin?: Pin | null;
};
type Drag = { x: number; y: number; xx: Range; yy: Range; end?: [number, number] };
type ExportOptions = {
  pub: boolean;
  mm: number;
  dpi: number;
  scale: number;
  caption: string;
  legend?: string;
  clear?: boolean;
  error?: string;
};
/** In the scale of the axes, then the index in the series and its y there. */
type Point = readonly [x: number, y: number, index: number, value: number];

export function useView<T extends object>(key: string, initial: T): readonly [T, (patch: Partial<T>) => void] {
  const [v, set] = state((): T => {
    try {
      // Only this hook writes under the key.
      const saved = initialScienceView(key) ?? JSON.parse(localStorage.getItem("view:" + key) || "null");
      return (saved as T | null) ?? initial;
    } catch {
      return initial;
    }
  });
  React.useLayoutEffect(() => registerScienceView(key, () => v), [key, v]);
  return [
    v,
    patch =>
      set(prev => {
        const n = { ...prev, ...patch };
        try {
          localStorage.setItem("view:" + key, JSON.stringify(n));
        } catch {
          // The view lasts as long as the window.
        }
        return n;
      }),
  ];
}
type FrameProps = {
  t: Translate;
  name: string;
  tools?: React.ReactNode;
  /** Keeps whether it is full, for the history of the window. */
  viewKey?: string;
  children: React.ReactNode;
};
export function Frame({ children, t, name, tools, viewKey }: FrameProps) {
  const key = "full:" + viewKey;
  const [full, toggle] = state(() => !!(viewKey && initialScienceView(key)));
  React.useLayoutEffect(() => (viewKey ? registerScienceView(key, () => full) : undefined), [viewKey, full]);
  const button = useRef<HTMLButtonElement>(null);
  const prior = useRef(false);
  React.useLayoutEffect(() => {
    if (full || prior.current) button.current?.focus({ preventScroll: true });
    prior.current = full;
  }, [full]);
  useLayer({ id: React.useId(), active: full, priority: 40, onEscape: () => toggle(false) });
  const el = (
    <div className={"sci " + (full ? "sci-full" : "")} role={full ? "dialog" : "region"} aria-label={name}>
      <div className="sc-row">
        <strong>{name}</strong>
        {tools}
        <button ref={button} title={full ? t("plot.collapse") : t("plot.expand")} onClick={() => toggle(!full)}>
          {full ? "✕" : "⤢"}
        </button>
      </div>
      {children}
    </div>
  );
  return full ? createPortal(el, document.body) : el;
}
const colors = ["#3786ec", "#ed9137", "#1ca789", "#ad7cfa", "#d75480"];
const fmt = (n: number) => Number(n.toPrecision(4)).toString();
export function Plot({
  data,
  t,
  identity,
  source,
  go,
  nearest,
  onRange,
  exportRows,
}: {
  t: Translate;
  data: PlotData;
  /** Its view is kept under this key. */
  identity: string;
  source: PlotSource;
  /** Goes to the row of a point. `id` is the number of the row, if `nearest` has found it. */
  go?: (index: number, id?: Row[number]) => unknown;
  nearest?: Nearest | null;
  onRange?: (x?: Range) => unknown;
  /** Exports all rows. Without this the export as CSV has the points of the plot. */
  exportRows?: () => Promise<void>;
}) {
  const [v, set] = useView<PlotView>(identity, { hidden: [], style: "line", bars: true, res: true });
  const [tip, hover] = state<Pin | null>(null),
    [drag, start] = state<Drag | null>(null),
    [options, edit] = state<ExportOptions | null>(null);
  const ref = useRef<SVGSVGElement>(null);
  React.useEffect(() => {
    const svg = ref.current;
    const stop = (e: WheelEvent) => {
      if (document.activeElement === svg) e.preventDefault();
    };
    svg?.addEventListener("wheel", stop, { passive: false });
    return () => svg?.removeEventListener("wheel", stop);
  });
  const [width, size] = state(480);
  const box = useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    const obs = new ResizeObserver(([e]) => size(Math.max(280, e.contentRect.width)));
    if (box.current) obs.observe(box.current);
    return () => obs.disconnect();
  });
  const X = (x: number) => (v.logX ? Math.log10(x) : x),
    Y = (y: number) => (v.logY ? Math.log10(y) : y);
  const ix = (x: number) => (v.logX ? 10 ** x : x),
    iy = (y: number) => (v.logY ? 10 ** y : y);
  const items = useMemo(
    () =>
      data.series.map((s, i) => {
        const r = s.role === "residual";
        const points = s.x.map((x, j): Point | null => {
          const value = s.y[j];
          let y = value;
          const sigma = data.series[0].yErr?.[j];
          if (r && v.std && y != null && sigma && sigma > 0) y /= sigma;
          if (x == null || value == null || y == null || !Number.isFinite(X(x)) || (!r && !Number.isFinite(Y(y))))
            return null;
          return [X(x), r ? y : Y(y), j, value];
        });
        return { s, i, r, points, valid: points.filter(p => p !== null) };
      }),
    [data, v.logX, v.logY, v.std],
  );
  const visible = useMemo(
    () => items.filter(o => !v.hidden.includes(o.s.id) && (!o.r || v.res)),
    [items, v.hidden, v.res],
  );
  const { xa, xb, ya, yb, rr } = useMemo(() => {
    const [xa, xb] = v.x || extent(visible.flatMap(o => o.valid.map(p => p[0])));
    const [ya, yb] =
      v.y ||
      extent(
        visible
          .filter(o => !o.r)
          .flatMap(({ s, valid }) =>
            valid.flatMap(([, y, j, value]) => [
              y,
              Y(s.yLow?.[j] ?? value - (s.yErr?.[j] || 0)),
              Y(s.yHigh?.[j] ?? value + (s.yErr?.[j] || 0)),
            ]),
          ),
      );

    const rr = Math.max(1e-30, ...extent(visible.filter(o => o.r).flatMap(o => o.valid.map(p => p[1]))).map(Math.abs));
    return { xa, xb, ya, yb, rr };
  }, [visible, v.x, v.y, v.logY]);
  const hasR = visible.some(o => o.r);
  const w = width - 86,
    h = Math.min(440, Math.max(172, width * 0.49)),
    H = h + 68 + (hasR ? 100 : 0);
  const sx = (x: number) => 64 + ((x - xa) * w) / (xb - xa),
    sy = (y: number, r = false) => (r ? h + 76 - (31 * y) / rr : 18 + h - ((y - ya) * h) / (yb - ya));
  const zoom = (k: number, u = 0.5, l = 0.5) => {
    const z = (a: number, b: number, m: number): Range => [a + (b - a) * m * (1 - k), b - (b - a) * (1 - m) * (1 - k)];
    if (k < 1 && Math.min(xb - xa, yb - ya) < 1e-20) return;
    set({ x: v.axis === "y" ? [xa, xb] : z(xa, xb, u), y: v.axis === "x" ? [ya, yb] : z(ya, yb, l) });
  };
  React.useEffect(() => {
    if (!onRange) return;
    const timer = setTimeout(() => onRange(v.x ? [ix(v.x[0]), ix(v.x[1])] : undefined), 250);
    return () => clearTimeout(timer);
  }, [JSON.stringify(v.x)]);
  const coords = (e: React.MouseEvent<SVGSVGElement>): [number, number] => {
    const b = e.currentTarget.getBoundingClientRect();
    return [((e.clientX - b.left) * width) / b.width, ((e.clientY - b.top) * H) / b.height];
  };
  function move(e: React.PointerEvent<SVGSVGElement>) {
    const [x, y] = coords(e);
    if (drag) {
      if (v.box) {
        start({ ...drag, end: [x, y] });
        return;
      }
      const dx = ((drag.x - x) * (xb - xa)) / w,
        dy = ((y - drag.y) * (yb - ya)) / h;
      set({ x: [drag.xx[0] + dx, drag.xx[1] + dx], y: [drag.yy[0] + dy, drag.yy[1] + dy] });
      return;
    }
    if (v.pin) return;
    let best: Pin | null = null,
      min = Infinity;
    for (const o of visible)
      for (const [u, b, j] of o.valid) {
        const dist = (sx(u) - x) ** 2 + (sy(b, o.r) - y) ** 2;
        if (dist < min) {
          min = dist;
          best = {
            i: o.i,
            j,
            nearY: iy(ya + (1 - (y - 18) / h) * (yb - ya)),
            spanX: ix(xb) - ix(xa),
            spanY: iy(yb) - iy(ya),
            at: ix(xa + ((x - 64) * (xb - xa)) / w),
          };
        }
      }
    hover(best);
  }
  const pin = v.pin || tip,
    s = pin ? data.series[pin.i] : undefined;
  const point = pin && s && items[pin.i].points[pin.j];
  const [exact, locate] = state<Row | null>(null);
  React.useEffect(() => {
    let ok = true;
    locate(null);
    if (!nearest || !point || !Number.isFinite(pin.at)) return;
    const timer = setTimeout(
      () =>
        nearest(pin.at, s.id, { nearY: pin.nearY, spanX: pin.spanX, spanY: pin.spanY })
          .then(row => {
            if (ok && row) locate(row);
          })
          // The pin stays at the point that is drawn.
          .catch(() => {}),
      160,
    );
    return () => {
      ok = false;
      clearTimeout(timer);
    };
  }, [pin?.at, pin?.nearY, pin?.i, identity]);
  const px = pin ? (exact?.[1] ?? s?.x[pin.j]) : undefined,
    py = pin ? (exact?.[pin.i + 2] ?? s?.y[pin.j]) : undefined;
  const desk = React.useContext(Context);
  React.useEffect(() => {
    if (desk?.current && v.pin && s)
      desk.inspect({
        series: s.label,
        [data.xAxis.label + " [" + data.xAxis.unit + "]"]: px,
        [data.yAxis.label + " [" + data.yAxis.unit + "]"]: py,
      });
  }, [v.pin, px, py]);
  const title = (ax: PlotData["xAxis"]) => ax.label + " [" + ax.unit + "]";
  const id = React.useId().replace(/:/g, "");
  const { curves, count } = useMemo(() => {
    let count = 0;
    const curves = visible.map(({ s, i, points, r }) => {
      const color = colors[i % colors.length];
      const blocks: Point[][] = [];
      let current: Point[] = [];
      for (const p of points) {
        if (!p) {
          if (current.length) blocks.push(current);
          current = [];
          continue;
        }
        current.push(p);
      }
      if (current.length) blocks.push(current);
      return (
        <g key={i} clipPath={"url(#" + id + (r ? "r" : "m") + ")"}>
          {blocks.map((block, b) => {
            const pts = sample(
              block.filter(
                (p, j) =>
                  (p[0] >= xa && p[0] <= xb) ||
                  (block[j - 1]?.[0] <= xb && p[0] > xb) ||
                  (block[j + 1]?.[0] >= xa && p[0] < xa),
              ),
              points.length <= 2000 ? 2000 : Math.max(100, width * 2),
            );
            count += pts.length;
            const bars =
              r || !v.bars
                ? []
                : pts.flatMap(([x, , j, value]) => {
                    const a = s.yErr?.[j],
                      l = s.yLow?.[j] ?? (a == null ? null : value - a),
                      u = s.yHigh?.[j] ?? (a == null ? null : value + a);
                    return l == null || u == null || !Number.isFinite(Y(u))
                      ? []
                      : [[sx(x), Number.isFinite(Y(l)) ? sy(Y(l)) : h + 18, sy(Y(u))]];
                  });
            return (
              <g key={b}>
                {v.band && bars.length === pts.length && (
                  <polygon
                    fill={color}
                    opacity=".18"
                    points={[
                      ...bars.map(([x, l]) => x + "," + l),
                      ...bars
                        .slice()
                        .reverse()
                        .map(([x, l, u]) => x + "," + u),
                    ].join(" ")}
                  />
                )}
                {(!v.band || bars.length !== pts.length) &&
                  bars.map(([x, l, u], k) => (
                    <path
                      key={k}
                      d={"M" + x + " " + l + " V" + u + " m-3 0 h6 M" + (x - 3) + " " + l + "h6"}
                      stroke={color}
                      opacity=".65"
                    />
                  ))}
                {v.style !== "dots" && (
                  <polyline
                    stroke={color}
                    strokeWidth="1.8"
                    strokeDasharray={i % 2 ? "6 4" : undefined}
                    fill="none"
                    points={pts.map(([x, y]) => sx(x) + "," + sy(y, r)).join(" ")}
                  />
                )}
                {source.A && pts.length > 0 && (
                  <circle
                    data-testid={"compare-end-marker-" + (i ? "right" : "left")}
                    cx={sx(pts[pts.length - 1][0])}
                    cy={sy(pts[pts.length - 1][1])}
                    r={3}
                    fill={color}
                  />
                )}
                {(v.style !== "line" || pts.length === 1) &&
                  pts.map(([x, y], k) => <circle key={k} cx={sx(x)} cy={sy(y, r)} r="2.5" fill={color} />)}
              </g>
            );
          })}
        </g>
      );
    });
    return { curves, count };
  }, [visible, width, xa, xb, ya, yb, rr, v.bars, v.band, v.style, v.logY, source.A, id]);
  const svg = (
    <svg
      ref={ref}
      tabIndex={0}
      role="img"
      aria-label={data.title}
      viewBox={"0 0 " + width + " " + H}
      width="100%"
      style={{ touchAction: "none", cursor: "crosshair" }}
      fontSize="11"
      fontFamily="Segoe UI, sans-serif"
      fill="currentColor"
      onKeyDown={e => {
        if (e.key === "+" || e.key === "-") zoom(e.key === "+" ? 0.8 : 1.25);
        if (e.key === "Home") set({ x: null, y: null });
        if (e.key === "Escape") set({ pin: null });
      }}
      onWheel={e => {
        if (document.activeElement === e.currentTarget) {
          const [x, y] = coords(e);
          zoom(e.deltaY > 0 ? 1.2 : 1 / 1.2, (x - 64) / w, 1 - (y - 18) / h);
        }
      }}
      onPointerDown={e => {
        e.currentTarget.focus();
        e.currentTarget.setPointerCapture(e.pointerId);
        const [x, y] = coords(e);
        start({ x, y, xx: [xa, xb], yy: [ya, yb] });
      }}
      onPointerMove={move}
      onPointerLeave={() => hover(null)}
      onPointerUp={e => {
        if (!drag) return;
        const [x, y] = coords(e);
        const xOf = (x: number) => xa + ((x - 64) * (xb - xa)) / w;
        const yOf = (y: number) => yb - ((y - 18) * (yb - ya)) / h;
        if (Math.hypot(x - drag.x, y - drag.y) < 4) set({ pin: v.pin ? null : tip });
        else if (v.box && Math.min(Math.abs(x - drag.x), Math.abs(y - drag.y)) > 3)
          set({
            x: [xOf(Math.min(x, drag.x)), xOf(Math.max(x, drag.x))],
            y: [yOf(Math.max(y, drag.y)), yOf(Math.min(y, drag.y))],
          });
        start(null);
      }}
    >
      <defs>
        {["m", "r"].map(k => (
          <clipPath key={k} id={id + k}>
            <rect x={64} y={k === "r" ? h + 42 : 18} width={w} height={k === "r" ? 68 : h} />
          </clipPath>
        ))}
      </defs>
      <text x="64" y="12">
        {title(data.yAxis)}
      </text>
      {[0, 0.25, 0.5, 0.75, 1].map(u => (
        <g key={u}>
          <path
            d={"M64 " + (18 + h * u) + "h" + w + " M" + (64 + w * u) + " 18v" + h}
            stroke="currentColor"
            opacity=".16"
          />
          <text x="59" y={21 + h * u} textAnchor="end">
            {fmt(iy(yb - (yb - ya) * u))}
          </text>
          {(width > 410 || (u * 2) % 1 === 0) && (
            <text x={64 + w * u} y={H - 29} textAnchor={u === 1 ? "end" : "middle"}>
              {fmt(ix(xa + (xb - xa) * u))}
            </text>
          )}
        </g>
      ))}
      {hasR && (
        <>
          <text x={64} y={h + 38}>
            {t("plot.residuals")} ±{fmt(rr)} {v.std ? "σ" : data.yAxis.unit}
          </text>
          <path stroke="currentColor" opacity=".5" d={"M64 " + (h + 76) + "h" + w} />
        </>
      )}
      <text x={width - 18} y={H - 7} textAnchor="end">
        {title(data.xAxis)}
      </text>
      {curves}
      {point && pin && (
        <path
          data-cursor=""
          stroke="currentColor"
          strokeDasharray="2 3"
          d={"M" + sx(point[0]) + " 18V" + (H - 42) + " M64 " + sy(point[1], items[pin.i].r) + "h" + w}
        />
      )}
      {drag?.end && (
        <rect
          data-cursor=""
          x={Math.min(drag.x, drag.end[0])}
          y={Math.min(drag.y, drag.end[1])}
          width={Math.abs(drag.x - drag.end[0])}
          height={Math.abs(drag.y - drag.end[1])}
          fill="#4587ef33"
        />
      )}
    </svg>
  );
  const csv = () =>
    data.series
      .flatMap(s =>
        s.x.map((x, j) => [JSON.stringify(s.id), x, s.y[j], s.yErr?.[j], s.yLow?.[j], s.yHigh?.[j]].join(",")),
      )
      .join("\r\n");
  async function output(format: "svg" | "png" | "pdf" | "csv", options: ExportOptions) {
    const pub = options.pub;
    const shown = ref.current!;
    const node = shown.cloneNode(true) as SVGSVGElement;
    node.querySelectorAll("[data-cursor]").forEach(n => n.remove());
    const W = pub ? Math.round((options.mm * options.dpi) / 25.4) : Math.round(width * options.scale),
      height = H + 56 + (options.legend === "none" ? 0 : visible.length * 15),
      B = Math.round((height / width) * W);
    if (!Number.isFinite(W) || W < 1 || !visible.length) throw Error(t("plot.checkSeriesAndSize"));
    if (format === "png" && (W * B > 32000000 || W < 100 || W > 16000)) throw Error(t("plot.checkSize"));
    node.setAttribute("width", String(W));
    node.setAttribute("height", String(B));
    node.setAttribute("viewBox", "0 0 " + width + " " + height);
    node.style.color = pub ? "#162132" : getComputedStyle(shown).color;
    node.style.background = options.clear
      ? "transparent"
      : pub
        ? "white"
        : getComputedStyle(document.body).backgroundColor;
    const legend = options.legend === "none" ? [] : visible;
    const top = options.legend === "top";
    const nTotal = visible.reduce((n, o) => n + (data.total || o.s.x.length), 0);
    if (top) node.setAttribute("viewBox", "0 " + -(height - H) + " " + width + " " + height);
    const lines = [
      options.caption,
      ...legend.map(o => o.s.label),
      source?.attemptId || source?.datasetId || "",
      (source?.warning || "") + " " + count + " / " + nTotal + (count < nTotal ? " · " + t("plot.subsetShown") : ""),
    ];
    lines.forEach((l, i) => {
      const el = document.createElementNS(node.namespaceURI, "text");
      el.setAttribute("x", "16");
      el.setAttribute("y", String((top ? H - height : H) + 14 + i * 15));
      if (i && i <= legend.length) el.setAttribute("fill", colors[visible[i - 1].i % 5]);
      el.textContent = l;
      if (String(l).length * 7 > width - 32) {
        el.setAttribute("textLength", String(width - 32));
        el.setAttribute("lengthAdjust", "spacingAndGlyphs");
      }
      node.append(el);
    });
    let blob = new Blob([new XMLSerializer().serializeToString(node)], { type: "image/svg+xml" });
    if (format === "pdf") {
      const mm = pub ? Number(options.mm) : (width * 25.4) / 96;
      const bridge = window.adeptDesktop;
      if (!bridge?.plotPdf) {
        const frame = document.createElement("iframe");
        frame.style.cssText = "position:fixed;left:-10000px;border:0";
        document.body.append(frame);
        // It is a page of this window, so both are there.
        const doc = frame.contentDocument!,
          printed = frame.contentWindow!;
        const style = doc.createElement("style");
        style.textContent =
          "@page{size:" +
          mm +
          "mm " +
          (mm * height) / width +
          "mm;margin:0}body{margin:0}svg{display:block;width:100vw;height:100vh;print-color-adjust:exact}";
        doc.head.append(style);
        doc.body.append(node);
        printed.onafterprint = () => frame.remove();
        printed.print();
        return;
      }
      const bytes = await bridge.plotPdf(await blob.text(), mm, (mm * height) / width);
      blob = new Blob([new Uint8Array(bytes)], { type: "application/pdf" });
    }
    if (format === "png") {
      const im = new Image();
      im.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(await blob.text());
      await im.decode();
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = B;
      canvas.getContext("2d")!.drawImage(im, 0, 0);
      blob = await new Promise<Blob>((ok, fail) => canvas.toBlob(b => (b ? ok(b) : fail(Error(t("plot.pngFailed"))))));
    }
    if (format === "csv") {
      if (exportRows) return exportRows();
      blob = new Blob(["series,x,y,error,low,high\r\n" + csv()], { type: "text/csv" });
    }
    const file = "figure-" + Date.now() + "." + format;
    const metadata = {
      source,
      options,
      view: v,
      displayed: count,
      total: data.total || items.map(o => o.s.x.length),
      file,
      sha256: await sha(blob),
    };
    const desktop = window.adeptDesktop;
    if (desktop?.saveFigure) {
      const result = await desktop.saveFigure(format, new Uint8Array(await blob.arrayBuffer()), metadata);
      if (result === "exists") throw Error(t("plot.fileExists"));
      if (result === "extension") throw Error(t("plot.checkExtension"));
      edit({ ...options, error: "" });
      return;
    }
    save(file, blob);
    save(file + ".provenance.json", new Blob([JSON.stringify(metadata, null, 2)]));
  }
  // `label` names a toggle whose face is only a symbol (UX-03).
  const button = (k: "box" | "bars" | "band" | "res" | "std", l: string, label?: string) => (
    <button aria-pressed={!!v[k]} aria-label={label} title={label} onClick={() => set({ [k]: !v[k] })}>
      {l}
    </button>
  );
  const excluded = visible.reduce((n, o) => n + o.points.length - o.valid.length, 0);
  return (
    <Frame
      t={t}
      viewKey={identity}
      name={data.title}
      tools={
        <button
          data-testid="plot-export"
          onClick={() => edit(options ? null : { pub: false, mm: 160, dpi: 300, scale: 2, caption: data.title })}
        >
          {t("plot.export")}
        </button>
      }
    >
      <div className="sc-row">
        <button aria-label={t("plot.zoomIn")} title={t("plot.zoomIn")} onClick={() => zoom(0.7)}>
          +
        </button>
        <button aria-label={t("plot.zoomOut")} title={t("plot.zoomOut")} onClick={() => zoom(1.4)}>
          −
        </button>
        <button onClick={() => set({ x: null, y: null, pin: null })}>{t("plot.fit")}</button>
        <select aria-label={t("plot.zoomAxis")} value={v.axis || "xy"} onChange={e => set({ axis: e.target.value })}>
          {["xy", "x", "y"].map(x => (
            <option key={x}>{x}</option>
          ))}
        </select>
        {button("box", "▧", t("plot.boxZoom"))}
        {(
          [
            ["x", "logX", "X"],
            ["y", "logY", "Y"],
          ] as const
        ).map(([k, log, name]) => (
          <button
            key={k}
            disabled={!v[log] && !data.series.some(s => s[k].some(x => x !== null && x > 0))}
            aria-pressed={!!v[log]}
            onClick={() => set({ [log]: !v[log], x: null, y: null })}
          >
            log {name}
          </button>
        ))}
        <select aria-label={t("plot.lineStyle")} value={v.style} onChange={e => set({ style: e.target.value })}>
          <option value="line">━</option>
          <option value="dots">•••</option>
          <option value="both">─●─</option>
        </select>
        {items.some(o => o.s.yErr || o.s.yLow) && (
          <>
            {button("bars", "±", t("plot.errorBars"))}
            {button("band", t("plot.band"))}
          </>
        )}
        {items.some(o => o.r) && button("res", t("plot.residuals"))}
        {hasR && items[0].s.yErr && button("std", "σ", t("plot.residualsSigma"))}
      </div>
      <div ref={box}>{svg}</div>
      <div className="sc-row">
        {items.map(({ s, i }) => (
          <button
            key={i}
            aria-pressed={!v.hidden.includes(s.id)}
            style={{ borderBottom: "3px solid " + colors[i % 5] }}
            onClick={e =>
              set({
                hidden: e.shiftKey
                  ? items.filter(o => o.i !== i).map(o => o.s.id)
                  : v.hidden.includes(s.id)
                    ? v.hidden.filter(x => x !== s.id)
                    : [...v.hidden, s.id],
              })
            }
          >
            {s.label}
          </button>
        ))}
      </div>
      <small>
        {count} / {visible.reduce((n, o) => n + (data.total || o.s.x.length), 0)} ·{" "}
        {t("plot.excludedCount", { count: excluded })} {source?.warning}
      </small>
      {point && pin && s && (
        <div className="sc-row">
          <code>
            {s.label} · {px} {data.xAxis.unit} · {py} {data.yAxis.unit}
          </code>
          <button
            aria-label={t("plot.copyPoint")}
            title={t("plot.copyPoint")}
            onClick={() =>
              // The coordinates are next to the button.
              navigator.clipboard.writeText(px + "\t" + py).catch(e => logError("The point was not copied", e))
            }
          >
            ⧉
          </button>
          {go && <button onClick={() => go(pin.j, exact?.[0])}>↗ {t("plot.goToRow")}</button>}
        </div>
      )}
      {options && (
        <div className="sc-row">
          <button
            onClick={() => {
              edit({ ...options, pub: !options.pub });
              if (!options.pub) set({ x: null, y: null, hidden: [] });
            }}
          >
            {options.pub ? t("plot.viewPublication") : t("plot.viewCurrent")}
          </button>
          <input value={options.caption} onChange={e => edit({ ...options, caption: e.target.value })} />
          {options.pub ? (
            <>
              <input type="number" value={options.mm} onChange={e => edit({ ...options, mm: +e.target.value })} />
              {t("plot.mm")}
              <select aria-label={t("plot.exportDpi")} onChange={e => edit({ ...options, dpi: +e.target.value })}>
                <option>300</option>
                <option>600</option>
              </select>
              dpi · {Math.round((options.mm * options.dpi) / 25.4)} px
            </>
          ) : (
            <select
              aria-label={t("plot.exportScale")}
              value={options.scale}
              onChange={e => edit({ ...options, scale: +e.target.value })}
            >
              {[1, 2, 4].map(k => (
                <option value={k} key={k}>
                  {k}×
                </option>
              ))}
            </select>
          )}
          <button onClick={() => edit({ ...options, clear: !options.clear })} aria-pressed={!!options.clear}>
            {t("plot.transparent")}
          </button>
          <select
            aria-label={t("plot.legend")}
            value={options.legend || "bottom"}
            onChange={e => edit({ ...options, legend: e.target.value })}
          >
            <option value="bottom">{t("plot.legendBottom")}</option>
            <option value="top">{t("plot.legendTop")}</option>
            <option value="none">{t("plot.legendNone")}</option>
          </select>
          {(["svg", "png", "pdf", "csv"] as const).map(f => (
            <button
              data-testid={"plot-export-" + f}
              key={f}
              onClick={() => output(f, options).catch(e => edit({ ...options, error: errorText(e) }))}
            >
              {f.toUpperCase()}
            </button>
          ))}
          {options.error}
        </div>
      )}
    </Frame>
  );
}
