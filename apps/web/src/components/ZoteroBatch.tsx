import React, { useEffect, useRef, useState } from "react";
import type { ZoteroPlan, ZoteroRecord } from "../../../../packages/contracts/src/index.ts";
import {
  previewBatch,
  applyBatch,
  type BatchItem,
  type LibraryCall,
  type ZoteroConnection,
} from "../lib/zoteroBatch.ts";
import type { Translate } from "../i18n/index.ts";
import { citationField } from "../lib/paperLabels.ts";

type Props = {
  reviewingChanges?: boolean;
  records: ZoteroRecord[];
  t: Translate;
  call: LibraryCall;
  connection: ZoteroConnection;
  pending: (id: string | null) => void;
  blocked: boolean;
  run: (fn: () => Promise<void>) => Promise<void>;
  reload: () => Promise<void>;
  close: () => void;
};
export function ZoteroBatch({
  reviewingChanges,
  records,
  t,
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
  const names = (fields: string[]) => fields.map(field => citationField(t, field)).join(", ");
  const count = rows.filter(x => x.decision).length;
  const fields = (plan: ZoteroPlan) =>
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
          <button onClick={() => controller.current?.abort()}>{t("zotero.stopAfterItem")}</button>
        ) : (
          <>
            <button disabled={blocked || !(stage ? count : rows.length)} onClick={() => execute(stage)}>
              {stage ? t("zotero.applySelected") : t("zotero.previewSelected")} · {stage ? count : rows.length}
            </button>
            <button
              onClick={() => {
                // A plan that stays in the host is never carried out without a click here.
                for (const row of rows)
                  if (row.plan && !row.applied && !row.uncertain)
                    void call("sync.cancel", { planId: row.plan.planId }).catch(() => {});
                close();
              }}
            >
              {t("common.close")}
            </button>
          </>
        )}
      </div>

      <strong>
        {t("zotero.selectedRecords")} · {connection.library}
      </strong>
      <p>{t("zotero.batchNote")}</p>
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
                <p>{t("zotero.notReviewed")}</p>
              ) : (
                <>
                  <div>{row.source.title}</div>
                  {!!row.plan.skipped?.length && (
                    <p>
                      {t("zotero.keptInZotero")} · {names(row.plan.skipped)}
                    </p>
                  )}
                  {!!row.plan.retained?.length && (
                    <p>
                      {t("zotero.keptLocal")} · {names(row.plan.retained)}
                    </p>
                  )}
                  {!fields(row.plan).length && <p>{t("zotero.noChanges")}</p>}
                  <dl>
                    {fields(row.plan).map(([field, value]) => {
                      const before = row.plan?.before?.[field];
                      return (
                        <React.Fragment key={field}>
                          <dt title={field}>{citationField(t, field)}</dt>
                          <dd>
                            {Boolean(before) && (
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
                      {t("zotero.conflict")} · {names(row.plan.conflicts)}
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
                      ? t("zotero.acknowledge")
                      : row.plan.conflicts?.length
                        ? t("zotero.overwriteFields")
                        : t("zotero.applyChange")}
                  </label>
                </>
              )}
            </article>
          ))}
      </div>
    </section>
  );
}
