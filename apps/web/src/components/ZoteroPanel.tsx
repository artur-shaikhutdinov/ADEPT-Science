import { ZoteroBatch } from "./ZoteroBatch.tsx";
import { desktopLibrary } from "../lib/desktopLibrary.ts";
import {
  changedRecord,
  inWords,
  nothingWritten,
  planToCheck,
  savedKey,
  type LibraryCall,
  type ZoteroConnection,
} from "../lib/zoteroBatch.ts";
import { ZoteroMaterials, type ShownPlan } from "./ZoteroMaterials.tsx";
import React, { useState } from "react";
import type { RpcResultOf, ZoteroRecord } from "../../../../packages/contracts/src/index.ts";
import type { Translate } from "../i18n/index.ts";
import { errorText } from "../lib/errorText.ts";
import { citationField } from "../lib/paperLabels.ts";
type Source = {
  revision: number;
  citationId: string;
  title: string;
  citeKey: string;
};

type Props = {
  projectId: string;
  t: Translate;
  sources: Source[];
  lookup: (id: string) => Promise<Source>;
  reload: () => Promise<void>;
};
export function ZoteroPanel({ projectId, t, sources, reload, lookup }: Props) {
  const pendingKey = "adept.zotero.pending." + projectId;
  const [pending, setPending] = useState(() => localStorage.getItem(pendingKey));
  function clearPending() {
    localStorage.removeItem(pendingKey);
    setPending(null);
  }
  function keepPending(planId: string) {
    localStorage.setItem(pendingKey, planId);
    setPending(planId);
  }
  const [channel, choose] = useState<ZoteroConnection["channel"]>("desktop"),
    [library, scope] = useState("users/0");
  const [collections, setCollections] = useState<Pick<ZoteroRecord, "key" | "title">[]>([]),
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
      notify(data.length ? start + 1 + "–" + (start + data.length) : t("zotero.noResults"));
    });
  const [records, list] = useState<ZoteroRecord[]>([]),
    [key, select] = useState(""),
    [query, search] = useState("");
  const [files, setFiles] = useState<RpcResultOf<"zotero.pdf.list">>([]);
  const [resolved, resolve] = useState("");
  const [current, pick] = useState(""),
    [plan, show] = useState<ShownPlan | null>(null),
    [error, fail] = useState(""),
    [busy, lock] = useState(false),
    [notice, notify] = useState("");
  const call: LibraryCall = (method, params) =>
    desktopLibrary(projectId, method, params).catch(e => {
      throw inWords(t, e);
    });
  const connection = { channel, library };
  const names = (fields: string[]) => fields.map(field => citationField(t, field)).join(", ");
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
    } catch (e) {
      const open = planToCheck(e);
      if (open) keepPending(open);
      if (changedRecord(e)) clearPending();
      fail(errorText(t, e));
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
          <p role="alert">{t("zotero.noConfirmation")}</p>
          <div className="p-actions">
            <button
              onClick={() =>
                run(async () => {
                  const result = await call("sync.receipt", { planId: pending });
                  if (!result) {
                    notify(t("zotero.noReceipt"));
                    return;
                  }
                  if ("written" in result) {
                    clearPending();
                    notify(t("zotero.notWritten"));
                    return;
                  }
                  await reload();
                  clearPending();
                  notify(
                    "reconciled" in result
                      ? t("zotero.readbackMatched") + " · " + result.key
                      : t("zotero.confirmed") + " · " + savedKey(result),
                  );
                })
              }
            >
              {t("zotero.checkReceipt")}
            </button>
            <button onClick={clearPending}>{t("zotero.dismissWarning")}</button>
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
            choose(e.target.value === "desktop" ? "desktop" : "web");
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
          aria-label={t("zotero.library")}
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
                // The answer of the web service of Zotero.
                const access = result.access as { user?: { write?: boolean } } | undefined;
                notify(access?.user?.write ? t("zotero.writeAccess") : t("zotero.checkWriteAccess"));
              });
            }}
          >
            <input
              name="apiKey"
              type="password"
              autoComplete="off"
              required
              placeholder={t("zotero.apiKey")}
              aria-label={t("zotero.apiKey")}
            />
            <button type="submit">{t("zotero.connect")}</button>
          </form>
        )}
        {channel === "desktop" && (
          <button
            onClick={() =>
              run(async () => {
                const status = await call("status", {});
                notify(status.available ? "Zotero API v" + status.version : t("zotero.apiUnavailable"));
              })
            }
          >
            {t("zotero.checkConnection")}
          </button>
        )}
        <details>
          <summary>{t("zotero.collections")}</summary>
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
              {t("zotero.loadCollections")}
            </button>
            <select
              aria-label={t("zotero.collectionSelect")}
              value={collection}
              onChange={e => {
                setCollection(e.target.value);
                setName(collections.find(x => x.key === e.target.value)?.title ?? "");
              }}
            >
              <option value="">{t("zotero.noCollection")}</option>
              {collections.map(x => (
                <option key={x.key} value={x.key}>
                  {x.title}
                </option>
              ))}
            </select>
            <input placeholder={t("zotero.collectionName")} value={name} onChange={e => setName(e.target.value)} />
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
              {collection ? t("zotero.previewRename") : t("zotero.previewCreation")}
            </button>
          </div>
        </details>
        <input
          placeholder={t("zotero.searchPlaceholder")}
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
        <button onClick={() => searchPage(0)}>{t("zotero.search")}</button>
        <button onClick={() => searchPage(0, true)}>{t("zotero.changes")}</button>
        <button onClick={() => searchPage(0, true, true)}>{t("zotero.fullRescan")}</button>
        {changes && (
          <div role="status">
            {t("zotero.awaitingReview")} · {changes.count}
            {changes.count > 0 && (
              <>
                {" "}
                · {offset + 1}–{offset + records.length}
              </>
            )}
            {changes.unavailable.length > 0 && (
              <p role="alert">
                {t("zotero.missing")} · {changes.unavailable.join(", ")}
              </p>
            )}
          </div>
        )}
        {offset > 0 && <button onClick={() => searchPage(offset - 50, !!changes)}>{t("common.previous")}</button>}
        {(changes ? changes.count > offset + 50 : records.length === 50) && (
          <button onClick={() => searchPage(offset + 50, !!changes)}>{t("common.next")}</button>
        )}
        {!!records.length && <button onClick={() => group(true)}>{t("zotero.selectMultiple")}</button>}
        <select
          aria-label={t("zotero.itemSelect")}
          value={key}
          style={{ maxWidth: "100%" }}
          onChange={e => {
            select(e.target.value);
            const linked = records.find(r => r.key === e.target.value)?.citationId;
            if (e.target.value) pick(linked ?? "");
            setFiles([]);
          }}
        >
          <option value="">{t("zotero.newRecord")}</option>
          {records.map(r => (
            <option key={r.key} value={r.key}>
              {r.key} · {r.title}
              {r.citationId ? " ↔ " + r.citationId : ""}
            </option>
          ))}
        </select>
        <select
          aria-label={t("zotero.citationSelect")}
          value={current}
          style={{ maxWidth: "100%" }}
          onChange={e => {
            pick(e.target.value);
            setFiles([]);
          }}
        >
          <option value="">{t("zotero.newSource")}</option>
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
            {...{ t, call, connection, run, show }}
            kind="note"
            parent={key}
            citationId={current}
          />
        )}
        {key && current && (
          <details>
            <summary>{t("zotero.pdfAttachments")}</summary>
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
              {t("zotero.listPdfs")}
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
                      if (!source) throw Error(t("zotero.sourceNotFound"));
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
                  {t("zotero.copyPdf")}
                </button>
                <ZoteroMaterials
                  {...{ t, call, connection, run, show }}
                  kind="annotation"
                  parent={file.key}
                  citationId={current}
                />
              </div>
            ))}
          </details>
        )}
        <button disabled={!key} onClick={() => run(() => preview("import"))}>
          {t("zotero.previewImport")}
        </button>
        <button disabled={!current} onClick={() => run(() => preview("send"))}>
          {t("zotero.previewUpload")}
        </button>
      </fieldset>
      {batch && (
        <ZoteroBatch
          reviewingChanges={!!changes}
          {...{ records, t, call, connection, run, reload }}
          blocked={!!pending}
          pending={id => {
            if (id === null) clearPending();
            else keepPending(id);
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
          <div>{t("zotero.before")}</div>
          <pre style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(plan.before, null, 2)}</pre>
          <div>{t("zotero.proposedFields")}</div>
          <pre style={{ whiteSpace: "pre-wrap" }}>{JSON.stringify(plan.change, null, 2)}</pre>
          {plan.baseVersion != null && (
            <p>
              {t("zotero.baseVersion")} · {plan.baseVersion}
            </p>
          )}
          {!!plan.skipped?.length && (
            <p>
              {t("zotero.keptInZotero")} · {names(plan.skipped)}
            </p>
          )}
          {!!plan.retained?.length && (
            <p>
              {t("zotero.keptLocal")} · {names(plan.retained)}
            </p>
          )}
          {!!plan.conflicts?.length && (
            <div role="alert">
              <strong>
                {t("zotero.fieldConflict")} · {names(plan.conflicts)}
              </strong>
              <label>
                <input
                  type="checkbox"
                  checked={resolved === plan.planId}
                  onChange={e => resolve(e.target.checked ? plan.planId : "")}
                />
                {t("zotero.replaceConflicting")}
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
                    keepPending(plan.planId);
                    const result = await call("sync.apply", {
                      planId: plan.planId,
                      resolveConflicts: resolved === plan.planId,
                    });
                    const saved = savedKey(result);
                    clearPending();
                    if (plan.kind === "annotation" || plan.kind === "note") {
                      notify(t("common.saved") + " · " + saved);
                      return;
                    }
                    if (plan.kind === "collection") {
                      const title = String(plan.change.name);
                      setCollections(old => [...old.filter(x => x.key !== saved), { key: saved, title }]);
                      setCollection(saved);
                      setName(title);
                    } else if (plan.direction === "send") {
                      setCollection("");
                      select("");
                      list([]);
                    }
                    await reload();
                    if (changes && !plan.kind) await searchPage(0, true);
                    notify(t("common.saved") + " · " + saved);
                  } catch (e) {
                    // A rejected precondition is definitive. A lost response is not.
                    if (nothingWritten(e)) clearPending();
                    throw e;
                  } finally {
                    show(null);
                  }
                })
              }
            >
              {plan.direction === "import" ? t("zotero.applyToAdept") : t("zotero.writeToZotero")}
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
              {t("common.cancel")}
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
