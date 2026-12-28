import React, { useState } from "react";
import type { RpcResultOf, ZoteroPlan } from "../../../../packages/contracts/src/index.ts";
import type { Translate } from "../i18n/index.ts";
import type { LibraryCall, ZoteroConnection } from "../lib/zoteroBatch.ts";

/** A plan, with what the panel says about it. */
export type ShownPlan = ZoteroPlan & {
  direction: "import" | "send";
  /** Left out for a source. */
  kind?: "collection" | "note" | "annotation";
  /** Of a note or a highlight. `child` is empty for a new one. */
  parent?: string;
  citationId?: string;
  child?: string;
};
type Props = {
  t: Translate;
  kind: "note" | "annotation";
  parent: string;
  citationId: string;
  connection: ZoteroConnection;
  call: LibraryCall;
  run: (action: () => Promise<void>) => Promise<void>;
  show: (plan: ShownPlan) => void;
};

export function ZoteroMaterials({ t, kind, parent, citationId, connection, call, run, show }: Props) {
  const [page, setPage] = useState<RpcResultOf<"zotero.material.list">>();
  const [selected, select] = useState("");
  const [text, edit] = useState("");
  const notes = kind === "note";
  const args = { connection, kind, parent };
  const list = (start: number) =>
    run(async () => {
      setPage(await call("material.list", { ...args, start }));
      select("");
    });
  const preview = (direction: "import" | "send") =>
    run(async () => {
      const child = page?.items.find(item => item.key === selected);
      const result = await call("sync.preview", {
        ...args,
        citationId,
        direction,
        ...(child ? { key: child.key, expectedVersion: child.version, server: page?.server } : {}),
        ...(direction === "send" ? { text } : {}),
      });
      show({ ...result, direction, kind, parent, citationId, child: selected });
    });
  return (
    <details className="paper-materials">
      <summary>
        {notes ? t("zotero.notes") : t("zotero.highlights")} · {parent}
      </summary>
      <div className="p-actions">
        <button onClick={() => list(0)}>{t("zotero.loadList")}</button>
        {page?.next != null && <button onClick={() => list(page.next!)}>{t("common.next")}</button>}
        {page && !page.items.length && <span>{t("zotero.noItems")}</span>}
        {!!page?.items.length && (
          <select
            aria-label={t("zotero.materialSelect")}
            style={{ maxWidth: "100%" }}
            value={selected}
            onChange={e => select(e.target.value)}
          >
            <option value="">{notes ? t("zotero.newNote") : t("zotero.chooseHighlight")}</option>
            {page.items.map(item => (
              <option key={item.key} value={item.key}>
                {item.key} · {item.summary}
              </option>
            ))}
          </select>
        )}
        <button disabled={!selected} onClick={() => preview("import")}>
          {t("zotero.previewImport")}
        </button>
      </div>
      {notes && (
        <>
          <textarea
            rows={4}
            maxLength={128000}
            style={{ width: "100%", minWidth: 0 }}
            value={text}
            onChange={e => edit(e.target.value)}
            aria-label={t("zotero.noteText")}
            placeholder={t("zotero.plainText")}
          />
          {selected && <p>{t("zotero.replaceNoteWarning")}</p>}
          <button disabled={!text.trim()} onClick={() => preview("send")}>
            {selected ? t("zotero.previewReplacement") : t("zotero.previewCreation")}
          </button>
        </>
      )}
    </details>
  );
}
