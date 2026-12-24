import React, { useState } from "react";
import type { MessageKey, Translate } from "../i18n/index.ts";

type Snapshot = { snapshotId: string; report: any };
type Side = { state: string; ref?: { attemptId: string; artifactId: string; digest: string } };
type Props = {
  id: string;
  t: Translate;
  rpc: (method: string, p: any) => Promise<any>;
  replace: (from: string, to: string, mode: "comparison" | "comparison-current", freeze?: boolean) => number;
};
const STATUS: Record<string, MessageKey> = {
  current: "binding.current",
  stale: "binding.stale",
  candidate_pending: "binding.candidatePending",
  failed_checks: "binding.failedChecks",
  update_available: "binding.updateAvailable",
  missing_source: "binding.missingSource",
  unresolved: "binding.unresolved",
};
function statusText(state: string, t: Translate) {
  const key = STATUS[state];
  return key ? t(key) : state;
}
function description(s: Snapshot, t: Translate) {
  const r = s.report;
  return (
    r.refs.map((ref: any) => ref.attemptId || ref.datasetId).join(" ↔ ") +
    " · " +
    (r.quantity
      ? "Δ = " + r.quantity.delta + " " + (r.quantity.deltaUnit ?? "")
      : t("snapshot.changedRows") + " · " + r.table.counts.changedRows) +
    " · " +
    s.snapshotId.slice(0, 12)
  );
}

export function ComparisonRefresh({ id, t, rpc, replace }: Props) {
  const [busy, lock] = useState(false);
  const [message, notify] = useState("");
  const [check, show] = useState<{ old: Snapshot; sides: Side[]; next?: Snapshot }>();
  const sources = async (snapshotId: string): Promise<Side[]> =>
    (await rpc("comparison.snapshot.sources", { snapshotId })).sides;
  const run = async (action: () => Promise<void>) => {
    lock(true);
    notify("");
    try {
      await action();
    } catch (e: any) {
      notify(e.message);
      show(undefined);
    } finally {
      lock(false);
    }
  };
  const ready = check?.sides.every(s => s.ref);
  const changed = check?.sides.some(s => s.state !== "current");
  return (
    <div style={{ width: "100%", overflowWrap: "anywhere" }}>
      <button
        disabled={busy}
        onClick={() =>
          run(async () => {
            const old = await rpc("comparison.snapshot.get", { snapshotId: id });
            show({ old, sides: await sources(id) });
          })
        }
      >
        {t("snapshot.checkSources")}
      </button>
      {check && (
        <>
          <p>{description(check.old, t)}</p>
          {check.sides.map((s, i) => (
            <div key={i}>
              {i ? "B" : "A"} · {statusText(s.state, t)}
              {s.ref && " → " + s.ref.attemptId + " · " + s.ref.artifactId + " · " + s.ref.digest.slice(0, 12)}
            </div>
          ))}
          {!ready && <p>{t("snapshot.noReplacement")}</p>}
          {ready && changed && !check.next && (
            <button
              disabled={busy}
              onClick={() =>
                run(async () => {
                  const { query, confirmed } = check.old.report;
                  const next = await rpc("comparison.snapshot.create", {
                    refs: check.sides.map(s => s.ref),
                    confirmed,
                    query,
                  });
                  show({ ...check, next });
                })
              }
            >
              {t("snapshot.recalculate")}
            </button>
          )}
          {check.next && (
            <>
              <p>→ {description(check.next, t)}</p>
              <details>
                <summary>{t("snapshot.compareReports")}</summary>
                {[check.old, check.next].map(s => (
                  <pre key={s.snapshotId} style={{ maxHeight: 240, overflow: "auto" }}>
                    {JSON.stringify(s.report, null, 2)}
                  </pre>
                ))}
              </details>
              {(["comparison-current", "comparison"] as const).map(mode => (
                <button
                  key={mode}
                  disabled={busy}
                  onClick={() =>
                    run(async () => {
                      const next = check.next!;
                      if ((await sources(next.snapshotId)).some(s => s.state !== "current"))
                        throw Error(t("snapshot.sourcesChanged"));
                      const count = replace(id, next.snapshotId, mode);
                      if (!count) throw Error(t("snapshot.noReferences"));
                      notify(t("snapshot.replacedCount") + " · " + count);
                      show(undefined);
                    })
                  }
                >
                  {mode === "comparison-current" ? t("snapshot.updateLinked") : t("snapshot.replaceHistorical")}
                </button>
              ))}
            </>
          )}
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                const count = replace(id, id, "comparison-current", true);
                notify(t("snapshot.markedCount") + " · " + count);
              })
            }
          >
            {t("snapshot.markHistorical")}
          </button>
          <button disabled={busy} onClick={() => show(undefined)}>
            {t("common.close")}
          </button>
        </>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
