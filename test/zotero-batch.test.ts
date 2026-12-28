import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import {
  applyBatch,
  changedRecord,
  inWords,
  nothingWritten,
  planToCheck,
  previewBatch,
  type BatchItem,
  type LibraryCall,
} from "../apps/web/src/lib/zoteroBatch.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";
import type { FailureCode } from "../packages/contracts/src/index.ts";

/** A failure of the host, as the window gets it. The window must not read the message. */
const failure = (code: FailureCode, message = "Text", details?: object) =>
  new ClientRpcError({ version: 1, code, message, ...(details ? { details } : {}) });

/** What the desktop app answers. A test gives only the fields that matter to it. */
const host = (answer: (action: string, params: any) => Promise<object | undefined>) => answer as LibraryCall;
const plan = (planId: string) => ({ planId, server: "local", before: null, change: {} });
const entries = (): BatchItem[] =>
  ["AAAAAAAA", "BBBBBBBB", "CCCCCCCC", "DDDDDDDD"].map((key, i) => ({
    source: { server: "local", version: i + 1, title: "Fixture", key, citationId: "record" + i },
    direction: i % 2 ? "send" : "import",
  }));
test("Zotero batch rejects changed instances, limits application to approved rows and retains partial success", async () => {
  const rows = entries();
  const cancel: string[] = [];
  const pending: (string | null)[] = [];
  const update = (row: BatchItem) => {
    rows[rows.findIndex(x => x.source.key === row.source.key)] = row;
  };
  const signal = new AbortController().signal;
  await previewBatch(
    host(async (method, p) => {
      if (method === "sync.cancel") {
        cancel.push(p.planId);
        return;
      }
      assert.equal(method, "sync.preview");
      const i = rows.findIndex(x => x.source.key === p.key);
      assert.equal(p.direction, rows[i].direction);
      return {
        server: i === 2 ? "other" : "local",
        version: i + 1,
        planId: String(i),
        conflicts: i === 3 ? ["title"] : [],
      };
    }),
    { channel: "desktop", library: "users/0" },
    rows,
    update,
    signal,
  );
  assert.deepEqual(cancel, ["2"]);
  assert.equal(rows[2].error, "Zotero conflict");
  const sent: string[] = [];
  const apply = () =>
    applyBatch(
      host(async (method, p) => {
        assert.equal(method, "sync.apply");
        sent.push(p.planId);
        if (p.planId === "0") throw failure("REVIEW_CONFLICT");
        assert.equal(p.resolveConflicts, true);
        return { key: "DDDDDDDD" };
      }),
      rows,
      id => pending.push(id),
      update,
      signal,
    );
  await apply();
  assert.deepEqual(sent, []);
  rows[0].decision = rows[3].decision = true;
  await apply();
  await apply();
  assert.deepEqual(sent, ["0", "3"]);
  assert.deepEqual(pending, ["0", null, "3", null]);
  assert.equal(rows[3].applied, "DDDDDDDD");
});

test("Lost acknowledgement stops a Zotero batch and retains its receipt ID, cancellation stops between records", async () => {
  const rows = entries().map((r, i) => ({ ...r, decision: true, plan: plan(String(i)) }));
  const controller = new AbortController();
  const pending: (string | null)[] = [];
  const completed: BatchItem[] = [];
  await applyBatch(
    async () => {
      throw Error("Network");
    },
    rows,
    id => pending.push(id),
    item => completed.push(item),
    controller.signal,
  );
  assert.deepEqual([...pending], ["0"]);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].uncertain, true);
  await applyBatch(
    host(async () => {
      controller.abort();
      return { key: "B" };
    }),
    rows.slice(1),
    id => pending.push(id),
    item => completed.push(item),
    controller.signal,
  );
  assert.deepEqual(pending, ["0", "1", null]);
  assert.equal(completed.length, 2);
});

test("the code of a failure says whether a Zotero batch goes on, stops, or has to look at the receipt", async () => {
  /** Applies two records, the first with this failure, and says what happens. */
  const after = async (error: unknown) => {
    const rows = entries()
      .slice(0, 2)
      .map((r, i) => ({ ...r, decision: true, plan: plan(String(i)) }));
    let pending: string | null = null;
    const sent: string[] = [];
    const changed: BatchItem[] = [];
    await applyBatch(
      host(async (_, p) => {
        sent.push(p.planId);
        if (p.planId === "0") throw error;
        return { key: "B" };
      }),
      rows,
      id => (pending = id),
      row => changed.push(row),
      new AbortController().signal,
    );
    assert.equal(changed[0].error, (error as Error).message);
    assert.equal(changed[0].uncertain, pending === "0");
    assert.equal(nothingWritten(error), pending === null);
    return pending === "0" ? "receipt" : sent.length === 2 ? "next" : "stop";
  };
  const outcomes: [FailureCode, string][] = [
    ["REVIEW_CONFLICT", "next"],
    ["INVALID_REQUEST", "next"],
    ["ATTEMPT_ACTIVE", "next"],
    ["UNAUTHORIZED", "stop"],
    ["RESOURCE_LIMIT_EXCEEDED", "stop"],
    ["ATTEMPT_UNCERTAIN", "receipt"],
    ["SERVICE_ERROR", "receipt"],
    ["TRANSPORT_ERROR", "receipt"],
    ["REQUEST_ID_REUSED", "receipt"],
    ["RECOVERY_REQUIRED", "receipt"],
  ];
  for (const [code, outcome] of outcomes) assert.equal(await after(failure(code)), outcome, code);
  // The host has asked Zotero in vain. It has another code if Zotero may have got the write.
  for (const sent of [true, false])
    assert.equal(await after(failure("TRANSPORT_ERROR", "away", { zotero: "desktop", sent })), "stop");
  const lost = failure("ATTEMPT_UNCERTAIN", "away", { zotero: "desktop", sent: true });
  assert.equal(await after(lost), "receipt");
  // Neither the text of the host nor an error of another kind counts.
  assert.equal(await after(failure("SERVICE_ERROR", "Zotero conflict")), "receipt");
  assert.equal(await after(Error("Zotero HTTP 412")), "receipt");
});

test("a source whose earlier write is open stops a batch, and the receipt of that write is the one to check", async () => {
  const rows = entries().map((r, i) => ({ ...r, decision: true, plan: plan(String(i)) }));
  const pending: (string | null)[] = [];
  const changed: BatchItem[] = [];
  const open = failure("ATTEMPT_UNCERTAIN", "Check", { planId: "earlier" });
  await applyBatch(
    async () => {
      throw open;
    },
    rows,
    id => pending.push(id),
    row => changed.push(row),
    new AbortController().signal,
  );
  assert.deepEqual(pending, ["0", "earlier"]);
  assert.deepEqual(
    changed.map(row => [row.source.key, row.error, row.uncertain]),
    [["AAAAAAAA", "Check", false]],
  );
  assert.equal(planToCheck(open), "earlier");
  for (const other of [failure("ATTEMPT_UNCERTAIN"), failure("REVIEW_CONFLICT", "x", { planId: "p" }), Error("x")])
    assert.equal(planToCheck(other), undefined);
});

test("the window says in its language that Zotero does not answer, and keeps the code and the details", () => {
  const say = (locale: "en" | "ru", error: unknown) => {
    const catalog = JSON.parse(fs.readFileSync(`apps/web/src/i18n/${locale}.json`, "utf8"));
    return inWords((key, vars) => catalog[key].replace("{key}", String(vars?.key)), error);
  };
  const texts: [details: object, en: RegExp, ru: RegExp][] = [
    [{ zotero: "desktop", sent: false }, /Start Zotero/, /Запустите Zotero/],
    [{ zotero: "web", sent: false }, /internet connection/, /подключение к интернету/],
    [{ zotero: "desktop", sent: true }, /did not answer in time/, /не ответил вовремя/],
    [{ zotero: "web", sent: true }, /did not answer in time/, /не ответил вовремя/],
  ];
  for (const code of ["TRANSPORT_ERROR", "ATTEMPT_UNCERTAIN"] as const)
    for (const [details, en, ru] of texts) {
      const error = failure(code, "Zotero did not answer (ECONNRESET)", details);
      for (const [locale, text] of [
        ["en", en],
        ["ru", ru],
      ] as const) {
        const said = say(locale, error);
        assert.ok(said instanceof ClientRpcError);
        assert.match(said.message, text);
        assert.ok(said.message.endsWith(`(${code} · Zotero did not answer (ECONNRESET))`), said.message);
        assert.deepEqual(said.failure, { ...error.failure, message: said.message });
      }
    }
  const changed = failure("REVIEW_CONFLICT", "Zotero conflict", { changedRecord: "ABCD2345" });
  for (const [locale, text] of [
    ["en", /record ABCD2345 in Zotero has other contents/],
    ["ru", /записи ABCD2345 в Zotero отличается/],
  ] as const) {
    const said = say(locale, changed);
    assert.ok(said instanceof ClientRpcError);
    assert.match(said.message, text);
    assert.equal(changedRecord(said), "ABCD2345");
  }
  // The host itself is lost, or this is not about Zotero at all.
  for (const [other, text] of [
    [failure("TRANSPORT_ERROR"), /^Нет связи с хостом\. \(TRANSPORT_ERROR · /],
    [failure("REVIEW_CONFLICT", "x", { version: 8 }), /^За это время что-то изменилось.* \(REVIEW_CONFLICT · x\)$/],
  ] as const)
    assert.match((say("ru", other) as Error).message, text);
  for (const other of [Error("x"), "x"]) assert.equal(say("ru", other), other);
});
