import React, { useState } from "react";

type Child = { key: string; version: number; summary: string };
type Page = { items: Child[]; next: number | null; server: string };
type Props = {
  ru: boolean;
  kind: "note" | "annotation";
  parent: string;
  citationId: string;
  connection: { channel: string; library: string };
  call: (action: string, p: object) => Promise<any>;
  run: (action: () => Promise<void>) => Promise<void>;
  show: (plan: unknown) => void;
};

export function ZoteroMaterials({ ru, kind, parent, citationId, connection, call, run, show }: Props) {
  const [page, setPage] = useState<Page>();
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
        {notes ? (ru ? "Заметки" : "Notes") : ru ? "Выделения PDF" : "PDF highlights"} · {parent}
      </summary>
      <div className="p-actions">
        <button onClick={() => list(0)}>{ru ? "Получить список" : "Load list"}</button>
        {page?.next != null && <button onClick={() => list(page.next!)}>{ru ? "Далее" : "Next"}</button>}
        {page && !page.items.length && <span>{ru ? "Здесь нет записей" : "No items here"}</span>}
        {!!page?.items.length && (
          <select
            aria-label={ru ? "Материал Zotero" : "Zotero material"}
            style={{ maxWidth: "100%" }}
            value={selected}
            onChange={e => select(e.target.value)}
          >
            <option value="">
              {notes ? (ru ? "Новая заметка" : "New note") : ru ? "Выберите выделение" : "Choose highlight"}
            </option>
            {page.items.map(item => (
              <option key={item.key} value={item.key}>
                {item.key} · {item.summary}
              </option>
            ))}
          </select>
        )}
        <button disabled={!selected} onClick={() => preview("import")}>
          {ru ? "Просмотр импорта" : "Preview import"}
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
            aria-label={ru ? "Текст заметки" : "Note text"}
            placeholder={ru ? "Обычный текст" : "Plain text"}
          />
          {selected && (
            <p>
              {ru
                ? "Замена всего содержимого выбранной заметки, включая форматирование."
                : "Replaces the entire selected note, including formatting."}
            </p>
          )}
          <button disabled={!text.trim()} onClick={() => preview("send")}>
            {selected
              ? ru
                ? "Просмотр замены"
                : "Preview replacement"
              : ru
                ? "Просмотр создания"
                : "Preview creation"}
          </button>
        </>
      )}
    </details>
  );
}
