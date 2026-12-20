import test from "node:test";
import assert from "node:assert/strict";
import { previewBatch, applyBatch, type BatchItem } from "../apps/web/src/lib/zoteroBatch.ts";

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
    async (method, p: any) => {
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
    },
    {},
    rows,
    update,
    signal,
  );
  assert.deepEqual(cancel, ["2"]);
  assert.equal(rows[2].error, "Zotero conflict");
  const sent: string[] = [];
  const apply = () =>
    applyBatch(
      async (method, p: any) => {
        assert.equal(method, "sync.apply");
        sent.push(p.planId);
        if (p.planId === "0") throw Error("Zotero HTTP 412");
        assert.equal(p.resolveConflicts, true);
        return { key: "DDDDDDDD" };
      },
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
  const rows = entries().map((r, i) => ({ ...r, decision: true, plan: { planId: String(i) } }));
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
  assert.deepEqual(pending, ["0"]);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].uncertain, true);
  await applyBatch(
    async () => {
      controller.abort();
      return { key: "B" };
    },
    rows.slice(1),
    id => pending.push(id),
    item => completed.push(item),
    controller.signal,
  );
  assert.deepEqual(pending, ["0", "1", null]);
  assert.equal(completed.length, 2);
});
