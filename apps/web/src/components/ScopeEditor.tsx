import React from "react";
import { scopeConflicts, type GraphSnapshot, type GraphEdge } from "../../../../packages/contracts/src/browser.ts";
import type { Params } from "../lib/dispatcher.ts";
import type { Locale } from "../i18n/index.ts";
import { useTranslate } from "../hooks/useTranslate.ts";

type Update = Params<"graph.scope.update">;
export function ScopeEditor({
  graph,
  locale,
  focus,
  send,
}: {
  graph: GraphSnapshot;
  locale: Locale;
  focus: (id: string) => void;
  send?: (params: Update) => Promise<unknown>;
}) {
  const t = useTranslate(locale);
  const [error, setError] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const conflicts = React.useMemo(() => scopeConflicts(graph.edges), [graph.edges]);
  const names = React.useMemo(() => new Map(graph.nodes.map(n => [n.id, n.label])), [graph.nodes]);
  async function submit(change: Update["change"]) {
    if (!send || busy) return;
    setBusy(true);
    setError("");
    try {
      await send({ requestId: crypto.randomUUID(), expectedSequence: graph.sequence, change });
    } catch (e) {
      setError(String(e));
    } finally {
      setBusy(false);
    }
  }
  const ground = (edge: GraphEdge) => (
    <button type="button" onClick={() => focus(edge.from)}>
      {names.get(edge.from)} · {edge.scope?.parameter} ∈ [{edge.scope?.lower}, {edge.scope?.upper})
    </button>
  );
  return (
    <>
      {error && <p role="alert">{error}</p>}
      {conflicts.map(({ left, right, scope }) => (
        <form
          key={left.id + "/" + right.id}
          className="scope-editor"
          onSubmit={e => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const decision = data.get("decision");
            if (decision === "withdrawLeft" || decision === "withdrawRight" || decision === "compatible")
              void submit({
                action: "resolve",
                left: left.id,
                right: right.id,
                decision,
                reason: String(data.get("reason")),
              });
          }}
        >
          <strong>
            {t("graph.scopeConflict", {
              a: names.get(left.from)!,
              b: names.get(right.from)!,
              range: scope.parameter + " ∈ [" + scope.lower + ", " + scope.upper + ")",
            })}
          </strong>
          <button type="button" onClick={() => focus(left.to)}>
            {names.get(left.to)}
          </button>
          <div>A · {ground(left)}</div>
          <div>B · {ground(right)}</div>
          {send && (
            <>
              <select name="decision" aria-label={t("graph.resolveScope")} required defaultValue="">
                <option value="" disabled>
                  {t("graph.resolveScope")}
                </option>
                <option value="compatible">{t("graph.compatibleScopes")}</option>
                <option value="withdrawLeft">{t("graph.withdrawScope")} A</option>
                <option value="withdrawRight">{t("graph.withdrawScope")} B</option>
              </select>
              <input required name="reason" placeholder={t("graph.scopeReason")} maxLength={2048} />
              <button disabled={busy}>{t("graph.resolveScope")}</button>
            </>
          )}
        </form>
      ))}
      <details>
        <summary>{t("graph.scopes")}</summary>
        {graph.edges
          .filter(e => e.scope && !e.withdrawnAt)
          .map(e => (
            <div key={e.id}>
              {ground(e)} {t(e.kind === "refines" ? "graph.refines" : "graph.exception")} {names.get(e.to)}
            </div>
          ))}
        {send && (
          <form
            className="scope-editor"
            onSubmit={e => {
              e.preventDefault();
              const data = new FormData(e.currentTarget);
              void submit({
                action: "add",
                kind: data.get("kind") === "refines" ? "refines" : "exception",
                from: String(data.get("from")),
                to: String(data.get("to")),
                scope: {
                  parameter: String(data.get("parameter")),
                  lower: Number(data.get("lower")),
                  upper: Number(data.get("upper")),
                },
              });
            }}
          >
            {(["from", "to"] as const).map(key => (
              <label key={key}>
                {t(key === "from" ? "graph.scopeSource" : "graph.scopeTarget")}
                <select required name={key} defaultValue="">
                  <option value="" disabled>
                    —
                  </option>
                  {graph.nodes.map(n => (
                    <option key={n.id} value={n.id}>
                      {n.label} · {n.id}
                    </option>
                  ))}
                </select>
              </label>
            ))}
            <select name="kind" aria-label={t("graph.scopes")}>
              <option value="refines">{t("graph.refines")}</option>
              <option value="exception">{t("graph.exception")}</option>
            </select>
            <input required name="parameter" placeholder={t("graph.scopeParameter")} maxLength={128} />
            <label>
              {t("graph.lowerBound")}
              <input type="number" required step="any" name="lower" />
            </label>
            <label>
              {t("graph.upperBound")}
              <input type="number" required step="any" name="upper" />
            </label>
            <button disabled={busy}>{t("graph.addScope")}</button>
          </form>
        )}
      </details>
    </>
  );
}
