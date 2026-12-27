import { ComparisonRefresh } from "./ComparisonRefresh.tsx";
import { PdfReader } from "./PdfReader.tsx";
import { ZoteroPanel } from "./ZoteroPanel.tsx";
import React, { useEffect, useState } from "react";
import { canonicalLocator, formatLocator, type CitationRecord } from "../../../../packages/contracts/src/paper.ts";
import type { Locale, Translate } from "../i18n/index.ts";
import { desktopLibrary } from "../lib/desktopLibrary.ts";
import { citationField } from "../lib/paperLabels.ts";
type Entry = CitationRecord & {
  citationId: string;
  revision: number;
  read: string[];
};
type Props = {
  projectId: string;
  t: Translate;
  locale: Locale;
  rpc: (method: string, p?: any) => Promise<any>;
  insert: (text: string) => void;
  replaceSnapshot: (from: string, to: string, mode: "comparison" | "comparison-current", freeze?: boolean) => number;
  refresh: () => void;
};
export function PaperLibrary({ projectId, t, locale, rpc, insert, refresh, replaceSnapshot }: Props) {
  const [reading, openPdf] = useState<{ citationId: string; digest: string; bytes: Uint8Array }>();
  const native = Boolean(window.adeptDesktop?.library);
  const [snapshots, listSnapshots] = useState<{ snapshotId: string; sequence: number; label: string }[]>([]);
  const [materials, listMaterials] = useState<Record<string, { items: any[]; next: number | null }>>({});
  async function loadMaterials(citationId: string, start = 0) {
    try {
      const page = await rpc("library.attachment.materials", { citationId, start });
      listMaterials(prev => ({ ...prev, [citationId]: page }));
    } catch (e: any) {
      report(e.message);
    }
  }
  const [files, listFiles] = useState<Record<string, any[]>>({});
  const [records, set] = useState<Entry[]>([]),
    [incoming, preview] = useState<CitationRecord[]>([]),
    [text, edit] = useState(""),
    [search, filter] = useState(""),
    [locator, setLocator] = useState(""),
    [typing, setTyping] = useState(false),
    [error, report] = useState("");
  const [key, setKey] = useState(""),
    [title, name] = useState(""),
    [authors, author] = useState(""),
    [year, date] = useState(""),
    [arxiv, setArxiv] = useState(""),
    [doi, identify] = useState("");
  const [comparison, show] = useState<{
    citationId: string;
    revision: number;
    provider: string;
    id: string;
    comparisons: { field: string; local: string; remote: string; status: string }[];
  }>();
  const [pending, checking] = useState("");
  async function verify(c: Entry, provider: string) {
    checking(c.citationId);
    report("");
    show(undefined);
    try {
      show(await rpc("citation.verify", { citationId: c.citationId, expectedRevision: c.revision, provider }));
    } catch (e: any) {
      report(e.message);
    } finally {
      checking("");
    }
  }
  const [offset, page] = useState(0);
  const [total, count] = useState(0);
  const [size, librarySize] = useState(0);
  const generation = React.useRef(0);
  const currentQuery = React.useRef({ search, offset });
  currentQuery.current = { search, offset };
  const limit = 25;
  const load = async () => {
    const id = ++generation.current;
    const response = await rpc("library.search", { ...currentQuery.current, limit });
    if (id !== generation.current) return;
    set(response.items);
    page(response.offset);
    count(response.total);
    librarySize(response.librarySize);
  };
  useEffect(() => {
    const timer = setTimeout(() => load().catch(e => report(e.message)), search ? 80 : 0);
    return () => {
      clearTimeout(timer);
      generation.current++;
    };
  }, [projectId, search, offset]);
  const action = async (method: string, p: object) => {
    try {
      report("");
      const res = await rpc("citation." + method, p);
      if (method === "import.preview") {
        preview(res);
        return;
      }
      await load();
      if (method === "create") preview(old => old.filter(x => x.citeKey !== res.citeKey));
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
  // The page is stored and sent in one form and shown in the language of the interface. While the author types, the field
  // keeps the text as typed.
  const location = canonicalLocator(locator.trim());
  const shownLocation = formatLocator(location, locale);
  const locatePage = (page: string | number) => {
    setTyping(false);
    setLocator(canonicalLocator("p. " + page));
  };
  return (
    <details className="paper-library">
      <summary>
        {t("paper.references")} · {size}
      </summary>
      <details
        onToggle={e => {
          if (e.currentTarget.open)
            rpc("comparison.snapshot.list")
              .then(listSnapshots)
              .catch(e => report(e.message));
        }}
      >
        <summary>{t("paper.abComparisons")}</summary>
        <p>{t("paper.snapshotNote")}</p>
        <p>{t("paper.liveChecksNote")}</p>
        {snapshots.map(s => (
          <div className="p-actions" key={s.snapshotId}>
            <span title={s.snapshotId}>
              {s.label} · #{s.sequence}
            </span>
            <button onClick={() => insert("{{comparison-current:" + s.snapshotId + "}}")}>
              {t("paper.insertLive")}
            </button>
            <button onClick={() => insert("{{comparison:" + s.snapshotId + "}}")}>{t("paper.insertHistorical")}</button>
            <button
              onClick={async () => {
                try {
                  const { report: stored } = await rpc("comparison.snapshot.get", { snapshotId: s.snapshotId });
                  const a = document.createElement("a");
                  a.download = "comparison-" + s.snapshotId + ".json";
                  a.href = URL.createObjectURL(
                    new Blob([JSON.stringify(stored, null, 2)], { type: "application/json" }),
                  );
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
                } catch (e: any) {
                  report(e.message);
                }
              }}
            >
              ↓ JSON
            </button>
            <ComparisonRefresh id={s.snapshotId} t={t} rpc={rpc} replace={replaceSnapshot} />
          </div>
        ))}
      </details>
      <button
        disabled={!size}
        onClick={async () => {
          try {
            const bib = await rpc("citation.exportBibTeX");
            const a = document.createElement("a");
            a.href = URL.createObjectURL(new Blob([bib], { type: "application/x-bibtex;charset=utf-8" }));
            a.download = "references.bib";
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
          } catch (e: any) {
            report(e.message);
          }
        }}
      >
        {t("paper.downloadLibrary")} · BibTeX
      </button>
      {native && (
        <ZoteroPanel
          key={projectId}
          projectId={projectId}
          t={t}
          sources={records}
          lookup={citationId => rpc("citation.get", { citationId })}
          reload={load}
        />
      )}
      <details>
        <summary>{t("paper.addReference")}</summary>
        <div className="p-actions">
          <input value={key} placeholder={t("paper.citeKey")} onChange={e => setKey(e.target.value)} />
          <input value={title} placeholder={t("common.title")} onChange={e => name(e.target.value)} />
          <input value={authors} placeholder={t("paper.authors")} onChange={e => author(e.target.value)} />
          <input value={year} placeholder={t("paper.year")} onChange={e => date(e.target.value)} />
          <input value={doi} placeholder="DOI" onChange={e => identify(e.target.value)} />
          <input placeholder="arXiv ID" value={arxiv} onChange={e => setArxiv(e.target.value)} />
          <button disabled={!key || !title} onClick={() => create({ citeKey: key, title, authors, year, doi, arxiv })}>
            {t("paper.add")}
          </button>
        </div>
        <textarea placeholder="BibTeX" value={text} onChange={e => edit(e.target.value)} />
        <div className="p-actions">
          <input
            type="file"
            accept=".bib"
            multiple
            onChange={async e =>
              edit((await Promise.all(Array.from(e.target.files ?? []).map(f => f.text()))).join("\n"))
            }
          />
          <button onClick={() => action("import.preview", { text })}>{t("paper.previewBibtex")}</button>
        </div>
        {incoming.map((c, i) => (
          <p key={i}>
            {c.citeKey} · {c.title} · {c.authors} ({c.year}){" "}
            <button onClick={() => create(c)}>＋ {t("common.import")}</button>
          </p>
        ))}
      </details>
      <div className="p-actions">
        <input
          data-testid="paper-library-search"
          placeholder={t("common.search")}
          value={search}
          maxLength={512}
          onChange={e => {
            filter(e.target.value);
            page(0);
          }}
        />
        <input
          data-testid="paper-locator"
          placeholder={t("paper.locatorPlaceholder")}
          value={typing ? locator : shownLocation}
          onChange={e => {
            setTyping(true);
            setLocator(e.target.value);
          }}
          onBlur={() => setTyping(false)}
        />
      </div>
      {error && <p role="alert">{error}</p>}
      {(total > limit || search) && (
        <div className="p-actions">
          <button disabled={!offset} onClick={() => page(Math.max(0, offset - limit))}>
            {t("common.previous")}
          </button>
          <span role="status">
            {total ? offset + 1 : 0}–{offset + records.length} / {total}
          </span>
          <button disabled={offset + limit >= total} onClick={() => page(offset + limit)}>
            {t("common.next")}
          </button>
        </div>
      )}
      {records.map(c => (
        <article key={c.citationId}>
          <strong>{c.title}</strong> · {c.authors} {c.year} · @{c.citeKey} · {t("common.rev", { rev: c.revision })}
          {(c.doi || c.arxiv) && (
            <details>
              <summary>{t("paper.compareMetadata")}</summary>
              <p>{t("paper.metadataNote")}</p>
              <div className="p-actions">
                {[...(c.doi ? ["Crossref", "DataCite"] : []), ...(c.arxiv ? ["arXiv"] : [])].map(provider => (
                  <button key={provider} disabled={!!pending} onClick={() => verify(c, provider)}>
                    {provider}
                  </button>
                ))}
                {pending === c.citationId && <span role="status">…</span>}
              </div>
              {comparison?.citationId === c.citationId && comparison.revision === c.revision && (
                <div aria-live="polite">
                  <strong>
                    {comparison.provider} · {comparison.id}
                  </strong>
                  {comparison.comparisons.map(x => (
                    <p key={x.field} style={{ overflowWrap: "anywhere" }}>
                      <b title={x.field}>{citationField(t, x.field)}</b>
                      {" · "}
                      {x.status === "match" ? "✓ " + x.local : (x.local || "—") + " → " + (x.remote || "—")}
                    </p>
                  ))}
                </div>
              )}
            </details>
          )}
          <div className="p-actions">
            {native && (
              <button
                onClick={async () => {
                  try {
                    const added = await desktopLibrary(projectId, "attach", {
                      citationId: c.citationId,
                      expectedRevision: c.revision,
                    });
                    if (added)
                      listFiles(prev => ({
                        ...prev,
                        [c.citationId]: [
                          added,
                          ...(prev[c.citationId] ?? []).filter(x => x.attachmentId !== added.attachmentId),
                        ],
                      }));
                  } catch (e: any) {
                    report(e.message);
                  }
                }}
              >
                ＋ PDF
              </button>
            )}
            <button
              data-testid="paper-attachments"
              onClick={async () => {
                try {
                  const items = await rpc("library.attachment.list", {
                    citationId: c.citationId,
                  });
                  listFiles(prev => ({ ...prev, [c.citationId]: items }));
                  await loadMaterials(c.citationId);
                } catch (e: any) {
                  report(e.message);
                }
              }}
            >
              {t("paper.attachments")}
            </button>
            {materials[c.citationId]?.next != null && (
              <button onClick={() => void loadMaterials(c.citationId, materials[c.citationId]!.next!)}>
                {t("paper.nextMaterials")}
              </button>
            )}
            {materials[c.citationId]?.items.map(material => (
              <details key={material.attachmentId}>
                <summary>
                  {material.kind === "note" ? t("paper.materialNote") : t("paper.materialHighlight")} · {material.key} ·{" "}
                  {t("common.rev", { rev: material.citationRevision })}
                </summary>
                {material.change.page && (
                  <button onClick={() => locatePage(material.change.page)}>
                    {t("paper.useMaterialPage", { page: material.change.page })}
                  </button>
                )}
                <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                  {material.change.note ?? material.change.text}
                </pre>
                {material.change.comment && <p>{material.change.comment}</p>}
              </details>
            ))}
            {files[c.citationId]?.length === 0 && <span>{t("paper.noPdfs")}</span>}
            {files[c.citationId]?.map(file => (
              <button
                key={file.attachmentId}
                data-testid="paper-open-pdf"
                onClick={async () => {
                  try {
                    const { attachmentId, pdfDigest, size } = file;
                    if (size > 64 * 1024 * 1024) throw Error(t("paper.pdfTooLarge"));
                    const out = new Uint8Array(size);
                    for (let offset = 0; offset < size;) {
                      const chunk = await rpc("library.attachment.open", {
                        attachmentId,
                        pdfDigest,
                        offset,
                      });
                      if (chunk.next <= offset || chunk.next > size) throw Error(t("paper.pdfIncomplete"));
                      out.set(
                        Uint8Array.from(atob(chunk.bytes), x => x.charCodeAt(0)),
                        offset,
                      );
                      offset = chunk.next;
                    }
                    if (
                      Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", out)), n =>
                        n.toString(16).padStart(2, "0"),
                      ).join("") !== pdfDigest
                    )
                      throw Error(t("paper.pdfDigestMismatch"));
                    openPdf({ citationId: c.citationId, digest: pdfDigest, bytes: out });
                  } catch (e: any) {
                    report(e.message);
                  }
                }}
              >
                {t("paper.openPdf")} · {t("common.rev", { rev: file.citationRevision })} · {file.pdfDigest.slice(0, 8)}
              </button>
            ))}
            <button
              data-testid="paper-insert-citation"
              disabled={!location || /[\]\n]/.test(location)}
              onClick={() => insert("[@" + c.citeKey + ", " + location + "]")}
            >
              {t("paper.insertCitation")}
            </button>
            <button
              data-testid="paper-confirm-reading"
              disabled={!location || c.read.some(place => canonicalLocator(place) === location)}
              onClick={() =>
                action("confirmReading", {
                  citationId: c.citationId,
                  expectedRevision: c.revision,
                  locator: location,
                })
              }
            >
              {t("paper.confirmReading")} {shownLocation}
            </button>
          </div>
          {reading?.citationId === c.citationId && (
            <>
              <div className="p-actions">
                <button onClick={() => openPdf(undefined)}>{t("paper.closePdf")}</button>
                <button
                  onClick={() => {
                    const a = document.createElement("a");
                    a.href = URL.createObjectURL(new Blob([reading.bytes.slice()], { type: "application/pdf" }));
                    a.download = "source-" + reading.digest.slice(0, 12) + ".pdf";
                    a.click();
                    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
                  }}
                >
                  ↓ PDF
                </button>
              </div>
              <PdfReader
                key={reading.digest}
                positionKey={JSON.stringify([projectId, reading.digest])}
                bytes={reading.bytes}
                t={t}
                onLocate={locatePage}
              />
            </>
          )}
        </article>
      ))}
    </details>
  );
}
