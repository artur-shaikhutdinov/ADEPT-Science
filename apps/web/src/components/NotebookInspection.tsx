import React from "react";
import { inspectNotebook } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";

const previewLimit = 16 * 1024 * 1024;

export function NotebookInspection({ locale }: { locale: Locale }) {
  const t = (key: Parameters<typeof translate>[1]) => translate(locale, key);
  const [view, setView] = React.useState<{ name: string; book: ReturnType<typeof inspectNotebook> }>();
  const [error, setError] = React.useState<"notebook.invalid" | "notebook.size">();
  const [position, setPosition] = React.useState(0);
  const request = React.useRef(0);
  async function open(file: File) {
    const current = ++request.current;
    setError(undefined);
    setView(undefined);
    setPosition(0);
    if (file.size > previewLimit) {
      setError("notebook.size");
      return;
    }
    try {
      const bytes = await file.arrayBuffer();
      if (current === request.current) setView({ name: file.name, book: inspectNotebook(new Uint8Array(bytes)) });
    } catch {
      if (current === request.current) setError("notebook.invalid");
    }
  }
  function download() {
    if (!view) return;
    const link = document.createElement("a");
    link.href = URL.createObjectURL(new Blob([view.book.exportOriginal()], { type: "application/octet-stream" }));
    link.download = view.name.replace(/\.ipynb$/i, "") + ".ipynb";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 30000);
  }
  const cell = view?.book.cells[position];
  return (
    <section className="attempt-card" data-testid={view ? "notebook-inspection" : "notebook-empty"}>
      <strong>{view?.name ?? t("inspector.notebookEmpty")}</strong>
      <p className="muted">{t("notebook.static")}</p>
      <label>
        {t("notebook.open")}
        <input
          style={{ maxWidth: "100%" }}
          type="file"
          accept=".ipynb"
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) void open(file);
          }}
        />
      </label>
      {error && <p role="alert">{t(error)}</p>}
      {view && (
        <>
          <button onClick={download}>{t("notebook.original")}</button>
          {cell ? (
            <>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <button
                  aria-label={t("notebook.prev")}
                  disabled={position === 0}
                  onClick={() => setPosition(position - 1)}
                >
                  ‹
                </button>
                <span>
                  {position + 1} / {view.book.cells.length} · {cell.kind}
                </span>
                <button
                  aria-label={t("notebook.next")}
                  disabled={position + 1 === view.book.cells.length}
                  onClick={() => setPosition(position + 1)}
                >
                  ›
                </button>
              </div>
              <pre style={{ overflow: "auto", maxHeight: "35vh" }}>{cell.source}</pre>
              {cell.outputs.length > 0 && (
                <>
                  <strong>{t("notebook.outputs")}</strong>
                  <pre style={{ overflow: "auto", maxHeight: "30vh" }}>
                    {cell.outputs.map(value => value ?? t("notebook.hidden")).join("\n")}
                  </pre>
                </>
              )}
            </>
          ) : (
            <p>{t("notebook.empty")}</p>
          )}
        </>
      )}
    </section>
  );
}
