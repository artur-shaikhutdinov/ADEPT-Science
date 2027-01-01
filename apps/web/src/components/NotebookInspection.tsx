import type { KernelSession, NotebookRun, NotebookEnvironment } from "../../../../packages/contracts/src/browser.ts";
import { NotebookEnvironmentManager } from "./NotebookEnvironmentManager.tsx";
import { Preview } from "./MarkdownPreview.tsx";
import { Plot } from "./ScientificPlot/Plot.tsx";
import { useTranslate } from "../hooks/useTranslate.ts";
import { createPortal } from "react-dom";
import React from "react";
import type { Send } from "../lib/dispatcher.ts";
import {
  insertParameter,
  parameterSource,
  type WidgetControl,
  editNotebook,
  notebookChunk,
  type NotebookVersion,
  inspectNotebook,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";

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
  locale,
  rpc,
  projectId,
}: {
  trace: HTMLDivElement | null;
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
  const fileInput = React.useRef<HTMLInputElement>(null);
  const [history, list] = React.useState<NotebookVersion[]>([]);
  const [busy, wait] = React.useState(false);
  const [editing, edit] = React.useState<string>();
  const [dirty, mark] = React.useState(false);
  const online = !!rpc;
  const storage = "adept.notebook.cursor:" + projectId;
  React.useEffect(() => {
    if (!projectId || !view?.saved || dirty) return;
    try {
      localStorage.setItem(storage, JSON.stringify({ eventId: view.saved.eventId, position }));
    } catch {
      /* Navigation preferences are optional. */
    }
  }, [projectId, view?.saved, position, dirty]);
  React.useEffect(() => {
    let active = true;
    const current = request.current;
    void rpc?.("notebook.history").then(
      rows => {
        if (active && request.current === current) {
          list(rows);
          if (current !== 0 || !projectId) return;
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
        if (active) setError("notebook.failure");
      },
    );
    return () => {
      active = false;
    };
  }, [online]);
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
    ++request.current;
    wait(true);
    setError(undefined);
    try {
      const bytes = new Uint8Array(row.size);
      for (let offset = 0; offset < row.size; offset += notebookChunk) {
        const chunk = atob(await rpc("notebook.read", { eventId: row.eventId, offset }));
        bytes.set(
          Uint8Array.from(chunk, c => c.charCodeAt(0)),
          offset,
        );
      }
      if ((await sha(bytes)) !== row.digest) throw Error();
      setView({ name: row.name, book: inspectNotebook(bytes), saved: row });
      setPosition(index);
      mark(false);
    } catch {
      setError("notebook.failure");
    } finally {
      wait(false);
    }
  }
  async function save(copy = false) {
    if (!rpc || !view) return;
    ++request.current;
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
      setView({ ...view, saved });
      mark(false);
      list(rows => [saved, ...rows]);
    } catch {
      setError("notebook.failure");
      await rpc("notebook.discard", { uploadId }).catch(() => {});
    } finally {
      wait(false);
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
      if (current === request.current) setView({ name: file.name, book: inspectNotebook(new Uint8Array(bytes)) });
    } catch {
      if (current === request.current) setError("notebook.invalid");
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

function NotebookBatch({
  trace,
  notebookId,
  projectId,
  onPosition,
  onInsert,
  onCapture,
  rpc,
  locale,
  versionId,
  positions,
  current,
}: {
  projectId: string | null;
  trace: HTMLDivElement | null;
  rpc: Send;
  locale: Locale;
  notebookId: string;
  versionId: string;
  positions: number[];
  current: number;
  onPosition: (index: number) => void;
  onInsert: (after: number, w: WidgetControl) => void;
  onCapture: (saved: NotebookVersion) => void;
}) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const [inventory, inventoryOf] = React.useState<{ trusted: boolean; profiles: NotebookEnvironment[] }>();
  const [generation, refresh] = React.useState(0);
  const [targets, setTargets] = React.useState<{ id: string; label: string }[]>([]);
  const [replaces, selectTarget] = React.useState("");
  const [candidate, setCandidate] = React.useState<string>();
  const [snapshot, setSnapshot] = React.useState("");
  const [captured, setCaptured] = React.useState<NotebookVersion>();
  const [engine, setEngine] = React.useState<NotebookEnvironment["engine"]>("python");
  const [rows, setRows] = React.useState<NotebookRun[]>([]);
  const [selected, setSelected] = React.useState<string>();
  const [result, show] = React.useState<NotebookRun>();
  const [busy, wait] = React.useState(true);
  const [error, fail] = React.useState(false);
  const send = React.useRef(rpc);
  send.current = rpc;
  const profile = inventory?.profiles.find(p => p.engine === engine);
  React.useEffect(() => {
    let live = true;
    inventoryOf(undefined);
    void send.current("environment.list").then(
      state => {
        if (live) inventoryOf(state);
      },
      () => {
        if (live) fail(true);
      },
    );
    return () => {
      live = false;
    };
  }, [generation]);

  const running = rows.find(r => r.outcome === "running");
  React.useEffect(() => {
    let live = true;
    void send.current("notebook.runs", { versionId }).then(
      r => {
        if (live) {
          setRows(r);
          setSelected(r[0]?.runId);
          if (r[0]?.engine) setEngine(r[0].engine);
          wait(false);
        }
      },
      () => {
        if (live) {
          fail(true);
          wait(false);
        }
      },
    );
    return () => {
      live = false;
    };
  }, [versionId]);
  React.useEffect(() => {
    if (!selected) return;
    let live = true,
      timer: ReturnType<typeof setTimeout> | undefined;
    async function poll(runId: string) {
      try {
        const answer = await send.current("notebook.result", { versionId, runId });
        if (!live) return;
        show(answer);
        fail(false);
        if (answer.outcome === "running") timer = setTimeout(() => void poll(runId), 500);
        else setRows(r => r.map(row => (row.runId === runId ? answer : row)));
      } catch {
        if (live) {
          fail(true);
          timer = setTimeout(() => void poll(runId), 3000);
        }
      }
    }
    void poll(selected);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [selected, versionId]);
  const [session, sessionOf] = React.useState<KernelSession | null>();
  React.useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const info = await send.current("notebook.session");
        if (live) sessionOf(info);
      } catch {
        if (live) sessionOf(undefined);
      }
      if (live) timer = setTimeout(() => void check(), 1500);
    }
    void check();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [versionId, running?.runId, selected]);
  const eligibleRun = result?.snapshotCheck === "sameOutputs" ? result.runId : undefined;
  React.useEffect(() => {
    let live = true;
    selectTarget("");
    setTargets([]);
    if (eligibleRun)
      void send.current("project.inspect").then(
        summary => {
          if (live)
            setTargets(
              summary.attempts
                .filter(
                  a =>
                    a.published &&
                    a.freshness === "current" &&
                    a.bindingId.startsWith("notebook.") &&
                    a.id.startsWith("NB-") &&
                    a.id !== "NB-" + eligibleRun,
                )
                .map(a => ({ id: a.id, label: a.primaryLabel ?? a.bindingId })),
            );
        },
        () => {
          if (live) fail(true);
        },
      );
    return () => {
      live = false;
    };
  }, [eligibleRun]);
  async function run(batch: number[], interactive = false, control?: WidgetControl) {
    if (!inventory?.trusted || profile?.state !== "installed") return;
    wait(true);
    fail(false);
    try {
      const item = await rpc("notebook.run", {
        versionId,
        engine,
        profileDigest: profile.profileDigest,
        requestId: crypto.randomUUID(),
        positions: batch,
        ...(interactive ? { live: { after: session?.lastRun ?? null, ...(control ? { control } : {}) } } : {}),
      });
      setRows(old => [item, ...old]);
      setSelected(item.runId);
    } catch {
      fail(true);
    } finally {
      wait(false);
    }
  }
  const runPanel = React.useRef<HTMLDetailsElement>(null);
  if (!positions.length) return null;
  const past = result && result.runId === selected && result.outcome !== "running" ? result : undefined;
  const sameEngine = past && (past.engine ?? "python") === engine;
  const sameProfile = profile?.state === "installed" && past?.profileDigest === profile.profileDigest;
  return (
    <details ref={runPanel}>
      {trace &&
        rows.length > 0 &&
        createPortal(
          <>
            <strong>
              {t("notebook.runs")} · {rows.length}
            </strong>
            <div className="notebook-trace-list">
              {rows.slice(0, 30).map(row => (
                <button
                  key={row.runId}
                  data-testid={"notebook-trace-run-" + rows.indexOf(row)}
                  disabled={!!running || busy}
                  aria-current={row.runId === selected ? "true" : undefined}
                  onClick={() => {
                    if (runPanel.current) runPanel.current.open = true;
                    setSelected(row.runId);
                    if (row.positions.length) onPosition(row.positions[0]);
                  }}
                >
                  {row.engine === "r"
                    ? "R"
                    : row.engine === "julia"
                      ? "Julia"
                      : row.engine === "lean4"
                        ? "Lean 4"
                        : "Python"}{" "}
                  · {t(`notebook.${row.outcome}`)}
                  <span>
                    {row.runId.slice(0, 8)} ·{" "}
                    {row.positions
                      .slice(0, 10)
                      .map(n => n + 1)
                      .join(" → ")}
                    {row.positions.length > 10 ? " …" : ""}
                  </span>
                </button>
              ))}
            </div>
            {past?.reportDigest && (
              <details>
                <summary>SHA-256</summary>
                <code>{past.reportDigest}</code>
              </details>
            )}
          </>,
          trace,
        )}
      <summary data-testid="notebook-run-toggle">
        {t("notebook.execute")} {running ? "…" : ""}
      </summary>
      <label>
        {t("notebook.engine")}
        <select
          data-testid="notebook-engine"
          value={engine}
          disabled={busy || !!running}
          onChange={e => setEngine(e.target.value as NotebookEnvironment["engine"])}
        >
          <option value="python">{t("notebook.python")}</option>
          <option value="lean4">Lean 4</option>
          {inventory?.profiles.map(p =>
            p.engine === "r" || p.engine === "julia" ? (
              <option key={p.engine} value={p.engine}>
                {p.engine === "r" ? "R · IRkernel" : "Julia · IJulia"}
              </option>
            ) : null,
          )}
        </select>
      </label>
      <p>{t(engine === "lean4" ? "notebook.leanClean" : "notebook.clean")}</p>
      <button onClick={() => refresh(n => n + 1)}>{t("notebook.refresh")}</button>
      {inventory?.trusted && projectId && (
        <NotebookEnvironmentManager
          key={projectId + engine}
          projectId={projectId}
          engine={engine}
          locale={locale}
          refresh={() => refresh(n => n + 1)}
        />
      )}
      {inventory && !inventory.trusted && <p role="status">{t("notebook.trust")}</p>}
      {profile && (
        <div style={{ overflowWrap: "anywhere" }}>
          {profile.version} ·{" "}
          {profile.state === "installed"
            ? t("notebook.installed")
            : profile.state === "missing"
              ? t("notebook.missing")
              : t("notebook.damaged")}
          {profile.state === "installed" ? (
            <details>
              <summary>{t("notebook.profile")}</summary>
              <p>SHA-256 · {profile.profileDigest}</p>
              {profile.planDigest && (
                <p>
                  {t("notebook.installPlan")} · {profile.planDigest}
                </p>
              )}
              {profile.packages.join(", ")}
            </details>
          ) : (
            <pre style={{ whiteSpace: "pre-wrap" }}>
              {engine === "python"
                ? "adept notebook install-python"
                : engine === "r"
                  ? "adept environment plan r\nadept environment install r PLAN_SHA256\nadept environment diff r ID\nadept environment activate r ID"
                  : engine === "julia"
                    ? "adept environment plan julia\nadept environment install julia PLAN_SHA256\nadept environment diff julia ID\nadept environment activate julia ID"
                    : "adept lean install"}
            </pre>
          )}
        </div>
      )}
      {session && (
        <div role="status">
          <p>
            {t("notebook.memoryActive")} · {session.engine} · {session.kernelInstanceId.slice(0, 8)}
          </p>
          <button
            disabled={!!running}
            data-testid="notebook-stop-memory"
            onClick={() => void rpc("notebook.cancel", { runId: session.lastRun }).catch(() => fail(true))}
          >
            {t("notebook.stopMemory")}
          </button>
        </div>
      )}
      {engine !== "lean4" && (
        <button
          data-testid="notebook-memory"
          disabled={
            session === undefined ||
            busy ||
            !!running ||
            !inventory?.trusted ||
            profile?.state !== "installed" ||
            !positions.includes(current) ||
            (!!session &&
              (session.notebookId !== notebookId ||
                session.engine !== engine ||
                session.profileDigest !== profile.profileDigest))
          }
          onClick={() => void run([current], true)}
        >
          {t(session ? "notebook.continueMemory" : "notebook.startMemory")}
        </button>
      )}
      <fieldset
        disabled={!!session || busy || !!running || !inventory?.trusted || profile?.state !== "installed"}
        className="notebook-actions"
      >
        <button disabled={!positions.includes(current)} onClick={() => void run([current])}>
          {t("notebook.single")}
        </button>
        <button disabled={!positions.includes(current)} onClick={() => void run(positions.filter(i => i <= current))}>
          {t("notebook.prefix")}
        </button>
        <button data-testid="notebook-run-all" onClick={() => void run(positions)}>
          {t("notebook.all")}
        </button>
      </fieldset>
      {running && result?.runId === running.runId && result.outcome === "running" && result.progress && (
        <p data-testid="notebook-progress" role="status">
          {t(`notebook.${result.progress.phase}`)}{" "}
          {result.progress.phase === "staging" ? result.progress.files.toLocaleString(locale) : null}
        </p>
      )}
      {running && (
        <button onClick={() => void rpc("notebook.cancel", { runId: running.runId }).catch(() => fail(true))}>
          {t("common.cancel")}
        </button>
      )}
      {error && <p role="alert">{t("notebook.runError")}</p>}
      {!!rows.length && (
        <select
          aria-label={t("notebook.runs")}
          disabled={!!running}
          value={selected}
          onChange={e => setSelected(e.target.value)}
          style={{ maxWidth: "100%" }}
        >
          {rows.map(row => (
            <option key={row.runId} value={row.runId}>
              {row.engine === "lean4"
                ? "Lean 4"
                : row.engine === "julia"
                  ? "Julia"
                  : row.engine === "r"
                    ? "R"
                    : "Python"}{" "}
              · {row.runId.slice(0, 8)} · {t(("notebook." + row.outcome) as Parameters<typeof translate>[1])}
            </option>
          ))}
        </select>
      )}
      {past && (
        <section style={{ overflowWrap: "anywhere" }}>
          {past.live ? (
            <>
              <p data-testid="notebook-exploratory">
                {session === null && !running ? (
                  <span role="status" data-testid="notebook-memory-ended">
                    {t("notebook.memoryEnded")}
                  </span>
                ) : (
                  t("notebook.exploratory")
                )}
              </p>
              {past.live.after && (
                <p>
                  {t("notebook.predecessor")} · {past.live.after}
                </p>
              )}
              {!!past.staleInputs?.length && (
                <p role="alert">
                  {t("notebook.staleInputs")} · {past.staleInputs.map(i => i + 1).join(", ")}
                </p>
              )}
              {!session && <p>{t("notebook.finishedSession")}</p>}
            </>
          ) : (
            <p>{t("notebook.finishedSession")}</p>
          )}
          <details>
            <summary>
              {t("notebook.executionOrder")} · {past.positions.length}
            </summary>
            <p>{past.positions.map(p => p + 1).join(" → ")}</p>
            <code>{past.runId}</code>
            {past.profileDigest && <p>SHA-256 · {past.profileDigest}</p>}
          </details>
          {sameEngine && past.profileDigest && !sameProfile && inventory && (
            <p role="status">{t("notebook.kernelProfile")}</p>
          )}
          {!past.live && !session && sameEngine && sameProfile && (
            <button disabled={busy || !!running || !inventory?.trusted} onClick={() => void run(past.positions)}>
              {t("notebook.repeatBatch")}
            </button>
          )}
        </section>
      )}
      {result?.runId === selected && result?.fault && (
        <p data-testid="notebook-fault" role="alert">
          {t(`notebook.${result.fault}`)}
        </p>
      )}
      {result?.runId === selected && result?.snapshotCheck && (
        <>
          <p role="status">{t(`notebook.${result.snapshotCheck}`)}</p>
          {result.snapshotCheck === "sameOutputs" &&
            result.profileDigest &&
            (candidate === "NB-" + result.runId ? (
              <p role="status">
                {t("notebook.proposed")} · {candidate}
              </p>
            ) : (
              <>
                {targets.length > 0 && (
                  <label>
                    {t("notebook.destination")}
                    <select
                      style={{ maxWidth: "100%" }}
                      disabled={busy}
                      value={replaces}
                      onChange={e => selectTarget(e.target.value)}
                    >
                      <option value="">{t("notebook.independent")}</option>
                      {targets.map(a => (
                        <option key={a.id} value={a.id}>
                          {a.label} · {a.id}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
                {replaces && <p role="alert">{t("notebook.replaceWarning")}</p>}
                <button
                  data-testid="notebook-propose"
                  disabled={busy || !inventory?.trusted}
                  onClick={async () => {
                    wait(true);
                    fail(false);
                    try {
                      const proposal = await rpc("notebook.propose", {
                        replaces: replaces || undefined,
                        versionId,
                        runId: result.runId,
                        requestId: crypto.randomUUID(),
                      });
                      setCandidate(proposal.attemptId);
                    } catch {
                      fail(true);
                    } finally {
                      wait(false);
                    }
                  }}
                >
                  {t(replaces ? "notebook.replace" : "notebook.propose")}
                </button>
              </>
            ))}
          {result.snapshotDifferences?.map(({ position, field, before, after }) => (
            <div key={position + field}>
              <button disabled={!positions.includes(position)} onClick={() => onPosition(position)}>
                {t("notebook.gotoCell")} {position + 1} ·{" "}
                {t(field === "outputs" ? "notebook.outputDiff" : "notebook.controlDiff")}
              </button>
              <details style={{ overflowWrap: "anywhere" }}>
                <summary>SHA-256</summary>
                <code>{before}</code> → <code>{after}</code>
              </details>
            </div>
          ))}
        </>
      )}
      {result?.runId === selected &&
        !result?.live &&
        result?.reportDigest &&
        (captured?.capturedRunId === selected ? (
          <p role="status">{captured?.name}</p>
        ) : (
          <>
            <input
              placeholder={t("notebook.snapshotName")}
              aria-label={t("notebook.snapshotName")}
              maxLength={120}
              value={snapshot}
              onChange={e => setSnapshot(e.target.value)}
            />
            <button
              disabled={busy}
              onClick={async () => {
                wait(true);
                fail(false);
                try {
                  const saved = await rpc("notebook.capture", {
                    name: snapshot.trim() || undefined,
                    versionId,
                    runId: result.runId,
                    requestId: crypto.randomUUID(),
                  });
                  onCapture(saved);
                  setCaptured(saved);
                } catch {
                  fail(true);
                } finally {
                  wait(false);
                }
              }}
            >
              {t("notebook.capture")}
            </button>
          </>
        ))}
      {result?.runId === selected &&
        result?.controls?.map(({ position, widget }, i) => (
          <Parameter
            key={selected + ":" + i}
            locale={locale}
            widget={widget}
            position={position}
            apply={onInsert}
            saveCopy={
              !result.live &&
              result.outcome === "completed" &&
              result.profileDigest &&
              (result.engine ?? "python") === "python"
                ? async (name, control) => {
                    wait(true);
                    fail(false);
                    try {
                      const saved = await rpc("notebook.capture", {
                        versionId,
                        runId: result.runId,
                        name,
                        parameter: { position, widget: control },
                        requestId: crypto.randomUUID(),
                      });
                      onCapture(saved);
                      return saved.name;
                    } catch {
                      fail(true);
                    } finally {
                      wait(false);
                    }
                  }
                : undefined
            }
            busy={busy}
            update={
              session?.lastRun === selected && engine === "python" && !running && !busy && inventory?.trusted
                ? control => void run([position], true, control)
                : undefined
            }
          />
        ))}
      {result?.runId === selected && result?.output && (
        <pre
          data-testid="notebook-result"
          style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", maxHeight: "32vh", overflow: "auto" }}
        >
          {result.output}
        </pre>
      )}
    </details>
  );
}

function Parameter({
  saveCopy,
  busy,
  update,
  widget,
  locale,
  position,
  apply,
}: {
  widget: WidgetControl;
  locale: Locale;
  position: number;
  saveCopy?: (name: string, control: WidgetControl) => Promise<string | undefined>;
  busy: boolean;
  update?: (control: WidgetControl) => void;
  apply: (position: number, w: WidgetControl) => void;
}) {
  const t = useTranslate(locale);
  const [setting, set] = React.useState(widget);
  const [label, rename] = React.useState("");
  const [saved, record] = React.useState<string>();
  return (
    <fieldset style={{ minWidth: 0 }}>
      <legend>
        {setting.description || setting.variable} · {setting.kind}
      </legend>
      <label>
        {setting.variable}
        {setting.kind === "Checkbox" ? (
          <input type="checkbox" checked={setting.value} onChange={e => set({ ...setting, value: e.target.checked })} />
        ) : (
          <input
            type="range"
            min={setting.min}
            max={setting.max}
            step={setting.step}
            value={setting.value}
            onChange={e => set({ ...setting, value: e.target.valueAsNumber })}
          />
        )}
      </label>
      <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{parameterSource(setting)}</pre>
      {update && <button onClick={() => update(setting)}>{t("notebook.applyLive")}</button>}
      {saveCopy && (
        <div>
          <input
            aria-label={t("notebook.snapshotName")}
            placeholder={t("notebook.snapshotName")}
            value={label}
            maxLength={120}
            onChange={e => rename(e.target.value)}
          />
          <button disabled={busy || !label.trim()} onClick={async () => record(await saveCopy(label.trim(), setting))}>
            {t("notebook.parameterCopy")}
          </button>
          {saved && (
            <p role="status">
              {saved} · {t("notebook.parameterReplay")}
            </p>
          )}
        </div>
      )}
      <p>{t("notebook.parameterHint")}</p>
      <button onClick={() => apply(position, setting)}>
        {t("notebook.addParameter")} {position + 1}
      </button>
    </fieldset>
  );
}
