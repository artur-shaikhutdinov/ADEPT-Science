import { ZoteroBatch } from "./ZoteroBatch.tsx";
import type { ZoteroRow } from "../lib/zoteroBatch.ts";
import { ZoteroMaterials } from "./ZoteroMaterials.tsx";
import React, { useState } from "react";
import { translate } from "../i18n/index.ts";
type Source = {
  revision: number;
  citationId: string;
  title: string;
  citeKey: string;
};
type Result = { citationId?: string; key: string; title: string; version: number };
type Props = {
  projectId: string;
  ru: boolean;
  sources: Source[];
  lookup: (id: string) => Promise<Source>;
  reload: () => Promise<void>;
};
export function ZoteroPanel({ projectId, ru, sources, reload, lookup }: Props) {
  const pendingKey = "adept.zotero.pending." + projectId;
  const [pending, setPending] = useState(() => localStorage.getItem(pendingKey));
  function clearPending() {
    localStorage.removeItem(pendingKey);
    setPending(null);
  }
  const [channel, choose] = useState("desktop"),
    [library, scope] = useState("users/0");
  const [collections, setCollections] = useState<Result[]>([]),
    [collection, setCollection] = useState(""),
    [name, setName] = useState("");
  const [batch, group] = useState(false);
  const [offset, page] = useState(0);
  const [changes, delta] = useState<{ count: number; unavailable: string[] } | null>(null);
  const searchPage = (start: number, incremental = false, rescan = false) =>
    run(async () => {
      delta(null);
      list([]);
      page(0);
      select("");
      setFiles([]);
      pick("");
      if (incremental) {
        search("");
        const result = await call("changes", { connection, start, rescan });
        list(result.items);
        page(result.offset);
        delta({ count: result.count, unavailable: result.unavailable });
        return;
      }
      const data = await call("search", { connection, query, start });
      list(data);
      page(start);
      notify(data.length ? start + 1 + "–" + (start + data.length) : ru ? "Нет записей" : "No results");
    });
  const [records, list] = useState<ZoteroRow[]>([]),
    [key, select] = useState(""),
    [query, search] = useState("");
  const [files, setFiles] = useState<(Result & { server: string })[]>([]);
  const [resolved, resolve] = useState("");
  const [current, pick] = useState(""),
    [plan, show] = useState<any>(),
    [error, fail] = useState(""),
    [busy, lock] = useState(false),
    [notice, notify] = useState("");
  const call = (method: string, params = {}) => (window as any).adeptDesktop.library(projectId, method, params);
  const connection = { channel, library };
  function reset() {
    delta(null);
    setFiles([]);
    page(0);
    pick("");
    setCollections([]);
    setCollection("");
    setName("");
    select("");
    list([]);
    notify("");
    fail("");
  }
  async function run(fn: () => Promise<void>) {
    lock(true);
    fail("");
    notify("");
    try {
      await fn();
    } catch (e: any) {
      fail(e.message);
    } finally {
      lock(false);
    }
  }
  const preview = async (direction: "import" | "send") => {
    const citationId = current || "z-" + crypto.randomUUID();
    const result = await call("sync.preview", {
      connection,
      ...(key ? { key } : {}),
      ...(direction === "send" && collection && !key ? { collection } : {}),
      citationId,
      direction,
    });
    show({ ...result, direction });
  };
  return (
    <details>
      <summary>Zotero · Desktop / Web</summary>
      {pending && !busy && (
        <section>
          <p role="alert">
            {ru
              ? "Нет подтверждения операции. Проверьте квитанцию и запись в Zotero перед повторной отправкой."
              : "No confirmation received. Check the receipt and the Zotero record before sending again."}
          </p>
          <div className="p-actions">
            <button
              onClick={() =>
                run(async () => {
                  const result = await call("sync.receipt", { planId: pending });
                  if (!result) {
                    notify(
                      ru
                        ? "Локальная квитанция отсутствует. Запрос не повторялся."
                        : "No local receipt. Nothing was resent.",
                    );
                    return;
                  }
                  await reload();
                  clearPending();
                  notify(
                    result.reconciled
                      ? (ru ? "Поля совпали при повторном чтении · " : "Fields matched on readback · ") + result.key
                      : (ru ? "Подтверждено · " : "Confirmed · ") + (result.key || result.citeKey),
                  );
                })
              }
            >
              {ru ? "Проверить квитанцию" : "Check receipt"}
            </button>
            <button onClick={clearPending}>{ru ? "Закрыть предупреждение" : "Dismiss warning"}</button>
          </div>
        </section>
      )}
      <fieldset
        style={batch ? { display: "none" } : undefined}
        disabled={busy || batch || !!plan || !!pending}
        className="p-actions"
      >
        <select
          aria-label="Zotero"
          value={channel}
          onChange={e => {
            reset();
            choose(e.target.value);
            scope(e.target.value === "desktop" ? "users/0" : "");
          }}
        >
          <option value="desktop">Desktop</option>
          <option value="web">Web</option>
        </select>
        <input
          value={library}
          onChange={e => {
            reset();
            scope(e.target.value);
          }}
          aria-label={ru ? "Библиотека" : "Library"}
          placeholder="users/… · groups/…"
        />
        {channel === "web" && (
          <form
            className="p-actions"
            autoComplete="off"
            onSubmit={e => {
              e.preventDefault();
              const input = e.currentTarget.elements.namedItem("apiKey") as HTMLInputElement;
              const key = input.value.trim();
              input.value = "";
              void run(async () => {
                const result = await call("connect", { key });
                reset();
                scope("users/" + result.userID);
                notify(
                  result.access?.user?.write
                    ? ru
                      ? "Доступна запись"
                      : "Write access"
                    : ru
                      ? "Проверьте права записи"
                      : "Check write permissions",
                );
              });
            }}
          >
            <input
              name="apiKey"
              type="password"
              autoComplete="off"
              required
              placeholder="Zotero Web API key"
              aria-label="Zotero Web API key"
            />
            <button type="submit">{ru ? "Подключить через системное хранилище" : "Connect via OS Keychain"}</button>
          </form>
        )}
        {channel === "desktop" && (
          <button
            onClick={() =>
              run(async () => {
                const status = await call("status");
                notify(status.available ? "Zotero API v" + status.version : "API unavailable");
              })
            }
          >
            {ru ? "Проверить соединение" : "Check connection"}
          </button>
        )}
        <details>
          <summary>{ru ? "Коллекции Zotero" : "Zotero collections"}</summary>
          <div className="p-actions">
            <button
              onClick={() =>
                run(async () => {
                  const result = await call("collections", {
                    connection,
                    query: "",
                  });
                  setCollections(result);
                  setCollection("");
                  setName("");
                })
              }
            >
              {ru ? "Загрузить коллекции" : "Load collections"}
            </button>
            <select
              aria-label={ru ? "Коллекция новой записи" : "Collection for new items"}
              value={collection}
              onChange={e => {
                setCollection(e.target.value);
                setName(collections.find(x => x.key === e.target.value)?.title ?? "");
              }}
            >
              <option value="">{ru ? "Без коллекции" : "No collection"}</option>
              {collections.map(x => (
                <option key={x.key} value={x.key}>
                  {x.title}
                </option>
              ))}
            </select>
            <input
              placeholder={ru ? "Название коллекции" : "Collection name"}
              value={name}
              onChange={e => setName(e.target.value)}
            />
            <button
              disabled={!name.trim()}
              onClick={() =>
                run(async () => {
                  const result = await call("sync.preview", {
                    connection,
                    kind: "collection",
                    direction: "send",
                    name,
                    ...(collection ? { key: collection } : {}),
                  });
                  show({ ...result, direction: "send", kind: "collection" });
                })
              }
            >
              {collection
                ? ru
                  ? "Просмотр переименования"
                  : "Preview rename"
                : ru
                  ? "Просмотр создания"
                  : "Preview creation"}
            </button>
          </div>
        </details>
        <input
          placeholder={ru ? "Поиск Zotero" : "Search Zotero"}
          value={query}
          onChange={e => {
            search(e.target.value);
            delta(null);
            page(0);
            select("");
            list([]);
            setFiles([]);
          }}
        />
        <button onClick={() => searchPage(0)}>{ru ? "Найти" : "Search"}</button>
        <button onClick={() => searchPage(0, true)}>{ru ? "Изменения Zotero" : "Zotero changes"}</button>
        <button onClick={() => searchPage(0, true, true)}>{ru ? "Полная сверка" : "Full rescan"}</button>
        {changes && (
          <div role="status">
            {ru ? "Ожидают решения" : "Awaiting review"} · {changes.count}
            {changes.count > 0 && (
              <>
                {" "}
                · {offset + 1}–{offset + records.length}
              </>
            )}
            {changes.unavailable.length > 0 && (
              <p role="alert">
                {ru ? "Не найдены в Zotero. Локальные записи сохранены" : "Missing in Zotero. Local records retained"} ·{" "}
                {changes.unavailable.join(", ")}
              </p>
            )}
          </div>
        )}
        {offset > 0 && <button onClick={() => searchPage(offset - 50, !!changes)}>{ru ? "Назад" : "Previous"}</button>}
        {(changes ? changes.count > offset + 50 : records.length === 50) && (
          <button onClick={() => searchPage(offset + 50, !!changes)}>{ru ? "Далее" : "Next"}</button>
        )}
        {!!records.length && (
          <button onClick={() => group(true)}>{ru ? "Выбрать несколько" : "Select multiple"}</button>
        )}
        <select
          aria-label={translate(ru ? "ru" : "en", "zotero.itemSelect")}
          value={key}
          style={{ maxWidth: "100%" }}
          onChange={e => {
            select(e.target.value);
            const linked = records.find(r => r.key === e.target.value)?.citationId;
            if (e.target.value) pick(linked ?? "");
            setFiles([]);
          }}
        >
          <option value="">{ru ? "Новая запись Zotero" : "New Zotero record"}</option>
          {records.map(r => (
            <option key={r.key} value={r.key}>
              {r.key} · {r.title}
              {r.citationId ? " ↔ " + r.citationId : ""}
            </option>
          ))}
        </select>
        <select
          aria-label={translate(ru ? "ru" : "en", "zotero.citationSelect")}
          value={current}
          style={{ maxWidth: "100%" }}
          onChange={e => {
            pick(e.target.value);
            setFiles([]);
          }}
        >
          <option value="">{ru ? "Новый источник ADEPT" : "New ADEPT source"}</option>
          {current && !sources.some(s => s.citationId === current) && <option value={current}>{current}</option>}
          {sources.map(r => (
            <option key={r.citationId} value={r.citationId}>
              {r.citeKey} · {r.title}
            </option>
          ))}
        </select>
        {key && current && (
          <ZoteroMaterials
            key={JSON.stringify([channel, library, key, current])}
            {...{ ru, call, connection, run, show }}
            kind="note"
            parent={key}
            citationId={current}
          />
        )}
        {key && current && (
          <details>
            <summary>{ru ? "Вложения PDF" : "PDF attachments"}</summary>
            <button
              onClick={() =>
                run(async () => {
                  const items = await call("pdf.list", {
                    connection,
                    parent: key,
                  });
                  setFiles(items);
                  notify(String(items.length) + " PDF");
                })
              }
            >
              {ru ? "Показать PDF" : "List PDFs"}
            </button>
            {files.map(file => (
              <div key={file.key} className="p-actions">
                <span>
                  {file.title} · {file.key}
                </span>
                <button
                  onClick={() =>
                    run(async () => {
                      const source = sources.find(x => x.citationId === current) ?? (await lookup(current));
                      if (!source) throw Error("Select citation");
                      const result = await call("pdf.import", {
                        connection,
                        parent: key,
                        key: file.key,
                        server: file.server,
                        version: file.version,
                        citationId: current,
                        expectedRevision: source.revision,
                      });
                      await reload();
                      notify("PDF · SHA-256 " + result.pdfDigest.slice(0, 12));
                    })
                  }
                >
                  {ru ? "Скопировать в проект" : "Copy into project"}
                </button>
                <ZoteroMaterials
                  {...{ ru, call, connection, run, show }}
                  kind="annotation"
                  parent={file.key}
                  citationId={current}
                />
              </div>
            ))}
          </details>
        )}
        <button disabled={!key} onClick={() => run(() => preview("import"))}>
          {ru ? "Просмотр импорта" : "Preview import"}
        </button>
        <button disabled={!current} onClick={() => run(() => preview("send"))}>
          {ru ? "Просмотр отправки" : "Preview upload"}
        </button>
      </fieldset>
      {batch && (
        <ZoteroBatch
          reviewingChanges={!!changes}
          {...{ records, ru, call, connection, run, reload }}
          blocked={!!pending}
          pending={id => {
            if (id === null) clearPending();
            else {
              localStorage.setItem(pendingKey, id);
              setPending(id);
            }
          }}
          close={() => {
            group(false);
            select("");
            setFiles([]);
            list([]);
            if (changes) void searchPage(0, true);
          }}
        />
      )}
      {plan && (
        <section>
          <strong>
            {plan.direction === "import" ? "Zotero → ADEPT" : "ADEPT → Zotero"} · {library}
          </strong>
          {plan.parent && (
            <p>
              {plan.citationId} · {plan.parent} {plan.child && " / " + plan.child}
            </p>
          )}
          <div>{ru ? "До" : "Before"}</div>
          <pre style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(plan.before, null, 2)}</pre>
          <div>{ru ? "Предложенные поля" : "Proposed fields"}</div>
          <pre style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(plan.change, null, 2)}</pre>
          {plan.baseVersion != null && (
            <p>
              {ru ? "Базовая версия" : "Base version"} · {plan.baseVersion}
            </p>
          )}
          {!!plan.skipped?.length && (
            <p>
              {ru ? "Сохранены в Zotero" : "Kept in Zotero"} · {plan.skipped.join(", ")}
            </p>
          )}
          {!!plan.retained?.length && (
            <p>
              {ru ? "Сохранены локальные правки" : "Local edits retained"} · {plan.retained.join(", ")}
            </p>
          )}
          {!!plan.conflicts?.length && (
            <div role="alert">
              <strong>
                {ru ? "Конфликт полей" : "Field conflict"} · {plan.conflicts.join(", ")}
              </strong>
              <label>
                <input
                  type="checkbox"
                  checked={resolved === plan.planId}
                  onChange={e => resolve(e.target.checked ? plan.planId : "")}
                />
                {ru
                  ? "Заменить конфликтующие значения предложенными"
                  : "Replace conflicting values with proposed fields"}
              </label>
            </div>
          )}
          <div className="p-actions">
            <button
              disabled={
                busy || !Object.keys(plan.change).length || (!!plan.conflicts?.length && resolved !== plan.planId)
              }
              onClick={() =>
                run(async () => {
                  try {
                    localStorage.setItem(pendingKey, plan.planId);
                    setPending(plan.planId);
                    const result = await call("sync.apply", {
                      planId: plan.planId,
                      resolveConflicts: resolved === plan.planId,
                    });
                    clearPending();
                    if (plan.kind === "annotation" || plan.kind === "note") {
                      notify((ru ? "Сохранено · " : "Saved · ") + result.key);
                      return;
                    }
                    if (plan.kind === "collection") {
                      setCollections(old => [
                        ...old.filter(x => x.key !== result.key),
                        {
                          key: result.key,
                          title: plan.change.name,
                          version: result.version,
                        },
                      ]);
                      setCollection(result.key);
                      setName(plan.change.name);
                    } else if (plan.direction === "send") {
                      setCollection("");
                      select("");
                      list([]);
                    }
                    await reload();
                    if (changes && !plan.kind) await searchPage(0, true);
                    notify((ru ? "Сохранено · " : "Saved · ") + (result.key || result.citeKey));
                  } catch (e) {
                    // A rejected precondition is definitive. A lost response is not.
                    if (
                      e instanceof Error &&
                      /Zotero HTTP (401|403|412|429)\b|Zotero conflict|Citation changed|Zotero instance changed|Zotero citation revision already sent|Zotero citation send in progress/.test(
                        e.message,
                      )
                    )
                      clearPending();
                    throw e;
                  } finally {
                    show(null);
                  }
                })
              }
            >
              {plan.direction === "import"
                ? ru
                  ? "Записать в ADEPT"
                  : "Apply to ADEPT"
                : ru
                  ? "Записать в Zotero"
                  : "Write to Zotero"}
            </button>
            <button
              disabled={busy}
              onClick={() =>
                run(async () => {
                  show(null);
                  await call("sync.cancel", { planId: plan.planId });
                })
              }
            >
              {ru ? "Отмена" : "Cancel"}
            </button>
          </div>
        </section>
      )}
      {busy && <span role="status">…</span>}
      {notice && <span role="status">{notice}</span>}
      {error && <span role="alert">{error}</span>}
    </details>
  );
}
