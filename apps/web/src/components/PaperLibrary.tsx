import React, { useEffect, useState } from "react";
import type { CitationRecord } from "../../../../packages/contracts/src/paper.ts";
type Entry = CitationRecord & {
  citationId: string;
  revision: number;
  read: string[];
};
type Props = {
  ru: boolean;
  rpc: (method: string, p?: any) => Promise<any>;
  insert: (text: string) => void;
  refresh: () => void;
};
export function PaperLibrary({ ru, rpc, insert, refresh }: Props) {
  const [records, set] = useState<Entry[]>([]),
    [incoming, preview] = useState<CitationRecord[]>([]),
    [text, edit] = useState(""),
    [search, filter] = useState(""),
    [locator, locate] = useState(""),
    [error, report] = useState("");
  const [key, setKey] = useState(""),
    [title, name] = useState(""),
    [authors, author] = useState(""),
    [year, date] = useState(""),
    [doi, identify] = useState("");
  const load = async () => set(await rpc("library.search"));
  useEffect(() => {
    load().catch((e) => report(e.message));
  }, []);
  const action = async (method: string, p: object) => {
    try {
      report("");
      const res = await rpc("citation." + method, p);
      if (method === "import.preview") {
        preview(res);
        return;
      }
      await load();
      if (method === "create")
        preview((old) => old.filter((x) => x.citeKey !== res.citeKey));
      refresh();
    } catch (e: any) {
      report(e.message);
    }
  };
  const create = (source: Partial<CitationRecord>) =>
    action("create", {
      citationId: crypto.randomUUID(),
      expectedRevision: 0,
      source,
    });
  const location = locator.trim();
  return (
    <details className="paper-library">
      <summary>
        {ru ? "Источники" : "References"} · {records.length}
      </summary>
      <details>
        <summary>{ru ? "Добавить источник" : "Add reference"}</summary>
        <div className="p-actions">
          <input
            value={key}
            placeholder="citeKey"
            onChange={(e) => setKey(e.target.value)}
          />
          <input
            value={title}
            placeholder={ru ? "Название" : "Title"}
            onChange={(e) => name(e.target.value)}
          />
          <input
            value={authors}
            placeholder={ru ? "Авторы" : "Authors"}
            onChange={(e) => author(e.target.value)}
          />
          <input
            value={year}
            placeholder={ru ? "Год" : "Year"}
            onChange={(e) => date(e.target.value)}
          />
          <input
            value={doi}
            placeholder="DOI"
            onChange={(e) => identify(e.target.value)}
          />
          <button
            disabled={!key || !title}
            onClick={() => create({ citeKey: key, title, authors, year, doi })}
          >
            {ru ? "Добавить" : "Add"}
          </button>
        </div>
        <textarea
          placeholder="BibTeX"
          value={text}
          onChange={(e) => edit(e.target.value)}
        />
        <div className="p-actions">
          <input
            type="file"
            accept=".bib"
            multiple
            onChange={async (e) =>
              edit(
                (
                  await Promise.all(
                    Array.from(e.target.files ?? []).map((f) => f.text()),
                  )
                ).join("\n"),
              )
            }
          />
          <button onClick={() => action("import.preview", { text })}>
            {ru ? "Разобрать BibTeX" : "Preview BibTeX"}
          </button>
        </div>
        {incoming.map((c, i) => (
          <p key={i}>
            {c.citeKey} · {c.title} · {c.authors} ({c.year}){" "}
            <button onClick={() => create(c)}>
              ＋ {ru ? "Импорт" : "Import"}
            </button>
          </p>
        ))}
      </details>
      <div className="p-actions">
        <input
          placeholder={ru ? "Поиск" : "Search"}
          value={search}
          onChange={(e) => filter(e.target.value)}
        />
        <input
          placeholder={
            ru ? "Место в источнике, например §5" : "Locator, e.g. §5"
          }
          value={locator}
          onChange={(e) => locate(e.target.value)}
        />
      </div>
      {error && <p role="alert">{error}</p>}
      {records
        .filter((c) =>
          [c.title, c.citeKey, c.authors, c.doi]
            .join(" ")
            .toLowerCase()
            .includes(search.toLowerCase()),
        )
        .slice(0, 100)
        .map((c) => (
          <article key={c.citationId}>
            <strong>{c.title}</strong> · {c.authors} {c.year} · @{c.citeKey} ·
            rev {c.revision}
            <div className="p-actions">
              <button
                disabled={!location || /[\]\n]/.test(location)}
                onClick={() => insert("[@" + c.citeKey + ", " + location + "]")}
              >
                {ru ? "Вставить ссылку" : "Insert citation"}
              </button>
              <button
                disabled={!location || c.read.includes(location)}
                onClick={() =>
                  action("confirmReading", {
                    citationId: c.citationId,
                    expectedRevision: c.revision,
                    locator: location,
                  })
                }
              >
                {ru ? "Подтверждаю прочтение" : "I have read this passage"}{" "}
                {location}
              </button>
            </div>
          </article>
        ))}
    </details>
  );
}
