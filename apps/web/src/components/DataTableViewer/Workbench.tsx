import { OpenData } from "../ScientificWorkspace.tsx";
import { translate, type Translate } from "../../i18n/index.ts";
import React, { useEffect, useState, useRef } from "react";
import { exportErrorText } from "../../lib/exportError.ts";
import { NamedOperation } from "../../lib/namedOperation.ts";
import { initialScienceView, registerScienceView } from "../../lib/scientificSelection.ts";
import { Plot, Frame, useView } from "../ScientificPlot/Plot.tsx";
import { scientificPlotSchema } from "../../../../../packages/contracts/src/browser.ts";
const desktop = () => (window as any).adeptDesktop;
/** The user can act on a data file that is not linked, so that failure is translated. */
const errorText = (e, t: Translate): string =>
  e.failure?.code === "EXTERNAL_DATA_MISSING" ? t("data.externalMissing") : e.message;
export async function artifact(rpc, s, t: Translate, part = "series") {
  const chunks: Uint8Array[] = [];
  let offset = 0,
    length;
  do {
    const res = await rpc("graph.artifact.get", {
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
    length = Math.min(8 * 1024 * 1024, res.totalBytes - offset);
  } while (offset !== null);
  if (part === "content" && ["image/png", "image/jpeg", "image/webp"].includes(s.mediaType))
    return new Promise<string>((resolve, reject) => {
      const f = new FileReader();
      f.onload = () => resolve(String(f.result));
      f.onerror = () => reject(f.error);
      f.readAsDataURL(new Blob(chunks as BlobPart[], { type: s.mediaType }));
    });
  const raw = await new Blob(chunks as BlobPart[]).text();
  return part === "series" ? scientificPlotSchema.parse(JSON.parse(raw)) : raw;
}
function Importer({ rpc, t, pid, done, prior }: { t: Translate; [prop: string]: any }) {
  const [s, change] = useState<any>({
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
  const set = p => change(a => ({ ...a, ...p }));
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
        let chosen;
        if (desktop()?.pickDataset) chosen = await desktop().pickDataset(pid);
        else {
          if (!s.file) throw Error(t("data.selectFile"));
          chosen = await rpc("dataset.import.begin", {});
          chosen.name = s.file.name;
          set({ token: chosen.token });
          for (let offset = 0; offset < s.file.size; offset += 1048576) {
            if (stopped.current) {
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
        const format = chosen.name.split(".").pop().toLowerCase();
        set({
          token: chosen.token,
          label: chosen.name,
          format,
          separator: format === "tsv" ? "\t" : ",",
          step: 1,
        });
      } else if (s.step === 1) {
        const res = await rpc("dataset.import.preview", { token: s.token, options: opts });
        set({ ...res, step: 2 });
      } else if (s.step === 2) set({ step: 3 });
      else {
        const row = await rpc("dataset.import.commit", {
          options: opts,
          token: s.token,
          label: s.label,
          origin: s.origin,
          author: s.author,
          method: s.method,
          license: s.license,
          columns: s.columns,
          packaged: s.packaged,
          datasetId: prior?.datasetId,
          expectedRevision: prior?.revision,
        });
        if (!stopped.current) done(row);
      }
    } catch (e) {
      set({ error: e.message });
    } finally {
      set({ busy: false });
    }
  }
  const entry = (k, l) => (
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
          <input type="file" accept=".csv,.tsv,.json" onChange={e => set({ file: e.target.files[0] })} />
        ))}
      {s.step === 1 && (
        <div className="sc-row">
          {s.label}
          {[
            { k: "format", name: t("data.format"), vals: ["csv", "tsv", "json"] },
            { k: "separator", name: t("data.separator"), vals: [",", ";", "\t"] },
            { k: "encoding", name: t("data.encoding"), vals: ["utf8", "cp1251"] },
            { k: "decimal", name: t("data.decimal"), vals: [".", ","] },
          ].map(({ k, name, vals }) => (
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
              {s.columns.map((c, i) => {
                const update = patch =>
                  set({ columns: s.columns.map((col, j) => (i === j ? { ...c, ...patch } : col)) });
                return (
                  <tr key={i}>
                    <td>{c.label}</td>
                    <td>
                      <select
                        aria-label={t("data.columnType")}
                        value={c.type}
                        onChange={e => update({ type: e.target.value })}
                      >
                        <option value="number">{t("data.typeNumber")}</option>
                        <option value="integer">{t("data.typeInteger")}</option>
                        <option value="boolean">{t("data.typeBoolean")}</option>
                        <option value="string">{t("data.typeString")}</option>
                        <option value="datetime">{t("data.typeDatetime")}</option>
                      </select>
                    </td>
                    <td>
                      {["unit", "semanticId"].map(k => (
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
              {s.rows.map((r, i) => (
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

export function Catalog({ client, pid, locale, trigger, onOpen }: any) {
  const t: Translate = (key, vars) => translate(locale, key, vars);
  const rpc = (method, params = {}) =>
    client.request(method, params, { projectId: pid, requestId: crypto.randomUUID() });
  const [list, show] = useState([]),
    [active, select] = useState<any>(null),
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
    const source = initialScienceView(catalogKey);
    let valid = true;
    if (source)
      rpc("dataset.get", { source })
        .then(d => {
          if (valid) select(d);
        })
        .catch(e => {
          if (valid) fail(e.message);
        });
    return () => {
      valid = false;
    };
  }, [catalogKey]);
  const [adding, add] = useState<any>(false);
  const [versions, setVersions] = useState<any[]>([]);
  const [verified, setVerified] = useState("");
  const [activity, setActivity] = useState<any>(null);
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
          if (current) fail(e.message);
        });
    return () => {
      current = false;
    };
  }, [active]);
  useEffect(() => {
    let current = true,
      timer;
    async function poll() {
      try {
        const job = await rpc("data.operation.get");
        if (current) setActivity(job.state === "running" ? job : null);
      } catch {
      } finally {
        if (current) timer = setTimeout(poll, 1000);
      }
    }
    poll();
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [pid]);

  function refresh() {
    rpc("dataset.list")
      .then(show)
      .catch(e => fail(e.message));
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
          onChange={e => select(list.find(d => d.datasetId === e.target.value))}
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
                onChange={e => select(versions.find(d => d.revision === Number(e.target.value)))}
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
                    fail(errorText(e, t));
                  })
              }
            >
              {verified === active.digest ? "✓ " : ""}SHA-256
            </button>
            {!active.packaged && desktop()?.saveDataset && (
              <button
                onClick={() =>
                  desktop()
                    .saveDataset(pid, {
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
                    // Through Electron only the message arrives, with a text of its own before it.
                    .catch(e => fail(/Cannot relink/.test(e.message) ? t("data.relinkOtherFile") : e.message))
                }
              >
                {t("data.relink")}
              </button>
            )}
            <OpenData d={active} />
            <button onClick={() => add(list.find(d => d.datasetId === active.datasetId))}>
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
export function Table({ d, source, t, rpc, pid, onOpen }: { t: Translate; [prop: string]: any }) {
  const cols = d.columns,
    nums = cols.filter(c => ["number", "integer"].includes(c.type));
  const key = pid + JSON.stringify(source);
  const [q, set] = useView(key, {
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
  const restorePlot = useRef(initialScienceView(plotKey));
  const [state, update] = useState<any>({}),
    seq = useRef(0);
  const [operation] = useState(() => new NamedOperation());
  const patch = part => update(v => ({ ...v, ...part }));
  const body = { ...q, source };
  const scroller = useRef<HTMLDivElement>(null);
  const scrollTimer = useRef<any>(null);
  const dragging = useRef(false);
  const [range, selectRange] = useState<number[] | null>(null);
  const [scope, setScope] = useState("all");
  const [xmin, setMin] = useState(""),
    [xmax, setMax] = useState("");
  const bounds = range && [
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
  const initialRow = useRef(initialScienceView("row:" + key) ?? (Number(localStorage.getItem("row:" + key)) || 0));
  const anchorRow = useRef(initialRow.current);
  React.useLayoutEffect(() => registerScienceView("row:" + key, () => anchorRow.current), [key]);
  const programmatic = useRef<number | null>(initialRow.current);
  const viewport = useRef(0);
  function jump(index: number) {
    programmatic.current = index;
    void call("table.query", { offset: Math.max(0, index - 40) });
  }
  function seek(e: React.UIEvent<HTMLDivElement>) {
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
    } catch {}
    clearTimeout(scrollTimer.current);
    if ((index < from + 10 && from > 0) || (index + Math.ceil(el.clientHeight / 32) + 10 >= to && to < page.total)) {
      scrollTimer.current = setTimeout(() => {
        if (!state.busy) jump(index);
      }, 80);
    }
  }
  const selected = cols.filter(c => !q.hidden.includes(c.id));
  async function call(method, extra = {}) {
    const token = ++seq.current;
    patch({ busy: true, error: "" });
    try {
      const value = await operation.run(rpc, method, { ...body, ...extra });
      if (token === seq.current) {
        patch({ [method]: value });
        if (method === "science.calibration.run") onOpen(value.attemptId);
      }
    } catch (e) {
      if (token === seq.current) patch({ error: errorText(e, t) });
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
      await call("table.query", { offset: Math.max(0, index - 40) });
      if (restorePlot.current) {
        restorePlot.current = false;
        await call("plot.query", { ys: [q.y, ...(q.more || [])] });
      }
    }, 80);
    return () => {
      clearTimeout(timer);
      seq.current++;
    };
  }, [JSON.stringify(q)]);
  const page = state["table.query"],
    plot = state["plot.query"];
  React.useLayoutEffect(() => registerScienceView(plotKey, () => !!plot), [plotKey, plot]);
  const choose = (k, l, optional = false) => (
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
  const axis = k => {
    const c = cols.find(c => c.id === k);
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
  const go = rowId => {
    programmatic.current = null;
    return call("table.query", { rowId });
  };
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
      patch({ error: e.message });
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
      await desktop().saveDataset(pid, {
        ...(scope === "all" || rawBytes ? { source } : body),
        ...(scope === "cells" && bounds ? { rowRange: bounds.slice(0, 2) } : {}),
        ...(scope === "x" ? { xRange: [Number(xmin), Number(xmax)] } : {}),
        rawBytes: rawBytes === true,
        columns: (scope === "cells" ? rangeCols : selected).map(c => c.id),
        safe: q.safe !== false,
        bom: !!q.bom,
        separator: q.sep || ",",
      });
      patch({ error: "" });
    } catch (e) {
      patch({ error: exportErrorText(t, e) });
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
        <button disabled={state.busy} onClick={() => call("table.statistics")}>
          {t("data.statistics")}
        </button>
      </div>
      {q.filters.map((f, i) => {
        const updateF = val => set({ offset: 0, filters: q.filters.map((x, j) => (i === j ? { ...x, ...val } : x)) });
        return (
          <div className="sc-row" key={i}>
            <select aria-label={t("data.filterColumn")} value={f.id} onChange={e => updateF({ id: e.target.value })}>
              {cols.map(c => (
                <option key={c.id} value={c.id}>
                  {c.label}
                </option>
              ))}
            </select>
            <select aria-label={t("data.filterOperator")} value={f.op} onChange={e => updateF({ op: e.target.value })}>
              {["=", "!=", ">", ">=", "<", "<=", "null", "present"].map(x => (
                <option key={x} value={x}>
                  {x === "null" ? t("data.opNull") : x === "present" ? t("data.opPresent") : x}
                </option>
              ))}
            </select>
            <input
              aria-label={t("data.filterValue")}
              value={f.value}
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
                  <tr key={r[0]} aria-rowindex={page.offset + i + 2}>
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
                if (e.key === "Enter") go(+e.currentTarget.value);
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
      {state["table.statistics"] && (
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
                .filter(c => state["table.statistics"][c.id])
                .map(c => (
                  <tr key={c.id}>
                    <td>
                      {c.label} {c.unit}
                    </td>
                    {["N", "n", "missing", "min", "Q1", "median", "Q3", "max", "mean", "s", "sigma"].map(k => {
                      const x = state["table.statistics"][c.id][k];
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
      {nums.length > 0 && (
        <>
          <div className="sc-row">
            {choose("x", "X")}
            {choose("y", "Y")}
            {choose("sigma", "±σ", true)}
            <button disabled={state.busy} onClick={() => call("plot.query", { ys: [q.y, ...(q.more || [])] })}>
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
                if (xRange || plot.ranged) call("plot.query", { xRange, ys: [q.y, ...(q.more || [])] });
              }}
              nearest={
                plot.rows.length < plot.total
                  ? (at, pickY, location) =>
                      rpc("plot.nearest", { ...body, ...location, at, pickY, ys: [q.y, ...(q.more || [])] })
                  : null
              }
              go={(j, id) => go(id ?? plot.rows[j][0])}
              data={{
                title: d.label,
                total: plot.total,
                xAxis: axis(q.x),
                yAxis: axis(q.y),
                series: [q.y, ...(q.more || [])].map((k, i) => ({
                  id: k,
                  label: axis(k).label,
                  x: plot.rows.map(r => r[1]),
                  y: plot.rows.map(r => r[i + 2]),
                  yErr: q.sigma ? plot.rows.map(r => r[plot.fields.indexOf(q.sigma) + 1]) : null,
                  yLow: q.low ? plot.rows.map(r => r[plot.fields.indexOf(q.low) + 1]) : null,
                  yHigh: q.high ? plot.rows.map(r => r[plot.fields.indexOf(q.high) + 1]) : null,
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
                onChange={e => set({ model: e.target.value })}
              >
                {["linear", "quadratic", "power", "exponential"].map((k, i) => (
                  <option value={k} key={k}>
                    {["ax + b", "ax² + bx + c", "axᵇ", "a exp(bx)"][i]}
                  </option>
                ))}
              </select>
              <button disabled={state.busy} onClick={() => call("calibration.preview")}>
                {t("data.previewSelection")}
              </button>
              {state["calibration.preview"] && (
                <>
                  <span>
                    {t("data.calibrationCounts", {
                      valid: state["calibration.preview"].valid,
                      total: state["calibration.preview"].total,
                      excluded: state["calibration.preview"].excluded,
                    })}
                  </span>
                  <button className="primary" disabled={state.busy} onClick={() => call("science.calibration.run")}>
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
        {["safe", "bom"].map((k, i) => (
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

function ObservationPlot({ data, observations, rpc, source, t, ...props }: { t: Translate; [prop: string]: any }) {
  const [slice, display] = useState<any>(null);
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
  const range = async xRange => {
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
          x: rows.map(r => r[1]),
          y: rows.map(r => r[i + 2]),
          yErr: s.yErr ? rows.map(r => r.at(-1)) : undefined,
        })),
      });
    } catch (e) {
      if (seq === epoch.current) fail(e.message);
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

export function EvidenceData({ client, pid, locale, ev, onOpen, warning, selected, initialId, onSelect }: any) {
  const t: Translate = (key, vars) => translate(locale, key, vars);
  const attemptId = ev.manifest.attempt.attemptId;
  const rpc = (method, params = {}) =>
    client.request(method, params, { projectId: pid, requestId: crypto.randomUUID() });
  const [exportError, setExportError] = useState("");
  const artifacts = ev.manifest.artifacts.filter(a => ["figure", "table"].includes(a.kind));
  const [v, set] = useView(JSON.stringify(["artifact", pid, attemptId, ev.manifest.attempt.inputRevision]), {});
  const a = artifacts.find(a => a.artifactId === (selected ?? initialId ?? v.id)) || artifacts[0];
  const source = {
    projectId: pid,
    attemptId,
    artifactId: a?.artifactId,
    digest: v.original ? a?.digest : a?.seriesDigest || a?.digest,
    warning,
  };
  const [value, show] = useState<any>({});
  useEffect(() => {
    let ok = true;
    if (a?.kind === "figure") {
      const original = v.original || !a.seriesDigest;
      const inline = ev.artifactPayloads[a.artifactId];
      const get =
        original && inline
          ? Promise.resolve(inline)
          : artifact(rpc, { ...source, mediaType: a.mediaType }, t, original ? "content" : "series");
      get
        .then(data => {
          if (ok) show({ digest: source.digest, data });
        })
        .catch(e => {
          if (ok) show({ digest: source.digest, error: e.message });
        });
    }
    return () => {
      ok = false;
    };
  }, [source.digest, v.retry]);
  if (!a) return null;
  const report = ev.manifest.metadata?.report;
  const observations = artifacts.find(x => x.artifactId === a.metadata?.tableId);
  const Chart = observations && a.metadata?.total > 2000 ? ObservationPlot : Plot;
  const exportFull = async () => {
    try {
      if (!desktop()?.saveDataset) throw Error(t("data.exportTableNeedsDesktop"));
      await desktop().saveDataset(pid, {
        source: { attemptId, artifactId: observations.artifactId, digest: observations.digest },
        safe: true,
      });
      setExportError("");
    } catch (e) {
      setExportError(exportErrorText(t, e));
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
        {a.seriesDigest && <button onClick={() => set({ original: true })}>SVG</button>}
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
      ) : (
        <Chart
          rpc={rpc}
          observations={observations}
          exportRows={observations ? exportFull : undefined}
          key={source.digest}
          data={{ ...value.data, total: a.metadata?.total }}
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
