import { NotebookBatch } from "./NotebookBatchRunner.tsx";
import { Preview } from "./MarkdownPreview.tsx";
import { Plot } from "./ScientificPlot/Plot.tsx";
import { useTranslate } from "../hooks/useTranslate.ts";
import { createPortal } from "react-dom";
import React from "react";
import type { Send } from "../lib/dispatcher.ts";
import {
  insertParameter,
  editNotebook,
  notebookChunk,
  type NotebookVersion,
  inspectNotebook,
} from "../../../../packages/contracts/src/browser.ts";
import type { Locale } from "../i18n/index.ts";

const previewLimit = 16 * 1024 * 1024;

async function sha(bytes: Uint8Array<ArrayBuffer>) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), v => v.toString(16).padStart(2, "0")).join("");
}
function encode(bytes: Uint8Array) {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}
export function NotebookInspection({
  trace,
  visible = true,
  locale,
  rpc,
  projectId,
}: {
  trace: HTMLDivElement | null;
  visible?: boolean;
  projectId: string | null;
  locale: Locale;
  rpc?: Send;
}) {
  const t = useTranslate(locale);
  const [view, setView] = React.useState<{
    saved?: NotebookVersion;
    name: string;
    book: ReturnType<typeof inspectNotebook>;
  }>();
  const [error, setError] = React.useState<"notebook.invalid" | "notebook.size" | "notebook.failure">();
  const [visiblePlot, showPlot] = React.useState<string>();
  const [position, setPosition] = React.useState(0);
  const request = React.useRef(0);
  const mounted = React.useRef(true);
  const restored = React.useRef(false);
  const fileInput = React.useRef<HTMLInputElement>(null);
  const [history, list] = React.useState<NotebookVersion[]>([]);
  const [busy, wait] = React.useState(false);
  const [editing, edit] = React.useState<string>();
  const [dirty, mark] = React.useState(false);
  const online = !!rpc;
  const storage = "adept.notebook.cursor:" + projectId;
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  React.useEffect(() => {
    if (!projectId || !view?.saved || dirty) return;
    try {
      localStorage.setItem(storage, JSON.stringify({ eventId: view.saved.eventId, position }));
    } catch {
      /* Navigation preferences are optional. */
    }
  }, [projectId, view?.saved, position, dirty]);
  React.useEffect(() => {
    if (!visible) return;
    let active = true;
    const current = request.current;
    void rpc?.("notebook.history").then(
      rows => {
        if (active && mounted.current && request.current === current) {
          list(rows);
          if (restored.current || current !== 0 || !projectId) return;
          restored.current = true;
          try {
            const cursor = JSON.parse(localStorage.getItem(storage) ?? "null");
            const saved = rows.find(r => r.eventId === cursor?.eventId);
            if (saved)
              void load(
                saved,
                Number.isSafeInteger(cursor.position) && cursor.position >= 0 && cursor.position < saved.cells
                  ? cursor.position
                  : 0,
              );
          } catch {
            /* Ignore damaged cursor settings. */
          }
        }
      },
      () => {
        if (active && mounted.current) setError("notebook.failure");
      },
    );
    return () => {
      active = false;
    };
  }, [online, visible]);
  function create() {
    ++request.current;
    setView({
      name: "Notebook.ipynb",
      book: inspectNotebook(
        new TextEncoder().encode(JSON.stringify({ nbformat: 4, nbformat_minor: 5, cells: [], metadata: {} })),
      ),
    });
    setPosition(0);
    mark(true);
    setError(undefined);
  }
  function change(kind?: "code" | "raw" | "markdown") {
    if (!view) return;
    const bytes = editNotebook(
      view.book.exportOriginal(),
      editing === undefined ? new Map() : new Map([[position, editing]]),
      kind ? [{ kind, id: crypto.randomUUID(), source: "" }] : [],
    );
    if (bytes.length > previewLimit) {
      setError("notebook.size");
      return;
    }
    if (kind) setPosition(view.book.cells.length);
    edit(kind ? "" : undefined);
    mark(true);
    setError(undefined);
    setView({ ...view, book: inspectNotebook(bytes) });
  }
  async function load(row: NotebookVersion, index = 0) {
    if (!rpc) return;
    const current = ++request.current;
    wait(true);
    setError(undefined);
    try {
      const bytes = new Uint8Array(row.size);
      for (let offset = 0; offset < row.size; offset += notebookChunk) {
        const chunk = atob(await rpc("notebook.read", { eventId: row.eventId, offset }));
        if (!mounted.current || current !== request.current) return;
        bytes.set(
          Uint8Array.from(chunk, c => c.charCodeAt(0)),
          offset,
        );
      }
      if ((await sha(bytes)) !== row.digest) throw Error();
      if (!mounted.current || current !== request.current) return;
      setView({ name: row.name, book: inspectNotebook(bytes), saved: row });
      setPosition(index);
      mark(false);
    } catch {
      if (mounted.current && current === request.current) setError("notebook.failure");
    } finally {
      if (mounted.current && current === request.current) wait(false);
    }
  }
  async function save(copy = false) {
    if (!rpc || !view) return;
    const current = ++request.current;
    wait(true);
    setError(undefined);
    const uploadId = crypto.randomUUID();
    try {
      const bytes = view.book.exportOriginal();
      for (let offset = 0; offset < bytes.length; offset += notebookChunk) {
        await rpc("notebook.upload", {
          uploadId,
          offset,
          base64: encode(bytes.subarray(offset, offset + notebookChunk)),
        });
        if (!mounted.current || current !== request.current) {
          await rpc("notebook.discard", { uploadId }).catch(() => {});
          return;
        }
      }
      const saved = await rpc("notebook.save", {
        uploadId,
        requestId: crypto.randomUUID(),
        name: view.name,
        notebookId: copy ? crypto.randomUUID() : (view.saved?.notebookId ?? crypto.randomUUID()),
        previous: copy ? null : (view.saved?.eventId ?? null),
        digest: await sha(bytes),
        size: bytes.length,
      });
      if (!mounted.current || current !== request.current) return;
      setView({ ...view, saved });
      mark(false);
      list(rows => [saved, ...rows]);
    } catch {
      await rpc("notebook.discard", { uploadId }).catch(() => {});
      if (mounted.current && current === request.current) {
        setError("notebook.failure");
        void rpc("notebook.history").then(
          rows => {
            if (mounted.current && current === request.current) list(rows);
          },
          () => {},
        );
      }
    } finally {
      if (mounted.current && current === request.current) wait(false);
    }
  }
  async function open(file: File) {
    const current = ++request.current;
    setError(undefined);
    setView(undefined);
    mark(false);
    setPosition(0);
    if (file.size > previewLimit) {
      setError("notebook.size");
      return;
    }
    try {
      const bytes = await file.arrayBuffer();
      if (mounted.current && current === request.current)
        setView({ name: file.name, book: inspectNotebook(new Uint8Array(bytes)) });
    } catch {
      if (mounted.current && current === request.current) setError("notebook.invalid");
    }
  }
  function download() {
    if (!view) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([view.book.exportOriginal()], { type: "application/octet-stream" }));
    link.download = view.name.replace(/\.ipynb$/i, "") + ".ipynb";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  const cell = view?.book.cells[position];
  return (
    <section className="attempt-card notebook-panel" data-testid={view ? "notebook-inspection" : "notebook-empty"}>
      {trace &&
        createPortal(
          <>
            <strong>{view?.name ?? t("inspector.notebookEmpty")}</strong>
            {view?.saved && (
              <small>
                {t("notebook.history")} · v{view.saved.revision} · {view.saved.eventId.slice(0, 8)}
                {dirty || editing !== undefined ? " *" : ""}
              </small>
            )}
            {view && (
              <strong>
                {t("notebook.cells")} · {view.book.cells.length}
              </strong>
            )}
            {view && view.book.cells.length > 0 && (
              <div className="notebook-trace-list">
                {view.book.cells.slice(Math.max(0, position - 12), position + 13).map((item, i) => {
                  const n = Math.max(0, position - 12) + i;
                  return (
                    <button
                      key={n}
                      disabled={editing !== undefined || busy}
                      aria-current={n === position ? "true" : undefined}
                      onClick={() => setPosition(n)}
                    >
                      {n + 1} ·{" "}
                      {item.kind === "code"
                        ? t("notebook.code")
                        : item.kind === "markdown"
                          ? t("notebook.markdown")
                          : item.kind === "raw"
                            ? t("notebook.raw")
                            : item.kind}
                      <span>{item.source.slice(0, 120).split("\n")[0]}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </>,
          trace,
        )}
      <strong>{view?.name ?? t("inspector.notebookEmpty")}</strong>
      {view?.book.cells.some(c => c.outputs.length > 0) && !view.saved?.capturedRunId && (
        <p className="muted">{t("notebook.static")}</p>
      )}
      <input
        hidden
        ref={fileInput}
        aria-label={t("notebook.open")}
        disabled={busy || dirty || editing !== undefined}
        type="file"
        accept=".ipynb"
        onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) void open(file);
        }}
      />
      <fieldset disabled={busy || editing !== undefined} className="notebook-actions">
        <button disabled={dirty} onClick={() => fileInput.current?.click()}>
          {t("notebook.open")}
        </button>
        <button disabled={dirty} onClick={create}>
          {t("notebook.new")}
        </button>
        {history.length > 0 && (
          <select
            disabled={dirty}
            style={{ maxWidth: "100%" }}
            data-testid="notebook-history"
            aria-label={t("notebook.history")}
            value={view?.saved?.eventId ?? ""}
            onChange={e => {
              const row = history.find(r => r.eventId === e.target.value);
              if (row) void load(row);
            }}
          >
            <option value="">{t("notebook.history")}</option>
            {history.map(r => (
              <option key={r.eventId} value={r.eventId}>
                {r.name} · {r.notebookId.slice(0, 6)} · v{r.revision}
              </option>
            ))}
          </select>
        )}
        {view && (
          <>
            <input
              aria-label={t("notebook.name")}
              style={{ maxWidth: "100%" }}
              value={view.name}
              onChange={e => {
                mark(true);
                setView({ ...view, name: e.target.value });
              }}
            />
            {rpc && (
              <button data-testid="notebook-save" disabled={!!view.saved && !dirty} onClick={() => void save()}>
                {t("notebook.save")}
                {dirty ? " *" : ""}
              </button>
            )}
            {rpc && view.saved && <button onClick={() => void save(true)}>{t("notebook.copy")}</button>}
            {dirty && (
              <button
                onClick={() => {
                  mark(false);
                  setView(undefined);
                  setError(undefined);
                }}
              >
                {t("notebook.discard")}
              </button>
            )}
            <div className="notebook-actions">
              {(["code", "markdown", "raw"] as const).map(kind => (
                <button key={kind} onClick={() => change(kind)}>
                  + {t(kind === "code" ? "notebook.code" : kind === "raw" ? "notebook.raw" : "notebook.markdown")}
                </button>
              ))}
            </div>
          </>
        )}
      </fieldset>
      {rpc && view?.saved && !dirty && editing === undefined && (
        <NotebookBatch
          trace={trace}
          visible={visible}
          projectId={projectId}
          onInsert={(after, widget) => {
            try {
              const bytes = insertParameter(view.book.exportOriginal(), after, widget, crypto.randomUUID());
              setView({ ...view, book: inspectNotebook(bytes) });
              setPosition(after + 1);
              mark(true);
            } catch {
              setError("notebook.failure");
            }
          }}
          onCapture={saved => list(rows => [saved, ...rows])}
          key={view.saved.eventId}
          rpc={rpc}
          locale={locale}
          notebookId={view.saved.notebookId}
          versionId={view.saved.eventId}
          positions={view.book.cells.filter(c => c.kind === "code").map(c => c.index)}
          current={position}
          onPosition={setPosition}
        />
      )}
      {error && <p role="alert">{t(error)}</p>}
      {view && (
        <>
          <button disabled={editing !== undefined} onClick={download}>
            {t(dirty ? "notebook.download" : "notebook.original")}
          </button>
          {cell ? (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <button
                  aria-label={t("notebook.prev")}
                  disabled={busy || editing !== undefined || position === 0}
                  data-testid="notebook-prev"
                  onClick={() => setPosition(position - 1)}
                >
                  ‹
                </button>
                <span>
                  {position + 1} / {view.book.cells.length} ·{" "}
                  {cell.kind === "code"
                    ? t("notebook.code")
                    : cell.kind === "markdown"
                      ? t("notebook.markdown")
                      : cell.kind === "raw"
                        ? t("notebook.raw")
                        : cell.kind}
                </span>
                <button
                  aria-label={t("notebook.next")}
                  disabled={busy || editing !== undefined || position + 1 === view.book.cells.length}
                  onClick={() => setPosition(position + 1)}
                >
                  ›
                </button>
              </div>
              {editing !== undefined ? (
                <>
                  <textarea
                    aria-label={t("notebook.edit")}
                    rows={8}
                    style={{ width: "100%", fontFamily: "monospace" }}
                    value={editing}
                    onChange={e => edit(e.target.value)}
                  />
                  <button onClick={() => change()}>{t("notebook.apply")}</button>
                  <button onClick={() => edit(undefined)}>{t("common.cancel")}</button>
                </>
              ) : (
                <>
                  {cell.kind === "markdown" && cell.source.length <= 65536 ? (
                    <div className="notebook-markdown" data-testid="notebook-markdown">
                      <Preview source={cell.source} />
                    </div>
                  ) : (
                    <pre style={{ overflow: "auto", maxHeight: "35vh" }}>{cell.source}</pre>
                  )}
                  {["raw", "code", "markdown"].includes(cell.kind) && (
                    <button disabled={busy} onClick={() => edit(cell.source)}>
                      {t("notebook.edit")}
                    </button>
                  )}
                </>
              )}
              {cell.outputs.length > 0 && (
                <>
                  <strong>{t("notebook.outputs")}</strong>
                  <pre style={{ overflow: "auto", maxHeight: "30vh" }}>
                    {cell.outputs
                      .map(
                        (value, index) =>
                          value ?? (cell.plots.some(p => p.position === index) ? "" : t("notebook.hidden")),
                      )
                      .join("\n")}
                  </pre>
                  {cell.plots.map(item => {
                    const { position: output, plot } = item;
                    const style = "style" in item && typeof item.style === "string" ? item.style : undefined;
                    const source = {
                      notebook: view.name,
                      versionId: dirty ? undefined : view.saved?.eventId,
                      digest: dirty ? undefined : view.saved?.digest,
                      runId: dirty ? undefined : view.saved?.capturedRunId,
                      cell: position,
                      output,
                      warning: t("notebook.static"),
                    };
                    const identity = JSON.stringify([
                      "notebook",
                      projectId,
                      view.saved?.eventId ?? request.current,
                      position,
                      output,
                    ]);
                    return (
                      <details
                        key={identity}
                        className="sci"
                        open={visiblePlot === identity}
                        onToggle={e => {
                          if (e.currentTarget.open) showPlot(identity);
                          else showPlot(old => (old === identity ? undefined : old));
                        }}
                      >
                        <summary>{plot.title}</summary>
                        {style && <p>{t("notebook.plotly")}</p>}
                        {visiblePlot === identity && (
                          <Plot initialStyle={style} data={plot} t={t} source={source} identity={identity} />
                        )}
                      </details>
                    );
                  })}
                </>
              )}
            </>
          ) : (
            <p>{t("notebook.empty")}</p>
          )}
        </>
      )}
    </section>
  );
}
