import React from "react";
import type { EnvironmentCommand, EnvironmentReply } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";

export function NotebookEnvironmentManager({
  projectId,
  engine,
  locale,
  refresh,
}: {
  projectId: string;
  engine: EnvironmentCommand["engine"];
  locale: Locale;
  refresh: () => void;
}) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const manage = window.adeptDesktop?.environment;
  const [reply, display] = React.useState<EnvironmentReply>();
  const [compilers, setCompilers] = React.useState(false);
  const [busy, setBusy] = React.useState<string>();
  const [error, fail] = React.useState(false);
  const operation = React.useRef<string | undefined>(undefined);
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (operation.current)
        void manage?.(projectId, { engine, operationId: operation.current, action: { kind: "cancel" } }).catch(
          () => {},
        );
    };
  }, [projectId, engine, manage]);
  if (!manage) return null;
  const fixed = engine === "python" || engine === "lean4";
  async function send(action: EnvironmentCommand["action"]) {
    if (!manage || operation.current) return;
    const operationId = crypto.randomUUID();
    operation.current = operationId;
    setBusy(operationId);
    fail(false);
    display(undefined);
    try {
      const answer = await manage(projectId, { engine, action, operationId });
      if (!mounted.current) return;
      if (!answer.ok) {
        fail(true);
        return;
      }
      display(answer.result);
      if (answer.result.kind === "activated") refresh();
    } catch {
      if (mounted.current) fail(true);
    } finally {
      operation.current = undefined;
      if (mounted.current) setBusy(undefined);
    }
  }
  return (
    <details style={{ overflowWrap: "anywhere" }}>
      <summary data-testid="environment-manager">{t("notebook.manage")}</summary>
      <p>{t(fixed ? "notebook.fixedProfile" : "notebook.manageInfo")}</p>
      {reply?.kind === "activated" && <p role="status">{t("notebook.profileReady")}</p>}
      {!fixed && (
        <button data-testid="environment-versions" disabled={!!busy} onClick={() => void send({ kind: "versions" })}>
          {t("notebook.versions")}
        </button>
      )}
      <button
        data-testid="environment-plan"
        disabled={!!busy}
        onClick={() => void send(engine === "r" && compilers ? { kind: "plan", compilers: true } : { kind: "plan" })}
      >
        {t("notebook.plan")}
      </button>
      {engine === "lean4" && (
        <button disabled={!!busy} data-testid="environment-mathlib" onClick={() => void send({ kind: "mathlib" })}>
          {t("notebook.mathlib")}
        </button>
      )}
      {reply?.kind === "cached" && <p role="status">{t("notebook.mathlibReady")}</p>}
      {engine === "r" && (
        <>
          <label>
            <input
              type="checkbox"
              data-testid="environment-r-compilers"
              checked={compilers}
              disabled={!!busy}
              onChange={e => setCompilers(e.target.checked)}
            />{" "}
            {t("notebook.rCompilers")}
          </label>
          <button
            data-testid="environment-renv"
            disabled={!!busy}
            onClick={() => void send(compilers ? { kind: "renv", compilers: true } : { kind: "renv" })}
          >
            {t("notebook.renv")}
          </button>
          <button data-testid="environment-source" disabled={!!busy} onClick={() => void send({ kind: "source" })}>
            {t("notebook.rSource")}
          </button>
        </>
      )}
      {reply?.kind === "source" && (
        <>
          <h4>
            {reply.name} · {reply.version}
          </h4>
          <p>{t("notebook.rSourceInfo")}</p>
          <p>
            R {reply.runtime} · SHA-256 {reply.profileDigest}
            {reply.compiler ? " · " + reply.compiler : ""}
          </p>
          <details>
            <summary>{reply.inventory.length} · SHA-256</summary>
            {reply.inventory.map(i => (
              <p key={i.file}>
                {i.file} · {i.sha256}
              </p>
            ))}
          </details>
          <button disabled={!!busy} onClick={() => void send({ kind: "build", planDigest: reply.planDigest })}>
            {t("notebook.rBuild")}
          </button>
        </>
      )}
      {busy && (
        <div role="status">
          {t("notebook.running")}{" "}
          <button
            onClick={() =>
              void manage(projectId, { engine, operationId: busy, action: { kind: "cancel" } }).catch(() => fail(true))
            }
          >
            {t("notebook.cancelSetup")}
          </button>
        </div>
      )}
      {error && <p role="alert">{t("notebook.setupError")}</p>}
      {reply?.kind === "cancelled" && <p role="status">{t("notebook.setupCancelled")}</p>}
      {reply?.kind === "versions" &&
        (reply.items.length ? (
          reply.items.map(v => (
            <p key={v.id} data-testid={v.active ? "environment-active" : undefined}>
              <button disabled={!!busy || v.active || !v.version} onClick={() => void send({ kind: "diff", id: v.id })}>
                {v.active ? "✓ " : ""}
                {v.version ?? t("notebook.damaged")} · {v.id}
              </button>
            </p>
          ))
        ) : (
          <p>{t("notebook.missing")}</p>
        ))}
      {reply?.kind === "plan" && (
        <>
          <p>
            {reply.platform} · {reply.bytes !== undefined ? Math.ceil(reply.bytes / 1048576) + " MiB" : reply.archive} ·{" "}
            {reply.packages.length}
          </p>
          <p role={reply.availableBytes < reply.estimatedBytes ? "alert" : undefined}>
            {reply.availableBytes < reply.estimatedBytes ? "⚠ " : ""}
            {t("notebook.diskEstimate")} · {Math.ceil(reply.estimatedBytes / 1048576)} MiB
            {" · "}
            {t("notebook.diskAvailable")} · {Math.floor(reply.availableBytes / 1048576)} MiB
          </p>
          {reply.sources.map(s => (
            <p key={s} style={{ overflowWrap: "anywhere" }}>
              {s}
            </p>
          ))}
          <p>SHA-256 · {reply.planDigest}</p>
          <ol data-testid="environment-packages" style={{ maxHeight: 220, overflow: "auto", overflowWrap: "anywhere" }}>
            {reply.packages.map(item => (
              <li key={item}>{item}</li>
            ))}
          </ol>
          <button
            disabled={!!busy}
            onClick={() =>
              void send(
                reply.resolveOnly
                  ? { kind: "resolve", planDigest: reply.planDigest }
                  : reply.mathlib
                    ? { kind: "mathlib", planDigest: reply.planDigest }
                    : { kind: "install", planDigest: reply.planDigest },
              )
            }
          >
            {t(reply.mathlib ? "notebook.cacheMathlib" : fixed ? "notebook.installFixed" : "notebook.stage")}
          </button>
        </>
      )}
      {reply?.kind === "diff" && (
        <>
          <p>
            {reply.version} · {reply.id}
          </p>
          <p>SHA-256 · {reply.reviewDigest}</p>
          <div style={{ maxHeight: 220, overflow: "auto" }}>
            {reply.removed.map(item => (
              <div key={"-" + item}>− {item}</div>
            ))}
            {reply.added.map(item => (
              <div key={"+" + item}>+ {item}</div>
            ))}
          </div>
          <button
            disabled={!!busy}
            onClick={() => void send({ kind: "activate", id: reply.id, reviewDigest: reply.reviewDigest })}
          >
            {t("notebook.activate")}
          </button>
        </>
      )}
    </details>
  );
}
