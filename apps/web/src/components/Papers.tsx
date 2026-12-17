import React, { useEffect, useRef, useState } from "react";
import { EditorView, basicSetup } from "codemirror";
import { markdown } from "@codemirror/lang-markdown";
import { autocompletion } from "@codemirror/autocomplete";
import { fromMarkdown } from "mdast-util-from-markdown";
import katex from "katex";
import {
  templates,
  templateNames,
} from "../../../../packages/contracts/src/paper.ts";
import "./papers.css";
import { PaperLibrary } from "./PaperLibrary.tsx";

type RPC = (method: string, p?: any) => Promise<any>;
function api(d: any): RPC {
  return (method, p = {}) =>
    d.client.request(method, p, {
      projectId: d.pid,
      requestId: crypto.randomUUID(),
    });
}
function openDoc(d: any, id: string, title: string) {
  d.open({
    projectId: d.pid,
    kind: "manuscript",
    digest: id,
    artifactId: id,
    label: title,
  });
}
const meta = (v: any) => ({
  expectedRevision: v.revision,
  baseDigest: v.baseDigest,
  manuscriptId: v.manuscriptId,
});
const fields = ({ title, authors, template, language, text }: any) => ({
  title,
  authors,
  template,
  language,
  text,
});
export function Papers({ desk: d }: { desk: any }) {
  const rpc = api(d),
    ru = d.locale === "ru";
  const [list, set] = useState<any[]>([]),
    [title, name] = useState(""),
    [err, error] = useState(""),
    [imrad, outline] = useState(false);
  const refresh = () =>
    rpc("manuscript.document.list")
      .then(set)
      .catch((e) => error(e.message));
  useEffect(() => {
    void refresh();
  }, [d.pid, d.current?.key]);
  async function create(text?: string, filename?: string) {
    const manuscriptId = crypto.randomUUID(),
      label =
        title.trim() || filename || (ru ? "Новая рукопись" : "New manuscript");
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
              ? (ru
                  ? ["Введение", "Методы", "Результаты", "Обсуждение"]
                  : ["Introduction", "Methods", "Results", "Discussion"]
                )
                  .map((s) => "# " + s + "\n\n")
                  .join("")
              : ""),
        },
      });
      name("");
      await refresh();
      openDoc(d, manuscriptId, label);
    } catch (e: any) {
      error(e.message);
    }
  }
  const a = d.current?.left;
  return (
    <section className="papers" data-testid="papers">
      <h3>{ru ? "Рукописи" : "Manuscripts"}</h3>
      <input
        placeholder={ru ? "Название" : "Title"}
        value={title}
        onChange={(e) => name(e.target.value)}
      />
      <div className="p-actions">
        <button data-testid="paper-create" onClick={() => create()}>
          ＋ {ru ? "Создать" : "Create"}
        </button>
        <label>
          <input
            type="checkbox"
            checked={imrad}
            onChange={(e) => outline(e.target.checked)}
          />{" "}
          IMRaD
        </label>
        <label className="p-file">
          ↑ Markdown
          <input
            type="file"
            hidden
            accept=".md"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) await create(await f.text(), f.name);
            }}
          />
        </label>
      </div>
      {list.map((v) => (
        <article key={v.manuscriptId}>
          <strong>{v.title}</strong> · rev {v.revision}
          <div className="p-actions">
            <button onClick={() => openDoc(d, v.manuscriptId, v.title)}>
              {ru ? "Открыть в центре" : "Open in center"} ↗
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
                    if (
                      draft?.baseDigest === doc.baseDigest &&
                      draft.text !== doc.text
                    )
                      throw Error(
                        ru
                          ? "Сначала сохраните черновик"
                          : "Save the draft first",
                      );
                    await rpc("manuscript.bind", {
                      ...meta(doc),
                      binding: {
                        key: "r-" + crypto.randomUUID().slice(0, 8),
                        attemptId: a.attemptId,
                        artifactId: a.artifactId,
                      },
                    });
                    openDoc(d, v.manuscriptId, v.title);
                  } catch (e: any) {
                    error(e.message);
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
function Preview({ source }: { source: string }) {
  function render(n: any, i: number): React.ReactNode {
    const children = n.children?.map(render);
    if (n.type === "text")
      return (
        <React.Fragment key={i}>
          {n.value
            .split(/(\$\$[\s\S]*?\$\$|\$[^$\n]+\$)/g)
            .map((s: string, k: number) =>
              k % 2 ? (
                <span
                  key={k}
                  dangerouslySetInnerHTML={{
                    __html: katex.renderToString(
                      s.replace(/^\${1,2}|\${1,2}$/g, ""),
                      {
                        trust: false,
                        throwOnError: false,
                        displayMode: s.startsWith("$$"),
                        maxExpand: 300,
                        maxSize: 10,
                      },
                    ),
                  }}
                />
              ) : (
                s
              ),
            )}
        </React.Fragment>
      );
    const tag =
      (
        {
          root: "div",
          paragraph: "p",
          heading: "h" + n.depth,
          emphasis: "em",
          strong: "strong",
          list: n.ordered ? "ol" : "ul",
          listItem: "li",
          blockquote: "blockquote",
          code: "pre",
          inlineCode: "code",
          break: "br",
        } as Record<string, string>
      )[n.type] || "span";
    return React.createElement(tag, { key: i }, children ?? n.value ?? n.alt);
  }
  return <div className="p-preview">{render(fromMarkdown(source), 0)}</div>;
}
export function Editor({ desk: d }: { desk: any }) {
  const id = d.current.left.digest,
    rpc = api(d),
    ru = d.locale === "ru",
    who = { manuscriptId: id };
  const [v, set] = useState<any>(),
    [text, edit] = useState(""),
    [mode, show] = useState("both"),
    [err, error] = useState(""),
    [busy, lock] = useState(false),
    [history, versions] = useState<any[]>([]);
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
    load().catch((e) => error(e.message));
  }, [id]);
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
      .catch((e) => {
        dirty.current = true;
        error(e.message);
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
            (ctx) => {
              const w = ctx.matchBefore(/\{\{[\w:-]*/);
              return w
                ? {
                    from: w.from,
                    options: v.bindings.map((b: any) => ({
                      label: "{{result:" + b.key + "}}",
                    })),
                  }
                : null;
            },
          ],
        }),
        EditorView.updateListener.of((update) => {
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
  }, [v?.baseDigest]);
  useEffect(() => {
    const timer = setTimeout(flush, 750);
    return () => clearTimeout(timer);
  }, [text, v]);
  async function act(method: string, params: any = {}) {
    if (!v || busy) return;
    lock(true);
    error("");
    try {
      flush();
      await queue.current;
      if (dirty.current)
        throw Error(ru ? "Конфликт сохранения" : "Save conflict");
      const s = latest.current;
      if (method !== "revision.save" && s !== v.text)
        throw Error(ru ? "Сначала сохраните текст" : "Save edits first");
      const res = await rpc("manuscript." + method, { ...meta(v), ...params });
      if (method === "export.source") {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(
          new Blob([res.content], { type: "text/plain;charset=utf-8" }),
        );
        link.download =
          "manuscript-r" + res.revision + "-" + params.mode + "." + res.format;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 1000);
        return;
      }
      if (method === "revision.list") {
        versions(res);
        show("history");
        return;
      }
      if (latest.current !== s)
        throw Error(
          ru
            ? "Текст изменился во время сохранения"
            : "Edits changed during save",
        );
      await load();
    } catch (e: any) {
      error(e.message);
    } finally {
      lock(false);
    }
  }
  save.current = () =>
    void act("revision.save", {
      document: { ...fields(v), text: latest.current },
    });
  if (!v) return <p>{err || "…"}</p>;
  let preview = text;
  for (const token of [...v.resolved].reverse())
    if (token.value !== token.raw)
      preview = preview.replaceAll(token.raw, () => token.value);
  return (
    <section className="paper-editor" data-testid="paper-editor">
      <div className="p-actions">
        <strong>{v.title}</strong>
        <small>
          rev {v.revision} {text !== v.text ? "●" : "✓"}
        </small>
        <button
          disabled={busy}
          data-testid="paper-save"
          onClick={() => save.current()}
        >
          {ru ? "Сохранить" : "Save"}
        </button>
        <select
          value={v.template}
          onChange={(e) =>
            act("document.update", {
              document: { ...fields(v), template: e.target.value },
            })
          }
        >
          {templates.map((x) => (
            <option key={x} value={x}>
              {templateNames[x]}
            </option>
          ))}
        </select>
        <details>
          <summary>{ru ? "Выгрузить исходник" : "Download source"}</summary>
          {["draft", "final"].map((group) => (
            <div key={group} className="p-actions">
              {group === "draft"
                ? ru
                  ? "Черновик"
                  : "Draft"
                : ru
                  ? "Финал"
                  : "Final"}
              {["md", "tex", "bib"].map((format) => (
                <button
                  key={format}
                  disabled={
                    busy || text !== v.text || (group === "final" && !v.allowed)
                  }
                  onClick={() => act("export.source", { format, mode: group })}
                >
                  ↓ .{format}
                </button>
              ))}
            </div>
          ))}
        </details>
      </div>
      <div className="p-actions">
        {["source", "both", "preview", "history"].map((k, i) => (
          <button
            key={k}
            aria-pressed={mode === k}
            onClick={() => (k === "history" ? act("revision.list") : show(k))}
          >
            {
              (ru
                ? ["Исходник", "Вместе", "Просмотр", "История"]
                : ["Source", "Split", "Preview", "History"])[i]
            }
          </button>
        ))}
      </div>
      {err && <p role="alert">{err}</p>}
      <PaperLibrary
        rpc={rpc}
        ru={ru}
        refresh={() => {
          if (latest.current === v.text) void load();
        }}
        insert={(s) => {
          const editor = cm.current;
          if (editor) {
            editor.dispatch(editor.state.replaceSelection(s));
            editor.focus();
          }
        }}
      />
      <div className="p-layout" data-mode={mode}>
        <div ref={el} hidden={mode === "preview" || mode === "history"} />
        {["preview", "both"].includes(mode) && <Preview source={preview} />}
        {mode === "history" &&
          history.map((h) => (
            <button
              key={h.revision}
              onClick={() => act("revision.restore", { revision: h.revision })}
            >
              {ru ? "Восстановить" : "Restore"} rev {h.revision} · {h.action}
            </button>
          ))}
      </div>
      {v.bindings.map((b: any) => {
        const next = v.proposals.find((x: any) => x.key === b.key);
        return (
          <div className="p-actions" key={b.key}>
            {b.attemptId} · {b.value} · {b.status}
            {next && (
              <>
                {" "}
                → {next.value}
                <button onClick={() => act("acceptUpdate", { key: b.key })}>
                  {ru ? "Подтвердить" : "Confirm"}
                </button>
                <button onClick={() => act("keepPrevious", { key: b.key })}>
                  {ru ? "Оставить прежнее" : "Keep previous"}
                </button>
              </>
            )}
            {b.status === "update_available" && (
              <button onClick={() => act("proposeUpdate", { key: b.key })}>
                {ru ? "Предложить замену" : "Propose update"}
              </button>
            )}
          </div>
        );
      })}
      {text === v.text &&
        v.issues.map((e: any) => (
          <div className="p-actions" key={e.at}>
            <button
              onClick={() => {
                show("source");
                cm.current?.dispatch({
                  selection: { anchor: e.at },
                  scrollIntoView: true,
                });
                cm.current?.focus();
              }}
            >
              ⚠ {e.code} · {e.label}
            </button>
            {e.code === "CITATION_CONFLICT" && (
              <button onClick={() => act("citation.refresh", { at: e.at })}>
                {ru ? "Привязать текущую версию" : "Bind current version"}
              </button>
            )}
            {e.code === "UNBOUND_NUMBER" &&
              ["constant", "example", "structural"].map((role, i) => (
                <button
                  key={role}
                  onClick={() => act("classify", { role, at: e.at })}
                >
                  {ru ? ["Константа", "Пример", "Служебное"][i] : role}
                </button>
              ))}
          </div>
        ))}
    </section>
  );
}
