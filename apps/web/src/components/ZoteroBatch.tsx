import React, { useEffect, useRef, useState } from "react";
import { previewBatch, applyBatch, type BatchItem, type ZoteroRow, type LibraryCall } from "../lib/zoteroBatch.ts";

type Props = {
  reviewingChanges?: boolean;
  records: ZoteroRow[];
  ru: boolean;
  call: LibraryCall;
  connection: { channel: string; library: string };
  pending: (id: string | null) => void;
  blocked: boolean;
  run: (fn: () => Promise<void>) => Promise<void>;
  reload: () => Promise<void>;
  close: () => void;
};
export function ZoteroBatch({
  reviewingChanges,
  records,
  ru,
  call,
  connection,
  pending,
  blocked,
  run,
  reload,
  close,
}: Props) {
  const [rows, set] = useState<BatchItem[]>([]);
  const [stage, review] = useState(false);
  const [active, start] = useState(false);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  const update = (row: BatchItem) => set(old => old.map(x => (x.source.key === row.source.key ? row : x)));
  const execute = (apply: boolean) =>
    run(async () => {
      const task = new AbortController();
      controller.current = task;
      start(true);
      try {
        if (apply) {
          await applyBatch(call, rows, pending, update, task.signal);
          await reload();
        } else {
          review(true);
          await previewBatch(call, connection, rows, update, task.signal);
        }
      } finally {
        start(false);
      }
    });
  const count = rows.filter(x => x.decision).length;
  const fields = (plan: any) =>
    Object.entries(plan.change).filter(([field, value]) => {
      const before = plan.before?.[field];
      return before !== value && Boolean(before || value);
    });
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    const library = panel.current?.closest(".paper-library");
    if (library && panel.current) {
      library.scrollTop += panel.current.getBoundingClientRect().top - library.getBoundingClientRect().top;
    }
  }, [stage]);
  return (
    <section className="zotero-batch" ref={panel}>
      <div className="p-actions batch-actions">
        {active ? (
          <button onClick={() => controller.current?.abort()}>
            {ru ? "Остановить после записи" : "Stop after current item"}
          </button>
        ) : (
          <>
            <button disabled={blocked || !(stage ? count : rows.length)} onClick={() => execute(stage)}>
              {stage ? (ru ? "Применить выбранное" : "Apply selected") : ru ? "Предпросмотр" : "Preview"} ·{" "}
              {stage ? count : rows.length}
            </button>
            <button
              onClick={() => {
                for (const row of rows)
                  if (row.plan && !row.applied && !row.uncertain)
                    void call("sync.cancel", { planId: row.plan.planId }).catch(() => {});
                close();
              }}
            >
              {ru ? "Закрыть" : "Close"}
            </button>
          </>
        )}
      </div>

      <strong>
        {ru ? "Выбранные записи" : "Selected records"} · {connection.library}
      </strong>
      <p>
        {ru
          ? "Проверьте заголовок, год, журнал, DOI и URL. Отметьте записи для отправки."
          : "Review title, year, journal, DOI and URL. Select records to send."}
      </p>
      <div>
        {!stage &&
          records.map(source => {
            const row = rows.find(x => x.source.key === source.key);
            return (
              <div key={source.key}>
                <label>
                  <input
                    type="checkbox"
                    checked={!!row}
                    onChange={() =>
                      set(old =>
                        row ? old.filter(x => x.source.key !== source.key) : [...old, { source, direction: "import" }],
                      )
                    }
                  />
                  {source.key} · {source.title}
                </label>
                {row && (
                  <select
                    value={row.direction}
                    aria-label={source.key}
                    onChange={e => update({ ...row, direction: e.target.value === "send" ? "send" : "import" })}
                  >
                    <option value="import">Zotero → ADEPT</option>
                    {source.citationId && <option value="send">ADEPT → Zotero</option>}
                  </select>
                )}
              </div>
            );
          })}
        {stage &&
          rows.map(row => (
            <article key={row.source.key}>
              <strong>
                {row.source.key} · {row.direction === "send" ? "ADEPT → Zotero" : "Zotero → ADEPT"}
              </strong>
              {row.applied ? (
                <p>✓ {row.applied}</p>
              ) : row.error ? (
                <p role="alert">{row.error}</p>
              ) : !row.plan ? (
                <p>{ru ? "Не проверено" : "Not reviewed"}</p>
              ) : (
                <>
                  <div>{row.source.title}</div>
                  {!!row.plan.skipped?.length && (
                    <p>
                      {ru ? "Сохранены в Zotero" : "Kept in Zotero"} · {row.plan.skipped.join(", ")}
                    </p>
                  )}
                  {!!row.plan.retained?.length && (
                    <p>
                      {ru ? "Сохранены локальные правки" : "Retained local changes"} · {row.plan.retained.join(", ")}
                    </p>
                  )}
                  {!fields(row.plan).length && <p>{ru ? "Нет изменений" : "No changes"}</p>}
                  <dl>
                    {fields(row.plan).map(([field, value]) => {
                      const before = row.plan.before?.[field];
                      return (
                        <React.Fragment key={field}>
                          <dt>{field}</dt>
                          <dd>
                            {before && (
                              <>
                                <del>{String(before)}</del> →{" "}
                              </>
                            )}
                            <ins>{String(value || "—")}</ins>
                          </dd>
                        </React.Fragment>
                      );
                    })}
                  </dl>
                  {!!row.plan.conflicts?.length && (
                    <p role="alert">
                      {ru ? "Конфликт" : "Conflict"} · {row.plan.conflicts.join(", ")}
                    </p>
                  )}
                  <label>
                    <input
                      type="checkbox"
                      disabled={
                        active ||
                        blocked ||
                        (!fields(row.plan).length && !(reviewingChanges && row.direction === "import"))
                      }
                      checked={!!row.decision}
                      onChange={e => update({ ...row, decision: e.target.checked })}
                    />
                    {reviewingChanges && !fields(row.plan).length && row.direction === "import"
                      ? ru
                        ? "Подтвердить сверку"
                        : "Acknowledge reviewed version"
                      : row.plan.conflicts?.length
                        ? ru
                          ? "Заменить конфликтующие поля"
                          : "Overwrite conflicting fields"
                        : ru
                          ? "Применить изменение"
                          : "Apply change"}
                  </label>
                </>
              )}
            </article>
          ))}
      </div>
    </section>
  );
}
