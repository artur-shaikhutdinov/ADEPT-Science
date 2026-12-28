import { OpenData } from "../ScientificWorkspace.tsx";
import { translate, type Locale, type Translate } from "../../i18n/index.ts";
import React, { useEffect, useState, useRef } from "react";
import { dataError, importError } from "../../lib/dataError.ts";
import { pickDataset, saveDataset } from "../../lib/desktopLibrary.ts";
import { NamedOperation } from "../../lib/namedOperation.ts";
import type { TableMethod } from "../../lib/namedOperation.ts";
import { optionOf } from "../../lib/optionOf.ts";
import type { PlotSource } from "../../lib/plot/plotSource.ts";
import { errorText } from "../../lib/errorText.ts";
import { requestsOf, type Params, type Send } from "../../lib/dispatcher.ts";
import { initialScienceView, registerScienceView } from "../../lib/scientificSelection.ts";
import type { WsTransportClient } from "../../transport/client.ts";
import { Plot, Frame, useView, type Nearest, type PlotData, type Range, type Row } from "../ScientificPlot/Plot.tsx";
import {
  scientificPlotSchema,
  type ArtifactContent,
  type CalibrationReport,
  type DataOperation,
  type DatasetColumn,
  type DatasetDescriptor,
  type ScientificPlotPayload,
  type TypedArtifactRef,
} from "../../../../../packages/contracts/src/browser.ts";
import type { AttemptEvidence, RpcResultOf } from "../../../../../packages/contracts/src/index.ts";
const desktop = () => window.adeptDesktop;

export type TextPart = "content" | "generator" | "budget" | "source" | "curves";
type ReadPart = (method: "graph.artifact.get", params: Params<"graph.artifact.get">) => Promise<ArtifactContent>;
/** With the digest of the part that is read. */
type PartRef = { attemptId: string; artifactId: string; digest: string; mediaType?: string };
/** The data of a figure. Any other part is a text, and an image one with its address. */
export async function artifact(
  rpc: ReadPart,
  s: PartRef,
  t: Translate,
  part?: "series",
): Promise<ScientificPlotPayload>;
export async function artifact(rpc: ReadPart, s: PartRef, t: Translate, part: TextPart): Promise<string>;
export async function artifact(
  rpc: ReadPart,
  s: PartRef,
  t: Translate,
  part = "series",
): Promise<string | ScientificPlotPayload> {
  const chunks: Uint8Array[] = [];
  let offset: number | null = 0,
    length: number | undefined;
  do {
    const res: ArtifactContent = await rpc("graph.artifact.get", {
      attemptId: s.attemptId,
      artifactId: s.artifactId,
      part,
      expectedDigest: s.digest,
      offset,
      length,
      encoding: "base64",
    });
    if (res.digest !== s.digest || res.offset !== offset || res.totalBytes > 64 * 1024 * 1024)
      throw Error(t("data.artifactMismatch"));
    chunks.push(Uint8Array.from(atob(res.data), c => c.charCodeAt(0)));
    offset = res.nextOffset;
    length = Math.min(8 * 1024 * 1024, res.totalBytes - (offset ?? 0));
  } while (offset !== null);
  if (part === "content" && ["image/png", "image/jpeg", "image/webp"].includes(s.mediaType ?? ""))
    return new Promise<string>((resolve, reject) => {
      const f = new FileReader();
      f.onload = () => resolve(String(f.result));
      f.onerror = () => reject(f.error);
      f.readAsDataURL(new Blob(chunks as BlobPart[], { type: s.mediaType }));
    });
  const raw = await new Blob(chunks as BlobPart[]).text();
  return part === "series" ? scientificPlotSchema.parse(JSON.parse(raw)) : raw;
}
/** The answers of the user so far, and what the host has read from the file. */
type ImportState = {
  step: number;
  format: string;
  separator: string;
  encoding: "utf8" | "cp1251";
  header: boolean;
  decimal: "." | ",";
  /** The texts for no value, between bars. */
  missing: string;
  packaged: boolean;
  busy?: boolean;
  error?: string;
  /** Only in a browser. */
  file?: File;
  /** These two from step 1 on. */
  token?: string;
  label?: string;
  /** From step 2 on. */
  columns?: DatasetColumn[];
  rows?: unknown[][];
  origin?: string;
  author?: string;
  method?: string;
  license?: string;
};
const COLUMN_TYPES = ["number", "integer", "boolean", "string", "datetime"] as const;
function Importer({
  rpc,
  t,
  pid,
  done,
  prior,
}: {
  rpc: Send;
  t: Translate;
  pid: string;
  /** Without a dataset if the user has cancelled. */
  done: (dataset?: DatasetDescriptor) => void;
  /** The import is a new revision of this one. */
  prior: DatasetDescriptor | null;
}) {
  const [s, change] = useState<ImportState>({
    step: 0,
    format: "csv",
    separator: ",",
    encoding: "utf8",
    header: true,
    decimal: ".",
    missing: "",
    packaged: true,
  });
  const stopped = useRef(false);
  const set = (p: Partial<ImportState>) => change(a => ({ ...a, ...p }));
  const { columns = [], rows = [] } = s;
  const opts = {
    format: s.format,
    separator: s.separator,
    encoding: s.encoding,
    header: s.header,
    decimal: s.decimal,
    missing: s.missing.split("|"),
  };
  async function next() {
    set({ busy: true, error: "" });
    try {
      if (!s.step) {
        let chosen: { token: string; name: string } | null;
        if (desktop()?.pickDataset) chosen = await pickDataset(pid);
        else {
          if (!s.file) throw Error(t("data.selectFile"));
          chosen = { ...(await rpc("dataset.import.begin", {})), name: s.file.name };
          set({ token: chosen.token });
          for (let offset = 0; offset < s.file.size; offset += 1048576) {
            if (stopped.current) {
              // If this fails, the host removes the copy when it opens the project again.
              await rpc("dataset.import.cancel", { token: chosen.token }).catch(() => {});
              return;
            }
            const bytes = new Uint8Array(await s.file.slice(offset, offset + 1048576).arrayBuffer());
            let str = "";
            for (let i = 0; i < bytes.length; i += 8192) str += String.fromCharCode(...bytes.subarray(i, i + 8192));
            await rpc("dataset.import.append", { token: chosen.token, offset, data: btoa(str) });
          }
        }
        if (!chosen) return;
        const format = chosen.name.split(".").pop()!.toLowerCase();
        set({
          token: chosen.token,
          label: chosen.name,
          format,
          separator: format === "tsv" ? "\t" : ",",
          step: 1,
        });
      } else if (s.step === 1) {
        const res = await rpc("dataset.import.preview", { token: s.token!, options: opts });
        set({ ...res, step: 2 });
      } else if (s.step === 2) set({ step: 3 });
      else {
        const row = await rpc("dataset.import.commit", {
          options: opts,
          token: s.token!,
          label: s.label,
          origin: s.origin,
          author: s.author,
          method: s.method,
          license: s.license,
          columns,
          packaged: s.packaged,
          datasetId: prior?.datasetId,
          expectedRevision: prior?.revision,
        });
        if (!stopped.current) done(row);
      }
    } catch (e) {
      set({ error: importError(t, e) });
    } finally {
      set({ busy: false });
    }
  }
  const entry = (k: "missing" | "label" | "origin" | "author" | "method" | "license", l: string) => (
    <label>
      {l}
      <input value={s[k] || ""} onChange={e => set({ [k]: e.target.value })} />
    </label>
  );
  return (
    <Frame name={t("data.importStep", { step: s.step + 1 })} t={t}>
      {s.step === 0 &&
        (desktop()?.pickDataset ? (
          <label>
            <input type="checkbox" checked={s.packaged} onChange={() => set({ packaged: !s.packaged })} />
            {t("data.copyIntoProject")}
          </label>
        ) : (
          <input type="file" accept=".csv,.tsv,.json" onChange={e => set({ file: e.target.files?.[0] })} />
        ))}
      {s.step === 1 && (
        <div className="sc-row">
          {s.label}
          {(
            [
              { k: "format", name: t("data.format"), vals: ["csv", "tsv", "json"] },
              { k: "separator", name: t("data.separator"), vals: [",", ";", "\t"] },
              { k: "encoding", name: t("data.encoding"), vals: ["utf8", "cp1251"] },
              { k: "decimal", name: t("data.decimal"), vals: [".", ","] },
            ] as const
          ).map(({ k, name, vals }) => (
            <label key={k}>
              {name}
              <select value={s[k]} onChange={e => set({ [k]: e.target.value })}>
                {vals.map(x => (
                  <option key={x} value={x}>
                    {x === "\t" ? t("data.tab") : x}
                  </option>
                ))}
              </select>
            </label>
          ))}
          <label>
            <input type="checkbox" checked={s.header} onChange={() => set({ header: !s.header })} />
            {t("data.headerRow")}
          </label>
          {entry("missing", t("data.missingValues"))}
        </div>
      )}
      {s.step === 2 && (
        <div className="sc-scroll">
          <table>
            <tbody>
              {columns.map((c, i) => {
                const update = (patch: Partial<DatasetColumn>) =>
                  set({ columns: columns.map((col, j) => (i === j ? { ...c, ...patch } : col)) });
                return (
                  <tr key={i}>
                    <td>{c.label}</td>
                    <td>
                      <select
                        aria-label={t("data.columnType")}
                        value={c.type}
                        onChange={e => update({ type: optionOf(COLUMN_TYPES, e.target.value) })}
                      >
                        <option value="number">{t("data.typeNumber")}</option>
                        <option value="integer">{t("data.typeInteger")}</option>
                        <option value="boolean">{t("data.typeBoolean")}</option>
                        <option value="string">{t("data.typeString")}</option>
                        <option value="datetime">{t("data.typeDatetime")}</option>
                      </select>
                    </td>
                    <td>
                      {(["unit", "semanticId"] as const).map(k => (
                        <input
                          key={k}
                          placeholder={t(k === "unit" ? "data.unit" : "data.semanticId")}
                          value={c[k] || ""}
                          onChange={e => update({ [k]: e.target.value || undefined })}
                        />
                      ))}
                    </td>
                    <td>
                      <label>
                        <input
                          type="checkbox"
                          checked={c.nullable}
                          onChange={() => update({ nullable: !c.nullable })}
                        />
                        {t("data.nullable")}
                      </label>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <table>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  {r.map((x, j) => (
                    <td key={j}>{String(x)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {s.step === 3 && (
        <div className="sc-row">
          {entry("label", t("common.title"))}
          {entry("origin", t("data.origin"))}
          {entry("author", t("data.author"))}
          {entry("method", t("data.method"))}
          {entry("license", t("data.license"))}
        </div>
      )}
      <div className="sc-row">
        <button
          aria-label={t("data.cancelImport")}
          title={t("data.cancelImport")}
          onClick={() => {
            stopped.current = true;
            if (s.token) void rpc("dataset.import.cancel", { token: s.token });
            done();
          }}
        >
          ✕
        </button>
        {s.step > 1 && (
          <button aria-label={t("a11y.back")} title={t("a11y.back")} onClick={() => set({ step: s.step - 1 })}>
            ←
          </button>
        )}
        <button className="primary" disabled={s.busy} onClick={next}>
          {s.busy ? "…" : !s.step ? t("data.chooseFile") : s.step === 3 ? t("data.importFile") : t("common.next")}
        </button>
      </div>
      {s.error}
    </Frame>
  );
}

const isDataset = (table: RpcResultOf<"dataset.get">): table is DatasetDescriptor => table.datasetId !== undefined;
type CatalogProps = {
  client: WsTransportClient;
  pid: string;
  locale: Locale;
  /** Counts how often the user has asked for an import. */
  trigger: number;
  onOpen: (attemptId: string) => void;
};
export function Catalog({ client, pid, locale, trigger, onOpen }: CatalogProps) {
  const t: Translate = (key, vars) => translate(locale, key, vars);
  const rpc = requestsOf(client, pid);
  const [list, show] = useState<DatasetDescriptor[]>([]),
    [active, select] = useState<DatasetDescriptor | null>(null),
    [error, fail] = useState("");
  const catalogKey = "catalog:" + pid;
  React.useLayoutEffect(
    () =>
      registerScienceView(catalogKey, () =>
        active ? { datasetId: active.datasetId, revision: active.revision, digest: active.digest } : null,
      ),
    [catalogKey, active],
  );
  useEffect(() => {
    // What the view above has given.
    const source = initialScienceView(catalogKey) as Params<"dataset.get">["source"] | null;
    let valid = true;
    if (source)
      rpc("dataset.get", { source })
        .then(d => {
          if (valid && isDataset(d)) select(d);
        })
        .catch(e => {
          if (valid) fail(errorText(t, e));
        });
    return () => {
      valid = false;
    };
  }, [catalogKey]);
  /** True for a new dataset, else the one that gets a new revision. */
  const [adding, add] = useState<boolean | DatasetDescriptor>(false);
  const [versions, setVersions] = useState<DatasetDescriptor[]>([]);
  const [verified, setVerified] = useState("");
  const [activity, setActivity] = useState<DataOperation | null>(null);
  useEffect(() => {
    let current = true;
    setVerified("");
    setVersions([]);
    if (active)
      rpc("dataset.history", { datasetId: active.datasetId })
        .then(items => {
          if (current) setVersions(items);
        })
        .catch(e => {
          if (current) fail(errorText(t, e));
        });
    return () => {
      current = false;
    };
  }, [active]);
  useEffect(() => {
    let current = true,
      timer: ReturnType<typeof setTimeout> | undefined;
    async function poll() {
      try {
        const job = await rpc("data.operation.get");
        if (current) setActivity(job.state === "running" ? job : null);
      } catch {
        // It is asked again in a second.
      } finally {
        if (current) timer = setTimeout(poll, 1000);
      }
    }
    void poll();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [pid]);

  function refresh() {
    rpc("dataset.list")
      .then(show)
      .catch(e => fail(errorText(t, e)));
  }
  useEffect(() => {
    refresh();
    if (trigger && !initialScienceView(catalogKey)) add(true);
  }, [trigger]);
  return (
    <div className="sci">
      <div className="sc-row">
        <strong>{t("data.title")}</strong>
        <select
          aria-label={t("data.dataset")}
          value={active?.datasetId || ""}
          onChange={e => select(list.find(d => d.datasetId === e.target.value) ?? null)}
        >
          <option value="">— {list.length}</option>
          {list.map(d => (
            <option key={d.datasetId} value={d.datasetId}>
              {d.label} · r{d.revision}
            </option>
          ))}
        </select>
        <button onClick={() => add(true)}>＋ {t("common.import")}</button>
        {active && (
          <>
            {versions.length > 1 && (
              <select
                aria-label={t("data.revision")}
                value={active.revision}
                onChange={e => select(versions.find(d => d.revision === Number(e.target.value)) ?? null)}
              >
                {versions.map(d => (
                  <option key={d.revision} value={d.revision}>
                    r{d.revision} · {d.createdAt.slice(0, 10)}
                  </option>
                ))}
              </select>
            )}
            <button
              onClick={() =>
                rpc("dataset.verify", {
                  source: { datasetId: active.datasetId, digest: active.digest, revision: active.revision },
                })
                  .then(() => {
                    fail("");
                    setVerified(active.digest);
                  })
                  .catch(e => {
                    setVerified("");
                    fail(dataError(t, e));
                  })
              }
            >
              {verified === active.digest ? "✓ " : ""}SHA-256
            </button>
            {!active.packaged && desktop()?.saveDataset && (
              <button
                onClick={() =>
                  saveDataset(pid, {
                    relink: true,
                    source: {
                      datasetId: active.datasetId,
                      digest: active.digest,
                      revision: active.revision,
                    },
                  })
                    .then(ok => {
                      if (ok) {
                        fail("");
                        setVerified(active.digest);
                        select(null);
                      }
                    })
                    .catch(e => fail(dataError(t, e)))
                }
              >
                {t("data.relink")}
              </button>
            )}
            <OpenData d={active} />
            <button onClick={() => add(list.find(d => d.datasetId === active.datasetId) ?? false)}>
              + {t("data.newRevision")}
            </button>
            <button aria-label={t("data.closeDataset")} title={t("data.closeDataset")} onClick={() => select(null)}>
              ✕
            </button>
          </>
        )}
      </div>
      {activity && (
        <div role="status" className="sc-row">
          <progress />
          {activity.rows}{" "}
          <button onClick={() => rpc("data.operation.cancel", { id: activity.id })}>
            {t("common.cancelOperation")}
          </button>
        </div>
      )}
      {error}
      {adding ? (
        <Importer
          pid={pid}
          t={t}
          rpc={rpc}
          prior={adding === true ? null : adding}
          done={d => {
            add(false);
            refresh();
            if (d) select(d);
          }}
        />
      ) : (
        active && (
          <Table
            key={active.digest + active.revision}
            {...{ pid, t, rpc, onOpen }}
            d={active}
            source={{ datasetId: active.datasetId, revision: active.revision, digest: active.digest }}
          />
        )
      )}
    </div>
  );
}
/** What the user has chosen for a table. Its columns are IDs. All of it goes with every request. */
type TableView = {
  /** Undefined without a column of numbers. */
  x?: string;
  y?: string;
  sigma?: string;
  low?: string;
  high?: string;
  /** More lines for the plot. */
  more?: string[];
  offset: number;
  search: string;
  filters: NonNullable<Params<"table.query">["filters"]>;
  any?: boolean;
  sort: { id: string; desc: boolean }[];
  hidden: string[];
  model: Params<"calibration.preview">["model"];
  /** Shows the numbers with all digits. */
  full?: boolean;
  /** The plot has the points in the order of the rows. */
  original?: boolean;
  /** These three are for the export as CSV. */
  safe?: boolean;
  bom?: boolean;
  sep?: string;
};
const OPERATORS = ["=", "!=", ">", ">=", "<", "<=", "null", "present"] as const;
const MODELS = ["linear", "quadratic", "power", "exponential"] as const;
/** The first and the last row, the first and the last column. */
type Bounds = [number, number, number, number];
/** The last answer of each method. */
type TableState = { [M in TableMethod]?: RpcResultOf<M> } & { busy?: boolean; error?: string };
/** A column of the answer to a request for a plot. Only columns of numbers can be chosen for one. */
const samples = (rows: Row[], column: number) =>
  rows.map(row => {
    const value = row[column];
    return typeof value === "number" ? value : null;
  });
type TableProps = {
  d: Pick<DatasetDescriptor, "label" | "digest" | "rowCount" | "columns">;
  source: Params<"table.query">["source"];
  t: Translate;
  rpc: Send;
  pid: string;
  onOpen: (attemptId: string) => void;
};
export function Table({ d, source, t, rpc, pid, onOpen }: TableProps) {
  const cols = d.columns,
    nums = cols.filter(c => ["number", "integer"].includes(c.type));
  const key = pid + JSON.stringify(source);
  const [q, set] = useView<TableView>(key, {
    x: nums[0]?.id,
    y: nums[1]?.id || nums[0]?.id,
    offset: 0,
    search: "",
    filters: [],
    sort: [],
    hidden: [],
    model: "linear",
  });
  const plotKey = "chart:" + key;
  const restorePlot = useRef(!!initialScienceView(plotKey));
  const [state, update] = useState<TableState>({}),
    seq = useRef(0);
  const [operation] = useState(() => new NamedOperation());
  const patch = (part: TableState) => update(v => ({ ...v, ...part }));
  const body = { ...q, source };
  const lines = q.y === undefined ? [] : [q.y, ...(q.more || [])];
  /** Null without a column of numbers. Then there are no buttons for a plot or a fit. */
  const axes = q.x === undefined || q.y === undefined ? null : { ...body, x: q.x, y: q.y };
  const scroller = useRef<HTMLDivElement>(null);
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const dragging = useRef(false);
  const [range, selectRange] = useState<Bounds | null>(null);
  const [scope, setScope] = useState("all");
  const [xmin, setMin] = useState(""),
    [xmax, setMax] = useState("");
  const bounds: Bounds | null = range && [
    Math.min(range[0], range[2]),
    Math.max(range[0], range[2]),
    Math.min(range[1], range[3]),
    Math.max(range[1], range[3]),
  ];
  useEffect(() => {
    selectRange(null);
  }, [JSON.stringify([q.sort, q.filters, q.search, q.any, q.hidden])]);
  useEffect(() => {
    const stop = () => (dragging.current = false);
    window.addEventListener("pointerup", stop);
    return () => {
      clearTimeout(scrollTimer.current);
      window.removeEventListener("pointerup", stop);
    };
  }, []);
  const savedRow = initialScienceView("row:" + key);
  const initialRow = useRef(typeof savedRow === "number" ? savedRow : Number(localStorage.getItem("row:" + key)) || 0);
  const anchorRow = useRef(initialRow.current);
  React.useLayoutEffect(() => registerScienceView("row:" + key, () => anchorRow.current), [key]);
  /** The row to show with the next page. */
  const programmatic = useRef<number | null>(initialRow.current);
  const viewport = useRef(0);
  function jump(index: number) {
    programmatic.current = index;
    void call("table.query", { ...body, offset: Math.max(0, index - 40) });
  }
  function seek(e: React.UIEvent<HTMLDivElement>) {
    if (!page) return;
    const el = e.currentTarget;
    const top = el.scrollTop;
    viewport.current = top;
    const from = page.offset,
      to = from + page.rows.length;
    const row =
      top < above
        ? Math.floor(top / scale)
        : top < above + page.rows.length * 32
          ? from + Math.floor((top - above) / 32)
          : to + Math.floor((top - above - page.rows.length * 32) / scale);
    const index = Math.max(0, Math.min(page.total - 1, row));
    anchorRow.current = index;
    try {
      localStorage.setItem("row:" + key, String(index));
    } catch {
      // The table opens at its first row next time.
    }
    clearTimeout(scrollTimer.current);
    if ((index < from + 10 && from > 0) || (index + Math.ceil(el.clientHeight / 32) + 10 >= to && to < page.total)) {
      scrollTimer.current = setTimeout(() => {
        if (!state.busy) jump(index);
      }, 80);
    }
  }
  const selected = cols.filter(c => !q.hidden.includes(c.id));
  /** Shows the answer, unless a later call has begun. `use` gets it too. */
  async function call<M extends TableMethod>(method: M, params: Params<M>, use?: (value: RpcResultOf<M>) => void) {
    const token = ++seq.current;
    patch({ busy: true, error: "" });
    try {
      const value = await operation.run(rpc, method, params);
      if (token === seq.current) {
        patch({ [method]: value });
        use?.(value);
      }
    } catch (e) {
      if (token === seq.current) patch({ error: dataError(t, e) });
    } finally {
      if (token === seq.current) patch({ busy: false });
    }
  }
  useEffect(() => {
    update({});
    clearTimeout(scrollTimer.current);
    const index = initialRow.current;
    initialRow.current = 0;
    programmatic.current = index;
    const timer = setTimeout(async () => {
      await call("table.query", { ...body, offset: Math.max(0, index - 40) });
      if (restorePlot.current) {
        restorePlot.current = false;
        if (axes) await call("plot.query", { ...axes, ys: lines });
      }
    }, 80);
    return () => {
      clearTimeout(timer);
      seq.current++;
    };
  }, [JSON.stringify(q)]);
  const page = state["table.query"],
    plot = state["plot.query"],
    statistics = state["table.statistics"],
    selection = state["calibration.preview"];
  React.useLayoutEffect(() => registerScienceView(plotKey, () => !!plot), [plotKey, plot]);
  const choose = (k: "x" | "y" | "sigma" | "low" | "high", l: string, optional = false) => (
    <label key={k}>
      {l}
      <select value={q[k] || ""} onChange={e => set({ [k]: e.target.value })}>
        {optional && <option value="">—</option>}
        {nums.map(c => (
          <option key={c.id} value={c.id}>
            {c.label} {c.unit}
          </option>
        ))}
      </select>
    </label>
  );
  const axis = (k: string) => {
    // The view is kept for the digest of the table, so it names only columns that are there.
    const c = cols.find(c => c.id === k)!;
    return { label: c.label, unit: c.unit || "1", semanticId: c.semanticId || c.id };
  };
  const scale = Math.min(32, 8000000 / Math.max(1, page?.total || 1));
  const above = Math.round((page?.offset || 0) * scale);
  const below = page ? Math.round((page.total - page.offset - page.rows.length) * scale) : 0;
  React.useLayoutEffect(() => {
    if (scroller.current && page) {
      const anchor = programmatic.current ?? page.offset;
      viewport.current = above + 32 * Math.max(0, anchor - page.offset);
      scroller.current.scrollTop = viewport.current;
      programmatic.current = null;
    }
  }, [page]);
  const go = (rowId: number) => {
    programmatic.current = null;
    return call("table.query", { ...body, rowId });
  };
  const nearest: Nearest = (at, pickY, location) =>
    rpc("plot.nearest", { ...axes!, ...location, at, pickY, ys: lines });
  const rangeCols = bounds ? selected.slice(bounds[2], bounds[3] + 1) : selected;
  async function copySelection() {
    if (!bounds) return;
    try {
      if (bounds[1] - bounds[0] >= 10000) throw Error(t("data.copyTooLarge"));
      const lines: string[] = [];
      let size = 0;
      for (let start = bounds[0]; start <= bounds[1];) {
        const result = await rpc("table.query", {
          ...body,
          offset: start,
          columns: rangeCols.map(c => c.id),
        });
        if (!result.rows.length) throw Error(t("data.emptySelection"));
        for (const row of result.rows.slice(0, bounds[1] - start + 1)) {
          const line = row
            .slice(1)
            .map(x => {
              const s = String(x ?? "");
              return /[\t\r\n"]/.test(s) ? '"' + s.replaceAll('"', '""') + '"' : s;
            })
            .join("\t");
          size += line.length;
          if (size > 8000000) throw Error(t("data.copyTooLarge"));
          lines.push(line);
        }
        start += result.rows.length;
      }
      await navigator.clipboard.writeText(lines.join("\n"));
    } catch (e) {
      patch({ error: errorText(t, e) });
    }
  }
  const exportRows = async (rawBytes = false) => {
    if (
      !rawBytes &&
      ((scope === "cells" && !bounds) || (scope === "x" && (!xmin || !xmax || Number(xmin) > Number(xmax))))
    )
      return patch({ error: t("data.checkSelection") });
    if (!desktop()?.saveDataset)
      return patch({
        error: t("data.exportNeedsDesktop"),
      });
    try {
      await saveDataset(pid, {
        ...(scope === "all" || rawBytes ? { source } : body),
        ...(scope === "cells" && bounds ? { rowRange: [bounds[0], bounds[1]] } : {}),
        ...(scope === "x" ? { xRange: [Number(xmin), Number(xmax)] } : {}),
        rawBytes: rawBytes === true,
        columns: (scope === "cells" ? rangeCols : selected).map(c => c.id),
        safe: q.safe !== false,
        bom: !!q.bom,
        separator: q.sep || ",",
      });
      patch({ error: "" });
    } catch (e) {
      patch({ error: dataError(t, e) });
    }
  };
  return (
    <Frame t={t} viewKey={key} name={d.label}>
      <div className="sc-row">
        <input
          type="search"
          placeholder={t("common.search")}
          value={q.search}
          onChange={e => set({ search: e.target.value, offset: 0 })}
        />
        <button onClick={() => set({ filters: [...q.filters, { id: cols[0].id, op: "=", value: "" }], offset: 0 })}>
          + {t("data.addFilter")}
        </button>
        <button onClick={() => set({ full: !q.full })}>{q.full ? "1.23" : "1.23456…"}</button>
        <button disabled={state.busy} onClick={() => call("table.statistics", body)}>
          {t("data.statistics")}
        </button>
      </div>
      {q.filters.map((f, i) => {
        const updateF = (val: Partial<TableView["filters"][number]>) =>
          set({ offset: 0, filters: q.filters.map((x, j) => (i === j ? { ...x, ...val } : x)) });
        return (
          <div className="sc-row" key={i}>
            <select aria-label={t("data.filterColumn")} value={f.id} onChange={e => updateF({ id: e.target.value })}>
              {cols.map(c => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
            <select
              aria-label={t("data.filterOperator")}
              value={f.op}
              onChange={e => updateF({ op: optionOf(OPERATORS, e.target.value) })}
            >
              {OPERATORS.map(x => (
                <option key={x} value={x}>
                  {x === "null" ? t("data.opNull") : x === "present" ? t("data.opPresent") : x}
                </option>
              ))}
            </select>
            <input
              aria-label={t("data.filterValue")}
              value={f.value == null ? undefined : String(f.value)}
              onChange={e => updateF({ value: e.target.value })}
            />
            <button
              aria-label={t("data.removeFilter")}
              title={t("data.removeFilter")}
              onClick={() => set({ filters: q.filters.filter((_, j) => i !== j) })}
            >
              ✕
            </button>
          </div>
        );
      })}
      <details>
        <summary>
          {t("data.columns")} · {d.digest.slice(0, 12)}
        </summary>
        {cols.map(c => (
          <label key={c.id}>
            <input
              type="checkbox"
              checked={!q.hidden.includes(c.id)}
              onChange={() =>
                set({
                  hidden: q.hidden.includes(c.id) ? q.hidden.filter(k => k !== c.id) : [...q.hidden, c.id],
                })
              }
            />
            {c.label}{" "}
          </label>
        ))}
      </details>
      {page && (
        <>
          <div
            className="sc-scroll sc-virtual"
            data-testid="virtual-table"
            tabIndex={0}
            ref={el => {
              scroller.current = el;
              if (el) el.scrollTop = viewport.current;
            }}
            onScroll={seek}
          >
            <table>
              <thead>
                <tr>
                  <th>#</th>
                  {selected.map(c => (
                    <th
                      key={c.id}
                      onClick={e =>
                        set({
                          sort: [
                            ...(e.shiftKey ? q.sort.filter(s => s.id !== c.id) : []),
                            {
                              id: c.id,
                              desc: !q.sort.find(s => s.id === c.id)?.desc && q.sort.some(s => s.id === c.id),
                            },
                          ],
                          offset: 0,
                        })
                      }
                    >
                      {c.label} {c.unit && "[" + c.unit + "]"}{" "}
                      {q.sort.find(s => s.id === c.id)?.desc ? "↓" : q.sort.some(s => s.id === c.id) ? "↑" : ""}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {above > 0 && <tr aria-hidden="true" style={{ height: above }} />}
                {page.rows.map((r, i) => (
                  <tr key={Number(r[0])} aria-rowindex={page.offset + i + 2}>
                    <td onClick={() => selectRange([page.offset + i, 0, page.offset + i, selected.length - 1])}>
                      {r[0]}
                    </td>
                    {selected.map((c, j) => {
                      const row = page.offset + i;
                      const x = r[cols.indexOf(c) + 1];
                      return (
                        <td
                          key={c.id}
                          title={String(x)}
                          aria-selected={
                            !!bounds && row >= bounds[0] && row <= bounds[1] && j >= bounds[2] && j <= bounds[3]
                          }
                          onPointerDown={e => {
                            if (e.button !== 0) return;
                            dragging.current = true;
                            selectRange(e.shiftKey && range ? [range[0], range[1], row, j] : [row, j, row, j]);
                          }}
                          onPointerEnter={e => {
                            if (dragging.current && e.buttons === 1)
                              selectRange(old => (old ? [old[0], old[1], row, j] : null));
                          }}
                        >
                          {x == null ? "—" : typeof x === "number" && !q.full ? Number(x.toPrecision(7)) : String(x)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
                {below > 0 && <tr aria-hidden="true" style={{ height: below }} />}
              </tbody>
            </table>
          </div>
          <div className="sc-row">
            <button
              aria-label={t("a11y.previousPage")}
              title={t("a11y.previousPage")}
              disabled={!page.offset}
              onClick={() => jump(Math.max(0, page.offset - 200))}
            >
              ←
            </button>
            {page.offset + 1}–{page.offset + page.rows.length} / {page.total} · Σ {d.rowCount}
            <button
              aria-label={t("a11y.nextPage")}
              title={t("a11y.nextPage")}
              disabled={page.offset + page.rows.length >= page.total}
              onClick={() => jump(page.offset + page.rows.length)}
            >
              →
            </button>
            <input
              placeholder="#"
              type="number"
              onKeyDown={e => {
                if (e.key === "Enter") void go(+e.currentTarget.value);
              }}
            />
            {bounds && (
              <span>
                {bounds[1] - bounds[0] + 1} × {bounds[3] - bounds[2] + 1}
              </span>
            )}
            <button disabled={!range} onClick={copySelection}>
              ⧉ TSV
            </button>
          </div>
        </>
      )}
      {statistics && (
        <div className="sc-scroll">
          <table aria-label={t("data.statistics")}>
            <thead>
              <tr>
                <th>{t("data.statVariable")}</th>
                {[
                  "N",
                  "n",
                  t("data.statMissing"),
                  "min",
                  "Q1",
                  t("data.statMedian"),
                  "Q3",
                  "max",
                  t("data.statMean"),
                  "s",
                  "σ",
                ].map(k => (
                  <th key={k}>{k}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {nums
                .filter(c => statistics[c.id])
                .map(c => (
                  <tr key={c.id}>
                    <td>
                      {c.label} {c.unit}
                    </td>
                    {["N", "n", "missing", "min", "Q1", "median", "Q3", "max", "mean", "s", "sigma"].map(k => {
                      const x = statistics[c.id][k];
                      return (
                        <td key={k} title={String(x ?? "—")}>
                          {x == null ? "—" : Number(x.toPrecision(9))}
                        </td>
                      );
                    })}
                  </tr>
                ))}
            </tbody>
          </table>
        </div>
      )}
      {nums.length > 0 && axes && (
        <>
          <div className="sc-row">
            {choose("x", "X")}
            {choose("y", "Y")}
            {choose("sigma", "±σ", true)}
            <button disabled={state.busy} onClick={() => call("plot.query", { ...axes, ys: lines })}>
              {t("data.buildPlot")}
            </button>
          </div>
          <details>
            <summary>{t("data.seriesAndIntervals")}</summary>
            {nums
              .filter(c => c.id !== q.y)
              .map(c => (
                <label key={c.id}>
                  <input
                    type="checkbox"
                    checked={q.more?.includes(c.id) || false}
                    onChange={() =>
                      set({
                        more: q.more?.includes(c.id) ? q.more.filter(k => k !== c.id) : [...(q.more || []), c.id],
                      })
                    }
                  />
                  {c.label}
                </label>
              ))}
            {choose("low", t("data.lowerBound"), true)}
            {choose("high", t("data.upperBound"), true)}
            <label>
              <input type="checkbox" checked={!!q.original} onChange={() => set({ original: !q.original })} />
              {t("data.rowOrder")}
            </label>
          </details>
          {plot && (
            <Plot
              identity={key + "plot"}
              t={t}
              source={body}
              exportRows={exportRows}
              onRange={xRange => {
                if (xRange || plot.ranged) void call("plot.query", { ...axes, xRange, ys: lines });
              }}
              nearest={plot.rows.length < plot.total ? nearest : null}
              go={(j, id) => go(Number(id ?? plot.rows[j][0]))}
              data={{
                title: d.label,
                total: plot.total,
                xAxis: axis(axes.x),
                yAxis: axis(axes.y),
                series: lines.map((k, i) => ({
                  id: k,
                  label: axis(k).label,
                  x: samples(plot.rows, 1),
                  y: samples(plot.rows, i + 2),
                  yErr: q.sigma ? samples(plot.rows, plot.fields.indexOf(q.sigma) + 1) : null,
                  yLow: q.low ? samples(plot.rows, plot.fields.indexOf(q.low) + 1) : null,
                  yHigh: q.high ? samples(plot.rows, plot.fields.indexOf(q.high) + 1) : null,
                })),
              }}
            />
          )}
          <details>
            <summary>{t("data.runCalibration")}</summary>
            <div className="sc-row">
              <select
                aria-label={t("data.calibrationModel")}
                value={q.model}
                onChange={e => set({ model: optionOf(MODELS, e.target.value) })}
              >
                {MODELS.map((k, i) => (
                  <option value={k} key={k}>
                    {["ax + b", "ax² + bx + c", "axᵇ", "a exp(bx)"][i]}
                  </option>
                ))}
              </select>
              <button disabled={state.busy} onClick={() => call("calibration.preview", axes)}>
                {t("data.previewSelection")}
              </button>
              {selection && (
                <>
                  <span>
                    {t("data.calibrationCounts", {
                      valid: selection.valid,
                      total: selection.total,
                      excluded: selection.excluded,
                    })}
                  </span>
                  <button
                    className="primary"
                    disabled={state.busy}
                    onClick={() => call("science.calibration.run", axes, ({ attemptId }) => onOpen(attemptId))}
                  >
                    {t("data.runFit")}
                  </button>
                </>
              )}
            </div>
          </details>
        </>
      )}
      <details>
        <summary>{t("data.exportCsv")}</summary>
        <select aria-label={t("data.csvRows")} value={scope} onChange={e => setScope(e.target.value)}>
          <option value="all">{t("data.csvAllRows")}</option>
          <option value="filter">{t("data.csvCurrentFilter")}</option>
          <option value="cells" disabled={!bounds}>
            {t("data.csvSelection")}
          </option>
          <option value="x">{t("data.csvXInterval")}</option>
        </select>
        {scope === "x" && (
          <div className="sc-row">
            <input aria-label={t("data.csvXMin")} type="number" value={xmin} onChange={e => setMin(e.target.value)} />
            <input aria-label={t("data.csvXMax")} type="number" value={xmax} onChange={e => setMax(e.target.value)} />
          </div>
        )}
        {(["safe", "bom"] as const).map((k, i) => (
          <label key={k}>
            <input type="checkbox" checked={q[k] ?? k === "safe"} onChange={e => set({ [k]: e.target.checked })} />
            {[t("data.csvSafe"), "BOM"][i]}
          </label>
        ))}
        <select aria-label={t("data.csvSeparator")} onChange={e => set({ sep: e.target.value })}>
          <option>,</option>
          <option>;</option>
        </select>
        <button onClick={() => exportRows(true)}>{t("data.rawFile")}</button>
        <button onClick={() => exportRows()}>↓ CSV</button>
      </details>
      {state.busy && <button onClick={() => operation.cancel()}>… {t("common.cancelOperation")}</button>}
      {state.error}
    </Frame>
  );
}

type ObservationPlotProps = {
  data: PlotData;
  /** The table that the figure was drawn from. */
  observations: { artifactId: string; digest: string };
  rpc: Send;
  source: PlotSource & { attemptId: string };
  t: Translate;
  identity: string;
  exportRows: () => Promise<void>;
};
function ObservationPlot({ data, observations, rpc, source, t, ...props }: ObservationPlotProps) {
  const [slice, display] = useState<PlotData | null>(null);
  const [error, fail] = useState("");
  const epoch = useRef(0);
  const fields = data.series.map(s => (s.id === "data" ? "y" : s.id));
  const query = {
    source: { attemptId: source.attemptId, artifactId: observations.artifactId, digest: observations.digest },
    x: "x",
    y: fields[0],
    ys: fields,
    sigma: data.series[0].yErr ? "sigma" : undefined,
  };
  useEffect(
    () => () => {
      epoch.current++;
    },
    [],
  );
  const range = async (xRange?: Range) => {
    const seq = ++epoch.current;
    fail("");
    if (!xRange) {
      display(null);
      return;
    }
    try {
      const { rows, total } = await rpc("plot.query", { ...query, xRange });
      if (seq !== epoch.current) return;
      if (!rows.length) {
        fail(t("data.noObservations"));
        return;
      }
      display({
        ...data,
        total,
        series: data.series.map((s, i) => ({
          ...s,
          x: samples(rows, 1),
          y: samples(rows, i + 2),
          yErr: s.yErr ? samples(rows, rows[0].length - 1) : undefined,
        })),
      });
    } catch (e) {
      if (seq === epoch.current) fail(errorText(t, e));
    }
  };
  return (
    <>
      <Plot
        {...props}
        data={slice || data}
        t={t}
        source={source}
        onRange={range}
        nearest={(at, id) => rpc("plot.nearest", { ...query, at, pickY: id === "data" ? "y" : id })}
      />
      {error && <div role="alert">{error}</div>}
    </>
  );
}

type EvidenceDataProps = {
  rpc: Send;
  pid: string;
  locale: Locale;
  ev: AttemptEvidence;
  onOpen: (attemptId: string) => void;
  /** Goes with an exported figure. */
  warning: string;
  /** Only this artifact, without the buttons for the others. */
  selected?: string;
  /** The one that is shown. `onSelect` gets the choice of the user. */
  initialId?: string;
  onSelect?: (artifactId: string) => void;
};
type ShownArtifact = Extract<TypedArtifactRef, { kind: "figure" | "table" }>;
const isShown = (a: TypedArtifactRef): a is ShownArtifact => a.kind === "figure" || a.kind === "table";
export function EvidenceData({
  rpc,
  pid,
  locale,
  ev,
  onOpen,
  warning,
  selected,
  initialId,
  onSelect,
}: EvidenceDataProps) {
  const t: Translate = (key, vars) => translate(locale, key, vars);
  const attemptId = ev.manifest.attempt.attemptId;
  const [exportError, setExportError] = useState("");
  const artifacts = ev.manifest.artifacts.filter(isShown);
  const [v, set] = useView<{ id?: string; original?: boolean; retry?: number }>(
    JSON.stringify(["artifact", pid, attemptId, ev.manifest.attempt.inputRevision]),
    {},
  );
  const a: ShownArtifact | undefined =
    artifacts.find(a => a.artifactId === (selected ?? initialId ?? v.id)) || artifacts[0];
  const seriesDigest = a?.kind === "figure" ? a.seriesDigest : undefined;
  const source = {
    projectId: pid,
    attemptId,
    artifactId: a?.artifactId ?? "",
    digest: (v.original ? a?.digest : seriesDigest || a?.digest) ?? "",
    warning,
  };
  /** A picture as text or with its address, or the data of a figure. */
  const [value, show] = useState<{ digest?: string; data?: string | ScientificPlotPayload; error?: string }>({});
  useEffect(() => {
    let ok = true;
    if (a?.kind === "figure") {
      const inline = ev.artifactPayloads[a.artifactId];
      const get: Promise<string | ScientificPlotPayload> =
        !v.original && seriesDigest
          ? artifact(rpc, source, t)
          : typeof inline === "string" && inline
            ? Promise.resolve(inline)
            : artifact(rpc, { ...source, mediaType: a.mediaType }, t, "content");
      get
        .then(data => {
          if (ok) show({ digest: source.digest, data });
        })
        .catch(e => {
          if (ok) show({ digest: source.digest, error: errorText(t, e) });
        });
    }
    return () => {
      ok = false;
    };
  }, [source.digest, v.retry]);
  if (!a) return null;
  // The host writes it with the result of a calibration.
  const report = ev.manifest.metadata?.report as CalibrationReport | undefined;
  const observations = artifacts.find(x => x.artifactId === a.metadata?.tableId);
  const total = typeof a.metadata?.total === "number" ? a.metadata.total : undefined;
  const exportFull = async () => {
    if (!observations) return;
    try {
      if (!desktop()?.saveDataset) throw Error(t("data.exportTableNeedsDesktop"));
      await saveDataset(pid, {
        source: { attemptId, artifactId: observations.artifactId, digest: observations.digest },
        safe: true,
      });
      setExportError("");
    } catch (e) {
      setExportError(dataError(t, e));
    }
  };
  return (
    <section className="sci" data-testid="evidence-figure">
      <div className="sc-row">
        {!selected &&
          artifacts.map(x => (
            <button
              data-sci={x.kind}
              key={x.artifactId}
              aria-pressed={a === x && !v.original}
              onClick={() => {
                set({ id: x.artifactId, original: false });
                onSelect?.(x.artifactId);
              }}
            >
              {x.kind === "figure" ? "∿" : "▦"} {x.label}
            </button>
          ))}
        {seriesDigest && <button onClick={() => set({ original: true })}>SVG</button>}
      </div>
      {a.kind === "table" ? (
        <Table key={a.digest} {...{ source, pid, rpc, t, onOpen }} d={a} />
      ) : value.digest !== source.digest ? (
        "…"
      ) : value.error ? (
        <button onClick={() => set({ retry: Date.now() })}>{value.error} ↻</button>
      ) : typeof value.data === "string" ? (
        <img
          alt={a.label}
          src={
            a.mediaType !== "image/svg+xml"
              ? value.data
              : "data:image/svg+xml;charset=utf-8," + encodeURIComponent(value.data)
          }
        />
      ) : !value.data ? null : observations && total !== undefined && total > 2000 ? (
        <ObservationPlot
          rpc={rpc}
          observations={observations}
          exportRows={exportFull}
          key={source.digest}
          data={{ ...value.data, total }}
          identity={JSON.stringify(source)}
          {...{ source, t }}
        />
      ) : (
        <Plot
          exportRows={observations ? exportFull : undefined}
          key={source.digest}
          data={{ ...value.data, total }}
          identity={JSON.stringify(source)}
          {...{ source, t }}
        />
      )}
      {exportError && <div role="alert">{exportError}</div>}
      {report && (
        <details>
          <summary>
            RMSE {report.rmse.toPrecision(5)} · R² {report.r2?.toPrecision(5)} · χ²ν{" "}
            {report.reducedChi2?.toPrecision(5) ?? "—"}
          </summary>
          <div className="sc-scroll">
            <table>
              <thead>
                <tr>
                  <th>{t("data.fitParameter")}</th>
                  <th>{t("data.fitEstimate")}</th>
                  <th>u</th>
                </tr>
              </thead>
              <tbody>
                {ev.manifest.artifacts
                  .filter(x => x.kind === "quantity")
                  .map(x => (
                    <tr key={x.artifactId}>
                      <td>
                        {x.label} [{x.unit}]
                      </td>
                      <td>{x.value}</td>
                      <td>{x.uncertaintyGUM}</td>
                    </tr>
                  ))}
              </tbody>
            </table>
          </div>
          <p>
            n = {report.n} · ν = {report.dof} · χ² = {report.chi2 ?? "—"} · {report.algorithm}
          </p>
          <details>
            <summary>{t("data.fitDiagnostics")}</summary>
            <pre>{JSON.stringify(report, null, 2)}</pre>
          </details>
        </details>
      )}
    </section>
  );
}
