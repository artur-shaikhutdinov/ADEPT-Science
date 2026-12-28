import React, { useEffect, useRef, useState } from "react";
import type { Locale } from "../i18n/index.ts";
import type {
  ManuscriptSummary,
  ManuscriptView,
  RpcEvtFrame,
  RpcResultOf,
  TexStatus,
} from "../../../../packages/contracts/src/index.ts";
import { useTranslate } from "../hooks/useTranslate.ts";
import { requestsOf, type Params, type Send } from "../lib/dispatcher.ts";
import { errorText } from "../lib/errorText.ts";
import { optionOf } from "../lib/optionOf.ts";
import type { WsTransportClient } from "../transport/client.ts";
import type { DeskValue } from "./ScientificWorkspace.tsx";
import { EditorView, basicSetup } from "codemirror";
import { markdown } from "@codemirror/lang-markdown";
import { autocompletion } from "@codemirror/autocomplete";

// Adds the formulas to the nodes of a Markdown tree.
import type {} from "mdast-util-math";
import katex from "katex";
import {
  templates,
  manuscriptTree,
  displayFormula,
  formatLocator,
  previewSource,
  manuscriptOutline,
  templateNames,
  scan,
} from "../../../../packages/contracts/src/paper.ts";
import "./papers.css";
import { bindingStatus, manuscriptAction, manuscriptIssue } from "../lib/paperLabels.ts";
import { desktopLibrary } from "../lib/desktopLibrary.ts";
import { libraryPage } from "../lib/libraryPage.ts";
import { TexCancelled } from "../lib/texRun.ts";
import { setAlert, setNotice } from "../store/banners.ts";
import { openProjectId } from "../store/projectData.ts";
import { runTex, useTexRuns } from "../store/texRuns.ts";
import { PaperFolderExport } from "./PaperFolderExport.tsx";
import { PdfReader } from "./PdfReader.tsx";
import { PaperConflict } from "./PaperConflict.tsx";
import { PaperLibrary } from "./PaperLibrary.tsx";

/** The desk of an open project. */
type OpenDesk = DeskValue & { pid: string; client: WsTransportClient };
const MODES = ["draft", "final"] as const;
type Mode = (typeof MODES)[number];
/** Another window or the host has changed something in this project. */
const changes = (ev: RpcEvtFrame, projectId: string) =>
  ev.topic === "journal.event" && (ev.payload as { projectId?: string } | null)?.projectId === projectId;
function openDoc(d: OpenDesk, id: string, title: string) {
  d.open({
    projectId: d.pid,
    kind: "manuscript",
    digest: id,
    artifactId: id,
    label: title,
  });
}
const meta = (v: Pick<ManuscriptView, "manuscriptId" | "revision" | "baseDigest">) => ({
  expectedRevision: v.revision,
  baseDigest: v.baseDigest,
  manuscriptId: v.manuscriptId,
});
const fields = ({ title, authors, template, language, text }: ManuscriptView) => ({
  title,
  authors,
  template,
  language,
  text,
});
export function Papers({ desk: d }: { desk: OpenDesk }) {
  const rpc = requestsOf(d.client, d.pid),
    t = useTranslate(d.locale);
  const [list, set] = useState<ManuscriptSummary[]>([]),
    [title, name] = useState(""),
    [err, error] = useState(""),
    [imrad, outline] = useState(false);
  const refresh = () =>
    rpc("manuscript.document.list")
      .then(set)
      .catch(e => error(errorText(t, e)));
  useEffect(() => {
    void refresh();
    const stop = d.client.onEvent(ev => {
      if (changes(ev, d.pid)) void refresh();
    });
    return () => stop();
  }, [d.pid, d.current?.key, d.client]);
  async function create(text?: string, filename?: string) {
    const manuscriptId = crypto.randomUUID(),
      label = title.trim() || filename || t("paper.newManuscript");
    try {
      await rpc("manuscript.document.create", {
        manuscriptId,
        expectedRevision: 0,
        document: {
          title: label,
          language: d.locale,
          text:
            text ??
            (imrad
              ? [
                  t("paper.imradIntroduction"),
                  t("paper.imradMethods"),
                  t("paper.imradResults"),
                  t("paper.imradDiscussion"),
                ]
                  .map(s => "# " + s + "\n\n")
                  .join("")
              : ""),
        },
      });
      name("");
      await refresh();
      openDoc(d, manuscriptId, label);
    } catch (e) {
      error(errorText(t, e));
    }
  }
  const a = d.current?.left;
  return (
    <section className="papers" data-testid="papers">
      <h3>{t("paper.manuscripts")}</h3>
      <input placeholder={t("common.title")} value={title} onChange={e => name(e.target.value)} />
      <div className="p-actions">
        <button data-testid="paper-create" onClick={() => create()}>
          ＋ {t("paper.create")}
        </button>
        <label>
          <input type="checkbox" checked={imrad} onChange={e => outline(e.target.checked)} /> IMRaD
        </label>
        <label className="p-file">
          ↑ Markdown
          <input
            type="file"
            hidden
            accept=".md"
            onChange={async e => {
              const f = e.target.files?.[0];
              if (f) await create(await f.text(), f.name);
            }}
          />
        </label>
      </div>
      {list.map(v => (
        <article key={v.manuscriptId}>
          <strong>{v.title}</strong> · {t("common.rev", { rev: v.revision })} {v.archived && "· " + t("paper.archived")}
          <details>
            <summary>{t("paper.manageDocument")}</summary>
            <form
              className="p-actions"
              onSubmit={async e => {
                e.preventDefault();
                const form = new FormData(e.currentTarget);
                const action = (e.nativeEvent as SubmitEvent).submitter?.getAttribute("value");
                if (!action) return;
                try {
                  const doc = await rpc("manuscript.document.get", {
                    manuscriptId: v.manuscriptId,
                  });
                  if (doc.revision !== v.revision) {
                    await refresh();
                    throw Error(t("paper.revisionChanged"));
                  }
                  const draft = await rpc("manuscript.draft.get", {
                    manuscriptId: v.manuscriptId,
                  });
                  if (draft?.baseDigest === doc.baseDigest && draft.text !== doc.text)
                    throw Error(t("paper.saveEditsFirst"));
                  const values = {
                    ...fields(doc),
                    title: String(form.get("title")),
                    authors: String(form.get("authors")),
                  };
                  const head = meta(doc);
                  if (action === "duplicate")
                    await rpc("manuscript.document.duplicate", {
                      ...head,
                      newId: crypto.randomUUID(),
                      title: values.title,
                    });
                  else if (action === "update") await rpc("manuscript.document.update", { ...head, document: values });
                  else if (action === "restore") await rpc("manuscript.document.restore", head);
                  else await rpc("manuscript.document.archive", head);
                  await refresh();
                } catch (err) {
                  error(errorText(t, err));
                }
              }}
            >
              <input name="title" required defaultValue={v.title} aria-label={t("common.title")} />
              <input name="authors" defaultValue={v.authors} placeholder={t("paper.authors")} />
              <button value="update">{t("common.save")}</button>
              <button value="duplicate">{t("paper.duplicate")}</button>
              <button value={v.archived ? "restore" : "archive"}>
                {v.archived ? t("paper.restore") : t("paper.archive")}
              </button>
            </form>
          </details>
          <div className="p-actions">
            <button data-testid={"paper-open-" + v.manuscriptId} onClick={() => openDoc(d, v.manuscriptId, v.title)}>
              ↖ {t("stand.Openincenter")}
            </button>
            {a?.attemptId && a?.artifactId && a.projectId === d.pid && (
              <button
                onClick={async () => {
                  try {
                    const doc = await rpc("manuscript.document.get", {
                      manuscriptId: v.manuscriptId,
                    });
                    const draft = await rpc("manuscript.draft.get", {
                      manuscriptId: v.manuscriptId,
                    });
                    if (draft?.baseDigest === doc.baseDigest && draft.text !== doc.text)
                      throw Error(t("paper.saveDraftFirst"));
                    await rpc("manuscript.bind", {
                      ...meta(doc),
                      binding: {
                        key: "r-" + crypto.randomUUID().slice(0, 8),
                        attemptId: a.attemptId,
                        artifactId: a.artifactId,
                      },
                    });
                    openDoc(d, v.manuscriptId, v.title);
                  } catch (e) {
                    error(errorText(t, e));
                  }
                }}
              >
                ＋ {a.label}
              </button>
            )}
          </div>
        </article>
      ))}
      {err && <p role="alert">{err}</p>}
    </section>
  );
}
type MdRoot = ReturnType<typeof manuscriptTree>;
type MdNode = MdRoot | MdRoot["children"][number];
type MdRow = Extract<MdNode, { type: "table" }>["children"][number];
const Preview = React.memo(function Preview({ source }: { source: string }) {
  function render(n: MdNode, i: number): React.ReactNode {
    if (n.type === "math" || n.type === "inlineMath")
      return (
        <span
          key={i}
          dangerouslySetInnerHTML={{
            __html: katex.renderToString(n.value, {
              trust: false,
              throwOnError: false,
              displayMode: displayFormula(source, n),
              maxExpand: 300,
              maxSize: 10,
            }),
          }}
        />
      );
    if (n.type === "table") {
      const cells = (r: MdRow, header: boolean) =>
        n.align?.map((align, j) =>
          React.createElement(
            header ? "th" : "td",
            { key: j, scope: header ? "col" : undefined, style: { textAlign: align ?? "left" } },
            r.children[j]?.children.map(render),
          ),
        );
      return (
        <table key={i}>
          <thead>
            <tr>{cells(n.children[0], true)}</tr>
          </thead>
          <tbody>
            {n.children.slice(1).map((r, k) => (
              <tr key={k}>{cells(r, false)}</tr>
            ))}
          </tbody>
        </table>
      );
    }
    const tag =
      (
        {
          root: "div",
          paragraph: "p",
          heading: "h" + (n.type === "heading" ? n.depth : ""),
          emphasis: "em",
          strong: "strong",
          list: n.type === "list" && n.ordered ? "ol" : "ul",
          listItem: "li",
          blockquote: "blockquote",
          code: "pre",
          inlineCode: "code",
          break: "br",
        } as Record<string, string>
      )[n.type] || "span";
    const content = "children" in n ? n.children.map(render) : "value" in n ? n.value : "alt" in n ? n.alt : undefined;
    return React.createElement(tag, { key: i }, content);
  }
  return <div className="p-preview">{render(manuscriptTree(source), 0)}</div>;
});
/** Why the offline build is unavailable. The host's own reason is technical English; it is shown in the title. */
const texUnavailable = (reason?: string) =>
  reason?.includes("configuration directory") ? "paper.texConfigDenied" : "paper.texUnavailable";
/** Opens the part with the cancel button of a run that goes on, when the view of its manuscript is shown again. */
const showsRun = (running: boolean) => (el: HTMLDetailsElement | null) => {
  if (el && running) el.open = true;
};
function PaperPdf({
  projectId,
  v,
  rpc,
  locale,
  dirty,
}: {
  v: ManuscriptView;
  rpc: Send;
  locale: Locale;
  dirty: boolean;
  projectId: string;
}) {
  const t = useTranslate(locale);
  const [status, setStatus] = useState<TexStatus>(),
    [working, start] = useState(""),
    [failure, report] = useState(""),
    [pdf, setPdf] = useState<{ url: string; bytes: Uint8Array; revision: number; mode: string }>();
  const run = useTexRuns(runs => runs[projectId]);
  const compiling = run?.for === "preview" && run.manuscriptId === v.manuscriptId;
  const [box] = useState(() => showsRun(compiling));
  useEffect(
    () => () => {
      if (pdf) URL.revokeObjectURL(pdf.url);
    },
    [pdf],
  );
  async function perform(mode: Mode | "status") {
    report("");
    start(mode);
    try {
      if (mode === "status") {
        setStatus(await rpc("tex.status"));
        return;
      }
      const result = await runTex(
        projectId,
        { manuscriptId: v.manuscriptId, for: "preview" },
        () => rpc("tex.cancel"),
        () => rpc("tex.compile", { ...meta(v), mode }),
      );
      const bytes = Uint8Array.from(atob(result.pdf), x => x.charCodeAt(0));
      const sum = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), n =>
        n.toString(16).padStart(2, "0"),
      ).join("");
      if (sum !== result.digest) throw Error(t("paper.pdfDigestMismatch"));
      setPdf({
        bytes,
        url: URL.createObjectURL(new Blob([bytes], { type: "application/pdf" })),
        revision: result.revision,
        mode,
      });
    } catch (e) {
      report(e instanceof TexCancelled ? t("paper.pdfCancelled") : errorText(t, e));
    } finally {
      start("");
    }
  }
  return (
    <details className="paper-pdf" ref={box}>
      <summary data-testid="paper-pdf-toggle">PDF · Tectonic</summary>
      <div className="p-actions">
        <button data-testid="paper-pdf-status" disabled={!!working} onClick={() => perform("status")}>
          {t("paper.checkOfflineCompilation")}
        </button>
        {status && (
          <span role="status" title={status.available ? undefined : status.reason}>
            {t(status.available ? "paper.texAvailable" : texUnavailable(status.reason))}
          </span>
        )}
        {status?.available &&
          MODES.map((mode, i) => (
            <button
              key={mode}
              data-testid={"paper-pdf-" + mode}
              disabled={!!working || !!run || dirty || (mode === "final" && !v.allowed)}
              onClick={() => perform(mode)}
            >
              {[t("paper.draftPdf"), t("paper.finalPdf")][i]}
            </button>
          ))}
        {working === "status" && <span role="status">{t("paper.checking")}</span>}
        {compiling && (
          <button data-testid="paper-pdf-cancel" onClick={() => run.cancel().catch(e => report(errorText(t, e)))}>
            {t("common.cancelOperation")}
          </button>
        )}
        {failure && <span role="alert">{failure}</span>}
        {pdf && (
          <a href={pdf.url} download={"manuscript-r" + pdf.revision + "-" + pdf.mode + ".pdf"}>
            ↓ PDF · {t("common.rev", { rev: pdf.revision })} · {t(pdf.mode === "draft" ? "paper.draft" : "paper.final")}
          </a>
        )}
      </div>
      {pdf && (
        <PdfReader
          key={pdf.url}
          positionKey={JSON.stringify([projectId, v.manuscriptId, pdf.revision, pdf.mode])}
          bytes={pdf.bytes}
          t={t}
        />
      )}
    </details>
  );
}
export function Editor({ desk: d, id }: { desk: OpenDesk; id: string }) {
  const rpc = requestsOf(d.client, d.pid),
    t = useTranslate(d.locale),
    who = { manuscriptId: id };
  const [v, set] = useState<ManuscriptView>(),
    [text, edit] = useState(""),
    [mode, show] = useState("both"),
    [err, error] = useState(""),
    [busy, lock] = useState(false),
    [history, versions] = useState<RpcResultOf<"manuscript.revision.list">>([]);
  const texRun = useTexRuns(runs => runs[d.pid]);
  /** The export that makes a PDF of this manuscript. */
  const exporting = texRun?.manuscriptId === id && texRun.for !== "preview" ? texRun : undefined;
  const [sourceBox] = useState(() => showsRun(!!exporting));
  const onScreen = useRef(false);
  useEffect(() => {
    onScreen.current = true;
    return () => void (onScreen.current = false);
  }, []);
  const [merge, compare] = useState<
    React.ComponentProps<typeof PaperConflict>["snapshot"] & { remote: ManuscriptView }
  >();
  const [generation, resetEditor] = useState(0);
  const layout = useRef<HTMLDivElement>(null);
  const el = useRef<HTMLDivElement>(null),
    cm = useRef<EditorView | null>(null),
    fp = useRef<string | undefined>(undefined),
    queue = useRef(Promise.resolve()),
    latest = useRef(""),
    dirty = useRef(false),
    save = useRef<() => void>(() => {});
  const load = async () => {
    const doc = await rpc("manuscript.document.get", who),
      draft = await rpc("manuscript.draft.get", who);
    const s = draft?.baseDigest === doc.baseDigest ? draft.text : doc.text;
    fp.current = draft?.fp;
    latest.current = s;
    dirty.current = false;
    set(doc);
    edit(s);
  };
  useEffect(() => {
    load().catch(e => error(errorText(t, e)));
  }, [id]);
  useEffect(() => {
    if (!v) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const stop = d.client.onEvent(ev => {
      if (ev.topic !== "journal.event" || (!changes(ev, d.pid) && !v.text.includes("{{comparison-current:"))) return;
      clearTimeout(timer);
      timer = setTimeout(async () => {
        try {
          const snapshot = await rpc("manuscript.document.get", who);
          if (disposed) return;
          // Re-evaluate evidence without replacing the CodeMirror buffer or undo history.
          if (snapshot.baseDigest === v.baseDigest) set(snapshot);
          else if (latest.current === v.text && !dirty.current) {
            latest.current = snapshot.text;
            set(snapshot);
            edit(snapshot.text);
          } else if (!busy) error(t("paper.newRevisionAvailable"));
        } catch (e) {
          if (!disposed) error(errorText(t, e));
        }
      }, 100);
    });
    return () => {
      disposed = true;
      clearTimeout(timer);
      stop();
    };
  }, [id, v?.baseDigest, d.client, d.pid]);
  function flush() {
    if (!dirty.current || !v) return;
    const s = latest.current;
    dirty.current = false;
    queue.current = queue.current
      .then(async () => {
        const draft = await rpc("manuscript.draft.save", {
          ...meta(v),
          text: s,
          previous: fp.current,
        });
        fp.current = draft.fp;
      })
      .catch(e => {
        dirty.current = true;
        error(errorText(t, e));
      });
  }
  useEffect(() => {
    if (!v || !el.current) return;
    const editor = new EditorView({
      parent: el.current,
      doc: latest.current,
      extensions: [
        basicSetup,
        markdown(),
        EditorView.lineWrapping,
        autocompletion({
          override: [
            ctx => {
              const ref = ctx.matchBefore(/\[@[\p{L}\p{N}_.-]*/u);
              if (ref)
                return (
                  libraryPage(rpc, { search: ref.text.slice(2), limit: 25 })
                    .then(({ items }) =>
                      ctx.aborted
                        ? null
                        : {
                            from: ref.from,
                            to: ctx.pos + (ctx.state.sliceDoc(ctx.pos, ctx.pos + 1) === "]" ? 1 : 0),
                            filter: false,
                            options: items.map(s => ({
                              label: "[@" + s.citeKey + "]",
                              detail: s.title,
                              type: "reference",
                            })),
                          },
                    )
                    // Typing goes on without suggestions.
                    .catch(() => null)
                );
              const w = ctx.matchBefore(/\{\{[\p{L}\p{N}_.:-]*/u);
              return w
                ? {
                    from: w.from,
                    options: [
                      ...v.bindings.flatMap(b =>
                        ["figure", "table"].includes(b.kind)
                          ? [{ label: "{{" + b.kind + ":" + b.key + "}}" }, { label: "{{ref:" + b.key + "}}" }]
                          : [{ label: "{{result:" + b.key + "}}" }],
                      ),
                      { label: "{{equation:key}}", detail: t("paper.equationKeyHint") },
                      ...scan(ctx.state.doc.toString())
                        .filter(t => t.type === "equation")
                        .map(t => ({ label: "{{eqref:" + t.key + "}}" })),
                    ],
                  }
                : null;
            },
          ],
        }),
        EditorView.updateListener.of(update => {
          if (update.docChanged) {
            dirty.current = true;
            latest.current = update.state.doc.toString();
            edit(latest.current);
          }
        }),
      ],
    });
    cm.current = editor;
    const key = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        save.current();
      }
    };
    window.addEventListener("keydown", key);
    const checkpoint = setInterval(() => {
      if (latest.current !== v.text) save.current();
    }, 60000);
    return () => {
      flush();
      clearInterval(checkpoint);
      window.removeEventListener("keydown", key);
      editor.destroy();
    };
  }, [v?.baseDigest, generation]);
  useEffect(() => {
    if (mode !== "both") return;
    const source = cm.current?.scrollDOM;
    const preview = layout.current?.querySelector<HTMLElement>(".p-preview");
    if (!source || !preview) return;
    const pending = new WeakMap<HTMLElement, number>();
    const sync = (from: HTMLElement, to: HTMLElement) => () => {
      const last = pending.get(from);
      pending.delete(from);
      if (last !== undefined && Math.abs(last - from.scrollTop) < 1) return;
      const range = from.scrollHeight - from.clientHeight;
      if (!range || !to.clientHeight) return;
      to.scrollTop = ((to.scrollHeight - to.clientHeight) * from.scrollTop) / range;
      pending.set(to, to.scrollTop);
    };
    const left = sync(source, preview),
      right = sync(preview, source);
    source.addEventListener("scroll", left);
    preview.addEventListener("scroll", right);
    left();
    return () => {
      source.removeEventListener("scroll", left);
      preview.removeEventListener("scroll", right);
    };
  }, [v?.baseDigest, generation, mode]);
  useEffect(() => {
    const timer = setTimeout(flush, 750);
    return () => clearTimeout(timer);
  }, [text, v]);
  /**
   * Changes the document as the user sees it and loads it again. Without `saves` it must have no unsaved text; without
   * `reloads` the work only reads.
   */
  async function act(
    work: (head: ReturnType<typeof meta>) => Promise<unknown>,
    { saves = false, reloads = true }: { saves?: boolean; reloads?: boolean } = {},
  ) {
    if (!v || busy || merge) return;
    lock(true);
    error("");
    try {
      flush();
      await queue.current;
      if (dirty.current) throw Error(t("paper.saveConflict"));
      const s = latest.current;
      if (!saves && s !== v.text) throw Error(t("paper.saveEditsFirst"));
      await work(meta(v));
      if (!reloads) return;
      if (latest.current !== s) throw Error(t("paper.editsChangedDuringSave"));
      await load();
    } catch (e) {
      error(errorText(t, e));
    } finally {
      lock(false);
    }
  }
  const download = (format: Params<"manuscript.export.source">["format"], mode: Mode) =>
    act(
      async head => {
        const res = await rpc("manuscript.export.source", { ...head, format, mode });
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([res.content], { type: "text/plain;charset=utf-8" }));
        link.download = "manuscript-r" + res.revision + "-" + mode + "." + res.format;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
      },
      { reloads: false },
    );
  const showHistory = () =>
    act(
      async head => {
        versions(await rpc("manuscript.revision.list", head));
        show("history");
      },
      { reloads: false },
    );
  /** Saves the document with its data as a folder, which the user chooses in the main process. */
  async function publish(group: Mode, includePdf: boolean) {
    if (!v) return;
    const save = () => desktopLibrary(d.pid, "publish", { ...meta(v), mode: group, includePdf });
    /** The user may have left this view while the export was running. */
    const tell = (message: string, show: typeof setNotice) => {
      if (onScreen.current) error(message);
      else if (openProjectId() === d.pid) show(message, d.pid);
    };
    lock(true);
    error("");
    try {
      const what = { manuscriptId: id, for: group };
      const receipt = await (includePdf ? runTex(d.pid, what, () => rpc("tex.cancel"), save) : save());
      if (receipt) tell(t("paper.published", { id: receipt.publicationId.slice(0, 12) }), setNotice);
    } catch (e) {
      if (e instanceof TexCancelled) tell(t("paper.exportCancelled"), setNotice);
      else tell(errorText(t, e), setAlert);
    } finally {
      lock(false);
    }
  }
  async function reconcile(merged?: string) {
    if (!v) return;
    lock(true);
    try {
      await queue.current;
      if (merged === undefined) {
        const remote = await rpc("manuscript.document.get", who);
        const draft = await rpc("manuscript.draft.get", who);
        compare({ base: v.text, local: latest.current, remote, draft: draft ?? undefined });
        return;
      }
      if (!merge || merge.local !== latest.current) throw Error(t("paper.localTextChanged"));
      const saved = await rpc("manuscript.draft.save", {
        ...meta(merge.remote),
        text: merged,
        previous: merge.draft?.fp,
      });
      if (merge.local !== latest.current) throw Error(t("paper.localTextChanged"));
      fp.current = saved.fp;
      dirty.current = false;
      latest.current = merged;
      edit(merged);
      set(merge.remote);
      resetEditor(n => n + 1);
      compare(undefined);
      error("");
    } catch (e) {
      error(errorText(t, e));
    } finally {
      lock(false);
    }
  }
  save.current = () => {
    if (!v) return;
    const document = { ...fields(v), text: latest.current };
    void act(head => rpc("manuscript.revision.save", { ...head, document, expectedDraft: fp.current ?? null }), {
      saves: true,
    });
  };
  const deferredText = React.useDeferredValue(text);
  const outline = React.useMemo(() => manuscriptOutline(deferredText), [deferredText]);
  if (!v) return <p>{err || "…"}</p>;
  const preview =
    mode === "preview" || mode === "both" ? previewSource(deferredText, v.resolved, outline.tokens, v.language) : "";
  return (
    <section className="paper-editor" data-testid="paper-editor">
      <div className="p-actions">
        <strong>{v.title}</strong>
        <small>
          {v.revision === 0 ? t("paper.importedUnsaved") : t("common.rev", { rev: v.revision })}{" "}
          {text !== v.text ? "●" : "✓"}
        </small>
        <button disabled={busy} data-testid="paper-save" onClick={() => save.current()}>
          {t("common.save")}
        </button>
        <select
          aria-label={t("paper.templateLabel")}
          value={v.template}
          onChange={e => {
            const document = { ...fields(v), template: optionOf(templates, e.target.value) };
            void act(head => rpc("manuscript.document.update", { ...head, document }));
          }}
        >
          {templates.map(x => (
            <option key={x} value={x}>
              {templateNames[x]}
            </option>
          ))}
        </select>
        <PaperPdf
          projectId={d.pid}
          key={id}
          v={v}
          locale={d.locale}
          rpc={rpc}
          dirty={v.revision === 0 || text !== v.text || busy}
        />
        <details ref={sourceBox}>
          <summary>{t("paper.downloadSource")}</summary>
          {MODES.map(group => (
            <div key={group} className="p-actions">
              {group === "draft" ? t("paper.draft") : t("paper.final")}
              {window.adeptDesktop?.library && (
                <PaperFolderExport
                  t={t}
                  disabled={!v.revision || busy || text !== v.text || (group === "final" && !v.allowed)}
                  texBusy={!!texRun}
                  cancel={
                    exporting?.for === group
                      ? () => void exporting.cancel().catch(e => error(errorText(t, e)))
                      : undefined
                  }
                  publish={includePdf => void publish(group, includePdf)}
                />
              )}
              {(["md", "tex", "bib"] as const).map(format => (
                <button
                  key={format}
                  disabled={!v.revision || busy || text !== v.text || (group === "final" && !v.allowed)}
                  onClick={() => download(format, group)}
                >
                  ↓ .{format}
                </button>
              ))}
            </div>
          ))}
        </details>
      </div>
      <div className="p-actions">
        {outline.headings.length > 0 && (
          <select
            value=""
            aria-label={t("paper.contents")}
            disabled={deferredText !== text}
            style={{ maxWidth: "min(14rem,100%)" }}
            onChange={event => {
              const anchor = Number(event.target.value);
              if (!event.target.value) return;
              show("source");
              cm.current?.dispatch({ selection: { anchor }, scrollIntoView: true });
              cm.current?.focus();
            }}
          >
            <option value="">
              {t("paper.contents")} · {outline.headings.length}
            </option>
            {outline.headings.map(h => (
              <option value={h.at} key={h.at}>
                {"· ".repeat(h.depth - 1) + h.label}
              </option>
            ))}
          </select>
        )}
        {["source", "both", "preview", "history"].map((k, i) => (
          <button key={k} aria-pressed={mode === k} onClick={() => (k === "history" ? void showHistory() : show(k))}>
            {[t("paper.viewSource"), t("paper.viewSplit"), t("paper.viewPreview"), t("paper.viewHistory")][i]}
          </button>
        ))}
      </div>
      {err && (
        <div role="alert">
          {err}
          <div className="p-actions">
            <button data-testid="paper-compare-edits" disabled={busy} onClick={() => void reconcile()}>
              {merge ? t("paper.refreshComparison") : t("paper.compareEdits")}
            </button>
            <button
              onClick={() => {
                const link = document.createElement("a");
                link.href = URL.createObjectURL(new Blob([latest.current], { type: "text/markdown;charset=utf-8" }));
                link.download = "local-draft.md";
                link.click();
                setTimeout(() => URL.revokeObjectURL(link.href), 1000);
              }}
            >
              {t("paper.downloadLocalText")}
            </button>
          </div>
        </div>
      )}
      {merge && (
        <PaperConflict
          t={t}
          snapshot={merge}
          busy={busy}
          apply={value => void reconcile(value)}
          cancel={() => compare(undefined)}
        />
      )}
      {id === "oscillation" &&
        d.projects.some(p => p.projectId === d.pid && p.linkedManuscriptLab) &&
        v.bindings[0] && (
          <div className="p-actions">
            <strong>{t("paper.teachingExample")}</strong>
            {v.bindings[0].attemptId === "R1" && v.bindings[0].status === "current" && (
              <button
                data-testid="lab-edit"
                disabled={busy}
                onClick={async () => {
                  lock(true);
                  try {
                    await rpc("science.oscillator.editStiffness", {
                      expectedTarget: v.bindings[0].inputRevision,
                      stiffnessNm: 9,
                    });
                  } catch (e) {
                    error(errorText(t, e));
                  } finally {
                    lock(false);
                  }
                }}
              >
                {t("paper.changeStiffness")} · 4 → 9 N/m
              </button>
            )}
            {v.bindings[0].status === "stale" && (
              <button
                data-testid="lab-run"
                disabled={busy}
                onClick={async () => {
                  lock(true);
                  try {
                    await rpc("science.oscillator.run", {
                      attemptId: "R2",
                      stiffnessNm: 9,
                      updateTarget: false,
                    });
                  } catch (e) {
                    error(errorText(t, e));
                  } finally {
                    lock(false);
                  }
                }}
              >
                {t("paper.recalculate")} · R2
              </button>
            )}
            {v.bindings[0].status === "candidate_pending" && (
              <button data-testid="lab-review" onClick={() => d.openAttempt("R2")}>
                {t("paper.reviewR2")} →
              </button>
            )}
            {v.bindings[0].status === "update_available" && <span>{t("paper.reviewReplacements")}</span>}
            {v.bindings[0].attemptId === "R2" && <span>{t("paper.manuscriptUpdated")}</span>}
          </div>
        )}
      <PaperLibrary
        key={v.manuscriptId}
        replaceSnapshot={(from, to, mode, freeze) => {
          const editor = cm.current;
          if (!editor || busy) throw Error(t("paper.editorBusy"));
          const changes = scan(editor.state.doc.toString())
            .filter(t => t.type === mode && t.key === from)
            .map(t => ({
              from: t.at,
              to: t.at + t.raw.length,
              insert: "{{" + (freeze ? "comparison" : t.type) + ":" + to + "}}",
            }));
          if (changes.length) editor.dispatch({ changes });
          return changes.length;
        }}
        projectId={d.pid}
        rpc={rpc}
        t={t}
        locale={d.locale}
        refresh={() => {
          if (latest.current === v.text) void load();
        }}
        insert={s => {
          const editor = cm.current;
          if (editor) {
            editor.dispatch(editor.state.replaceSelection(s));
            editor.focus();
          }
        }}
      />
      <div ref={layout} className="p-layout" data-mode={mode}>
        <div ref={el} hidden={mode === "preview" || mode === "history"} />
        {["preview", "both"].includes(mode) && <Preview source={preview} />}
        {mode === "history" &&
          history.map(h => (
            <button
              key={h.revision}
              title={h.action}
              onClick={() => act(head => rpc("manuscript.revision.restore", { ...head, revision: h.revision }))}
            >
              {t("paper.restore")} {t("common.rev", { rev: h.revision })} · {manuscriptAction(t, h.action)}
            </button>
          ))}
      </div>
      <small className="paper-counts">
        {t("paper.wordCount", { count: outline.words })} · {t("paper.figureCount", { count: outline.figures })} ·{" "}
        {t("paper.tableCount", { count: outline.tables })} · {t("paper.citationCount", { count: outline.citations })}
        {text === v.text && " · " + t("paper.issueCount", { count: v.issues.length })}
      </small>
      <div className="p-actions">
        {v.bindings.some(b => b.status === "update_available") && (
          <button
            disabled={busy}
            data-testid="paper-propose-all"
            onClick={() =>
              act(head =>
                rpc("manuscript.proposeUpdate", {
                  ...head,
                  keys: v.bindings.filter(b => b.status === "update_available").map(b => b.key),
                }),
              )
            }
          >
            {t("paper.proposeAllUpdates")}
          </button>
        )}
        {v.proposals.length > 0 && (
          <button
            disabled={busy}
            data-testid="paper-confirm-all"
            onClick={() =>
              act(head => rpc("manuscript.applyChangeSet", { ...head, keys: v.proposals.map(b => b.key) }))
            }
          >
            {t("paper.confirmAllUpdates")} ({v.proposals.length})
          </button>
        )}
      </div>
      {v.bindings.map(b => {
        const next = v.proposals.find(x => x.key === b.key);
        const { key } = b;
        return (
          <div className="p-actions" key={b.key}>
            <span title={b.status} data-binding-status={b.status}>
              {b.attemptId} · {b.value} · {bindingStatus(t, b.status)}
            </span>
            {next && (
              <>
                {" "}
                → {next.attemptId} · {next.value}
                <button onClick={() => act(head => rpc("manuscript.acceptUpdate", { ...head, key }))}>
                  {t("common.confirm")}
                </button>
                <button onClick={() => act(head => rpc("manuscript.keepPrevious", { ...head, key }))}>
                  {t("paper.keepPrevious")}
                </button>
              </>
            )}
            {b.reviewEventId && !b.historical && (
              <details>
                <summary>{t("paper.historicalReference")}</summary>
                <form
                  className="p-actions"
                  onSubmit={e => {
                    e.preventDefault();
                    const reason = new FormData(e.currentTarget).get("reason");
                    void act(head => rpc("manuscript.markHistorical", { ...head, key, reason }));
                  }}
                >
                  <input name="reason" required placeholder={t("paper.reason")} />
                  <button disabled={busy}>{t("paper.markHistorical")}</button>
                </form>
              </details>
            )}
            {b.status === "update_available" && (
              <button onClick={() => act(head => rpc("manuscript.proposeUpdate", { ...head, key }))}>
                {t("paper.proposeUpdate")}
              </button>
            )}
          </div>
        );
      })}
      {text === v.text &&
        v.issues.map(e => (
          <div className="p-actions" key={e.at + ":" + e.code}>
            <button
              title={e.code}
              onClick={() => {
                show("source");
                cm.current?.dispatch({
                  selection: { anchor: e.at },
                  scrollIntoView: true,
                });
                cm.current?.focus();
              }}
            >
              ⚠ {manuscriptIssue(t, e.code)} · {e.label}
            </button>
            {e.code === "CITATION_CONFLICT" && (
              <button onClick={() => act(head => rpc("manuscript.citation.refresh", { ...head, at: e.at }))}>
                {t("paper.bindCurrentVersion")}
              </button>
            )}
            {e.code === "UNBOUND_NUMBER" && v.verifiedLocators?.length > 0 && (
              <select
                aria-label={t("paper.numberSource", { number: e.label })}
                disabled={busy}
                value=""
                onChange={event => {
                  const citationAt = Number(event.target.value);
                  if (event.target.value)
                    void act(head => rpc("manuscript.classify", { ...head, role: "citation", at: e.at, citationAt }));
                }}
              >
                <option value="">{t("paper.linkToCitation")}</option>
                {v.verifiedLocators.map(s => (
                  <option key={s.at} value={s.at}>
                    @{s.key} · {formatLocator(s.locator, d.locale)} · {s.at}
                  </option>
                ))}
              </select>
            )}
            {e.code === "UNBOUND_NUMBER" &&
              (["constant", "example", "structural"] as const).map((role, i) => (
                <button key={role} onClick={() => act(head => rpc("manuscript.classify", { ...head, role, at: e.at }))}>
                  {[t("paper.roleConstant"), t("paper.roleExample"), t("paper.roleStructural")][i]}
                </button>
              ))}
          </div>
        ))}
    </section>
  );
}
