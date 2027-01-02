import type {
  KernelSession,
  NotebookRun,
  NotebookEnvironment,
  NotebookVersion,
  WidgetControl,
} from "../../../../packages/contracts/src/browser.ts";
import { parameterSource } from "../../../../packages/contracts/src/browser.ts";
import { NotebookEnvironmentManager } from "./NotebookEnvironmentManager.tsx";
import { useTranslate } from "../hooks/useTranslate.ts";
import { createPortal } from "react-dom";
import React from "react";
import type { Send } from "../lib/dispatcher.ts";
import type { Locale, MessageKey } from "../i18n/index.ts";

export function NotebookBatch({
  trace,
  visible,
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
  visible: boolean;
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
  const t = useTranslate(locale);
  const [inventory, inventoryOf] = React.useState<{ trusted: boolean; profiles: NotebookEnvironment[] }>();
  const [generation, refresh] = React.useState(0);
  const [targets, setTargets] = React.useState<{ id: string; label: string }[]>([]);
  const [replaces, selectTarget] = React.useState("");
  const [candidate, setCandidate] = React.useState<string>();
  const [snapshot, setSnapshot] = React.useState("");
  const [captured, setCaptured] = React.useState<NotebookVersion>();
  const [engine, setEngine] = React.useState<NotebookEnvironment["engine"]>("python");
  const [useMathlib, setUseMathlib] = React.useState(false);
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
    if (!visible) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function check() {
      let info: KernelSession | null | undefined;
      try {
        info = await send.current("notebook.session");
        if (live) sessionOf(info);
      } catch {
        if (live) sessionOf(undefined);
      }
      if (live && (info != null || running != null)) timer = setTimeout(() => void check(), 1500);
    }
    void check();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [visible, versionId, running?.runId, selected]);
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
        ...(engine === "lean4" && useMathlib ? { mathlib: true } : {}),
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
      {engine === "lean4" && (
        <label>
          <input
            type="checkbox"
            data-testid="notebook-lean-mathlib"
            checked={useMathlib && profile?.state === "installed" && !!profile.mathlibCached}
            disabled={busy || !!running || profile?.state !== "installed" || !profile.mathlibCached}
            onChange={e => setUseMathlib(e.target.checked)}
          />{" "}
          {t("notebook.useMathlib")}
        </label>
      )}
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
              · {row.runId.slice(0, 8)} · {t(("notebook." + row.outcome) as MessageKey)}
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
        {setting.kind === "Checkbox" || setting.kind === "ToggleButton" ? (
          <input type="checkbox" checked={setting.value} onChange={e => set({ ...setting, value: e.target.checked })} />
        ) : setting.kind === "IntSlider" || setting.kind === "FloatSlider" ? (
          <>
            <input
              type="range"
              min={setting.min}
              max={setting.max}
              step={setting.step}
              value={setting.value}
              onChange={e => set({ ...setting, value: e.target.valueAsNumber })}
            />{" "}
            <span>{setting.value}</span>
          </>
        ) : setting.kind === "BoundedIntText" || setting.kind === "BoundedFloatText" ? (
          <input
            type="number"
            min={setting.min}
            max={setting.max}
            step={setting.step}
            value={setting.value}
            onChange={e => {
              const next = e.target.valueAsNumber;
              if (Number.isFinite(next) && next >= setting.min && next <= setting.max) {
                set({ ...setting, value: setting.kind === "BoundedIntText" ? Math.trunc(next) : next });
              }
            }}
          />
        ) : setting.kind === "IntText" || setting.kind === "FloatText" ? (
          <input
            type="number"
            step={setting.kind === "IntText" ? 1 : "any"}
            value={setting.value}
            onChange={e => {
              const next = e.target.valueAsNumber;
              if (Number.isFinite(next)) {
                set({ ...setting, value: setting.kind === "IntText" ? Math.trunc(next) : next });
              }
            }}
          />
        ) : setting.kind === "Dropdown" || setting.kind === "RadioButtons" || setting.kind === "Select" ? (
          <select
            value={String(Math.max(0, setting.options.indexOf(setting.value)))}
            onChange={e => {
              const chosen = setting.options[Number(e.target.value)];
              if (chosen !== undefined) set({ ...setting, value: chosen });
            }}
          >
            {setting.options.map((opt, idx) => (
              <option key={idx} value={String(idx)}>
                {String(opt)}
              </option>
            ))}
          </select>
        ) : setting.kind === "Text" ? (
          <input
            type="text"
            maxLength={1024}
            value={setting.value}
            onChange={e => set({ ...setting, value: e.target.value })}
          />
        ) : null}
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
