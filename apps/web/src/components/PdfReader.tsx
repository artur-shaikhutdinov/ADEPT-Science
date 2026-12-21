import React, { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy, PDFDocumentLoadingTask, RenderTask } from "pdfjs-dist";

const clean = (text: string) => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();

export function PdfReader({
  bytes,
  ru,
  onLocate,
  positionKey,
}: {
  positionKey: string;
  bytes: Uint8Array;
  ru: boolean;
  onLocate?: (page: number) => void;
}) {
  const storageKey = "adept.pdfPosition.v1:" + positionKey;
  const viewport = useRef<HTMLDivElement>(null);
  const [width, resize] = useState(0);
  const [drawn, markDrawn] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => resize(Math.floor(entry.contentRect.width)));
    observer.observe(viewport.current!);
    return () => observer.disconnect();
  }, []);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [doc, loaded] = useState<PDFDocumentProxy>();
  const [page, go] = useState(1),
    [zoom, scale] = useState(1);
  const [error, fail] = useState(""),
    [query, edit] = useState(""),
    [result, show] = useState("");
  const [searching, busy] = useState(false);
  const generation = useRef(0);
  useEffect(() => {
    let task: PDFDocumentLoadingTask | undefined,
      disposed = false;
    async function open() {
      // Both modules are local resources. Supplying bytes precludes PDF URL requests.
      const moduleUrl = new URL("./pdf.mjs", document.baseURI).href;
      const pdf: typeof import("pdfjs-dist") = await import(moduleUrl);
      if (disposed) return;
      pdf.GlobalWorkerOptions.workerSrc = new URL("./pdf.worker.mjs", document.baseURI).href;
      task = pdf.getDocument({
        data: bytes.slice(),
        useWorkerFetch: false,
        useWasm: false,
        enableXfa: false,
        maxImageSize: 16_000_000,
        stopAtErrors: true,
      });
      task.onPassword = () => {
        if (!disposed) fail(ru ? "PDF защищён паролем" : "Password-protected PDF");
        void task?.destroy();
      };
      const documentPdf = await task.promise;
      if (disposed) return;
      try {
        const saved = JSON.parse(localStorage.getItem(storageKey) ?? "null");
        if (Number.isInteger(saved?.page) && saved.page >= 1 && saved.page <= documentPdf.numPages) go(saved.page);
        if ([1, 1.5, 2, 3].includes(saved?.zoom)) scale(saved.zoom);
      } catch {
        /* Session-only view when storage is unavailable. */
      }
      loaded(documentPdf);
    }
    open().catch(e => {
      if (!disposed) fail(e.message);
    });
    return () => {
      disposed = true;
      generation.current++;
      void task?.destroy();
    };
  }, [bytes, storageKey]);
  useEffect(() => {
    if (!doc) return;
    try {
      localStorage.setItem(storageKey, JSON.stringify({ page, zoom }));
    } catch {}
  }, [doc, page, zoom, storageKey]);
  useEffect(() => {
    viewport.current?.scrollTo(0, 0);
  }, [page]);
  useEffect(() => {
    if (!doc || !width) return;
    let task: RenderTask | undefined,
      disposed = false;
    const el = canvas.current!;
    async function draw(pdf: PDFDocumentProxy) {
      fail("");
      markDrawn(0);
      const p = await pdf.getPage(page);
      if (disposed) return;
      const bounds = p.getViewport({ scale: 1 });
      if (!Number.isFinite(bounds.width + bounds.height) || bounds.width <= 0 || bounds.height <= 0)
        throw Error("Invalid PDF page");
      const factor = Math.min(
        (zoom * width * Math.min(2, window.devicePixelRatio || 1)) / bounds.width,
        4096 / Math.max(bounds.width, bounds.height),
      );
      const viewport = p.getViewport({ scale: factor });
      el.width = Math.max(1, Math.ceil(viewport.width));
      el.height = Math.max(1, Math.ceil(viewport.height));
      task = p.render({ canvas: el, viewport, annotationMode: 0 });
      await task.promise;
      if (!disposed) markDrawn(page);
      p.cleanup();
    }
    draw(doc).catch(e => {
      if (!disposed) fail(e.message);
    });
    return () => {
      disposed = true;
      task?.cancel();
    };
  }, [doc, page, zoom, width]);
  async function search() {
    const text = clean(query);
    if (!doc || !text) return;
    const id = ++generation.current;
    busy(true);
    show("");
    try {
      for (let i = 0; i < doc.numPages; i++) {
        const n = 1 + ((page - 1 + i + (result ? 1 : 0)) % doc.numPages);
        const p = await doc.getPage(n);
        if (id !== generation.current) return;
        const content = await p.getTextContent();
        if (id !== generation.current) return;
        const line = clean(content.items.map(x => ("str" in x ? x.str : "")).join(" "));
        if (n !== page) p.cleanup();
        const offset = line.indexOf(text);
        if (offset >= 0) {
          go(n);
          show("…" + line.slice(Math.max(0, offset - 45), offset + text.length + 45) + "…");
          return;
        }
      }
      show(ru ? "Не найдено" : "No matches");
    } catch (e: any) {
      if (id === generation.current) fail(e.message);
    } finally {
      if (id === generation.current) busy(false);
    }
  }
  return (
    <div
      style={{ minWidth: 0, maxWidth: "100%", overflowWrap: "anywhere" }}
      data-testid="paper-reader"
      data-page={drawn}
      data-pages={doc?.numPages}
    >
      <div className="p-actions">
        <button
          disabled={page <= 1}
          onClick={() => go(page - 1)}
          aria-label={ru ? "Предыдущая страница" : "Previous page"}
        >
          ‹
        </button>
        <input
          aria-label={ru ? "Страница" : "Page"}
          style={{ width: 72 }}
          type="number"
          min={1}
          max={doc?.numPages}
          value={page}
          onChange={e => {
            const n = e.target.valueAsNumber;
            if (doc && Number.isInteger(n) && n > 0 && n <= doc.numPages) go(n);
          }}
        />
        <span>/ {doc?.numPages ?? "…"}</span>
        <button
          data-testid="pdf-next"
          disabled={!doc || page >= doc.numPages}
          onClick={() => go(page + 1)}
          aria-label={ru ? "Следующая страница" : "Next page"}
        >
          ›
        </button>
        <select aria-label={ru ? "Масштаб" : "Zoom"} value={zoom} onChange={e => scale(Number(e.target.value))}>
          {[1, 1.5, 2, 3].map(z => (
            <option key={z} value={z}>
              {z * 100}%
            </option>
          ))}
        </select>
        {onLocate && (
          <button disabled={!doc} onClick={() => onLocate(page)}>
            {ru ? "Указать страницу" : "Use page"}
          </button>
        )}
      </div>
      <div className="p-actions">
        <input
          type="search"
          placeholder={ru ? "Найти в PDF" : "Find in PDF"}
          value={query}
          onChange={e => {
            generation.current++;
            busy(false);
            show("");
            edit(e.target.value);
          }}
          onKeyDown={e => {
            if (e.key === "Enter") {
              e.preventDefault();
              void search();
            }
          }}
        />
        <button
          disabled={!doc || !query.trim()}
          onClick={() => {
            if (searching) {
              generation.current++;
              busy(false);
            } else void search();
          }}
        >
          {searching ? (ru ? "Отмена" : "Cancel") : ru ? "Найти далее" : "Find next"}
        </button>
      </div>
      <span role="status">{result}</span>
      {error && <p role="alert">{error}</p>}
      <div ref={viewport} style={{ overflow: "auto", maxHeight: "65vh", scrollbarGutter: "stable" }}>
        <canvas
          ref={canvas}
          style={{ display: "block", width: zoom * 100 + "%", maxWidth: "none" }}
          aria-label={(ru ? "Страница " : "Page ") + page}
        />
      </div>
    </div>
  );
}
