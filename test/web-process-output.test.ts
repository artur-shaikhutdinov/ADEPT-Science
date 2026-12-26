// The "Process Output" tab of the bottom drawer: the log benchmark and the output of the script runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient } from "../apps/server/src/index.ts";
import { LogJobReader, type LogState } from "../apps/web/src/lib/logJob.ts";
import type { WsTransportClient } from "../apps/web/src/transport/client.ts";
import { rpcHost, seedResults } from "./rpc-fixture.ts";

type Client = Pick<WsTransportClient, "request">;

async function until(condition: () => boolean, what: string) {
  for (let i = 0; i < 1500 && !condition(); i++) await pause(20);
  assert.ok(condition(), what);
}

/** A client whose answers the test gives, in any order. */
function heldClient() {
  type Held = { method: string; params: any; meta: any; answer: (value: unknown) => void; fail: (e: Error) => void };
  const held: Held[] = [];
  const client = {
    request: (method: string, params: unknown, meta: unknown) =>
      new Promise((answer, fail) => held.push({ method, params, meta, answer, fail })),
  } as unknown as Client;
  /** The oldest open request, which must be for this method. */
  const next = async (method: string) => {
    await until(() => held.length > 0, `${method} was asked`);
    const request = held.shift()!;
    assert.equal(request.method, method);
    return request;
  };
  return { client, held, next };
}

const line = (n: number) => String(n).padStart(6, "0");
const job = (id: string, state: string) => ({ id, state, pid: 1, grandchild: 0, lines: 0 });
const page = (from: number, count: number, total = from + count) => ({
  from,
  next: from + count,
  total,
  lines: Array.from({ length: count }, (_, i) => line(from + i)),
});

test("the log benchmark: read to its end, shown again by a new window, and cancelled", { timeout: 60_000 }, async t => {
  const { base, projectId } = await rpcHost(t, seedResults);
  const { client } = await HostClient.connect({ hostDir: `${base}/host`, transport: "ws" });
  t.after(() => client.close());
  const reader = () => {
    const seen: LogState[] = [];
    const reader = new LogJobReader(client as Client, projectId, state => seen.push(state));
    t.after(() => reader.stop());
    return { reader, seen, last: () => seen.at(-1) };
  };
  const ended = (state?: LogState) => state?.job?.state !== undefined && !/running|cancelling/.test(state.job.state);

  const first = reader();
  await first.reader.follow();
  assert.deepEqual(first.seen, [], "a project without a job");
  await first.reader.cancel();
  await first.reader.start();
  await assert.rejects(first.reader.start(), /Invalid or overlapping workload/);
  assert.deepEqual([first.last()?.count, first.last()?.job?.state], [0, "running"]);
  await until(() => first.last()!.count > 0, "lines while the job is running");
  assert.equal(first.last()!.job!.state, "running");
  // Another window opens the project meanwhile.
  const second = reader();
  void second.reader.follow();
  for (const { seen, last } of [first, second]) {
    await until(() => ended(last()) && last()!.count === 100000, "the end of the job");
    assert.equal(last()!.job!.state, "completed");
    assert.deepEqual(last()!.tail, page(99800, 200).lines);
    const counts = seen.map(state => state.count);
    assert.deepEqual(
      counts,
      counts.toSorted((a, b) => a - b),
    );
  }

  const id = first.last()!.job!.id;
  await first.reader.start();
  await until(() => first.last()!.count > 0 && first.last()!.job!.id !== id, "lines of the next job");
  await first.reader.cancel();
  await until(() => ended(first.last()), "the end of the cancelled job");
  assert.equal(first.last()!.job!.state, "cancelled");
  assert.ok(first.last()!.count < 100000);
  assert.deepEqual(first.last()!.tail, page(0, first.last()!.count).lines.slice(-200));
});

test("the log benchmark: late answers, a lost connection and another project", async () => {
  const { client, held, next } = heldClient();
  const seen: [string | undefined, string | undefined, number][] = [];
  const reader = new LogJobReader(client, "p", s => seen.push([s.job?.id, s.job?.state, s.count]));

  // The last job of the project has ended. The user starts a new one while its last lines are read.
  void reader.follow();
  void reader.follow();
  const status = await next("jobs.status");
  assert.deepEqual(status.meta, { projectId: "p" });
  assert.equal(held.length, 0, "one reader asks once");
  status.answer(job("old", "completed"));
  (await next("jobs.lines")).answer(page(0, 2, 4));
  const lateLines = await next("jobs.lines");
  assert.deepEqual(lateLines.params, { jobId: "old", from: 2, limit: 5000 });
  const started = reader.start();
  (await next("jobs.load")).answer(job("new", "running"));
  await started;
  lateLines.answer(page(2, 2));
  const lateStatus = await next("jobs.status");
  assert.deepEqual(seen, [
    ["old", "completed", 2],
    ["new", "running", 0],
  ]);

  // Without a connection it stops, and goes on from the same line.
  lateStatus.answer(job("new", "running"));
  (await next("jobs.lines")).answer(page(0, 3));
  (await next("jobs.status")).fail(new Error("Host WebSocket closed"));
  await pause(400);
  assert.equal(held.length, 0);
  void reader.follow();
  (await next("jobs.status")).answer(job("new", "completed"));
  const rest = await next("jobs.lines");
  assert.equal(rest.params.from, 3);
  rest.answer(page(3, 1));
  await pause(400);
  assert.deepEqual(seen.slice(2), [
    ["new", "running", 3],
    ["new", "completed", 4],
  ]);
  assert.equal(held.length, 0, "an ended job is not asked for again");

  // The project is closed or another one is opened.
  void reader.follow();
  const last = await next("jobs.status");
  reader.stop();
  last.answer(job("new", "running"));
  await pause(400);
  assert.equal(held.length, 0);
  assert.equal(seen.length, 4);
});
