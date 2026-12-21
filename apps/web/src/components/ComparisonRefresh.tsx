import React, { useState } from "react";

type Snapshot = { snapshotId: string; report: any };
type Side = { state: string; ref?: { attemptId: string; artifactId: string; digest: string } };
type Props = {
  id: string;
  ru: boolean;
  rpc: (method: string, p: any) => Promise<any>;
  replace: (from: string, to: string, mode: "comparison" | "comparison-current", freeze?: boolean) => number;
};
function statusText(state: string, ru: boolean) {
  const labels: Record<string, [string, string]> = {
    current: ["Актуально", "Current"],
    stale: ["Устарело", "Stale"],
    candidate_pending: ["Ожидает решения", "Pending review"],
    failed_checks: ["Проверки или возражения блокируют сравнение", "Checks or objections block comparison"],
    update_available: ["Есть замена", "Update available"],
    missing_source: ["Проект недоступен", "Project unavailable"],
    unresolved: ["Источник не определён", "Unresolved source"],
  };
  return labels[state]?.[ru ? 0 : 1] ?? state;
}
function description(s: Snapshot, ru: boolean) {
  const r = s.report;
  return (
    r.refs.map((ref: any) => ref.attemptId || ref.datasetId).join(" ↔ ") +
    " · " +
    (r.quantity
      ? "Δ = " + r.quantity.delta + " " + (r.quantity.deltaUnit ?? "")
      : (ru ? "Изменено строк · " : "Changed rows · ") + r.table.counts.changedRows) +
    " · " +
    s.snapshotId.slice(0, 12)
  );
}

export function ComparisonRefresh({ id, ru, rpc, replace }: Props) {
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
        {ru ? "Проверить источники" : "Check sources"}
      </button>
      {check && (
        <>
          <p>{description(check.old, ru)}</p>
          {check.sides.map((s, i) => (
            <div key={i}>
              {i ? "B" : "A"} · {statusText(s.state, ru)}
              {s.ref && " → " + s.ref.attemptId + " · " + s.ref.artifactId + " · " + s.ref.digest.slice(0, 12)}
            </div>
          ))}
          {!ready && (
            <p>
              {ru
                ? "Нет однозначной принятой замены. Сохранён исторический снимок."
                : "No unique accepted replacement. The historical snapshot is retained."}
            </p>
          )}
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
              {ru ? "Пересчитать и сохранить новый снимок" : "Recalculate and save new snapshot"}
            </button>
          )}
          {check.next && (
            <>
              <p>→ {description(check.next, ru)}</p>
              <details>
                <summary>{ru ? "Сравнить отчёты" : "Compare reports"}</summary>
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
                        throw Error(ru ? "Состояние источников изменилось" : "Sources changed");
                      const count = replace(id, next.snapshotId, mode);
                      if (!count)
                        throw Error(
                          ru ? "В черновике нет ссылок на этот снимок" : "No references to this snapshot in the draft",
                        );
                      notify((ru ? "Заменено ссылок в черновике · " : "Draft references replaced · ") + count);
                      show(undefined);
                    })
                  }
                >
                  {mode === "comparison-current"
                    ? ru
                      ? "Обновить связанные сравнения в черновике"
                      : "Update linked comparisons in draft"
                    : ru
                      ? "Заменить исторические снимки в черновике"
                      : "Replace historical snapshots in draft"}
                </button>
              ))}
            </>
          )}
          <button
            disabled={busy}
            onClick={() =>
              run(async () => {
                const count = replace(id, id, "comparison-current", true);
                notify(
                  (ru ? "Переведено в исторические ссылки в черновике · " : "Draft references marked historical · ") +
                    count,
                );
              })
            }
          >
            {ru ? "Сохранить связанные ссылки как исторические" : "Mark linked references as historical"}
          </button>
          <button disabled={busy} onClick={() => show(undefined)}>
            {ru ? "Закрыть" : "Close"}
          </button>
        </>
      )}
      {message && <p role="status">{message}</p>}
    </div>
  );
}
