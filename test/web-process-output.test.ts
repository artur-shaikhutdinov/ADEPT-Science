// The "Process Output" tab of the bottom drawer: the log benchmark and the output of the script runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { HostClient } from "../apps/server/src/index.ts";
import { LogJobReader, type LogState } from "../apps/web/src/lib/logJob.ts";
import { RunOutputReader, scriptRuns, type RunOutput } from "../apps/web/src/lib/runOutput.ts";
import type { WsTransportClient } from "../apps/web/src/transport/client.ts";
import { probeSandbox } from "../packages/execution/src/index.ts";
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

  // Another window started a job: its lines are read from the first one.
  void reader.follow();
  (await next("jobs.status")).answer(job("third", "running"));
  const thirdLines = await next("jobs.lines");
  assert.deepEqual(thirdLines.params, { jobId: "third", from: 0, limit: 5000 });
  thirdLines.answer(page(0, 1));
  await until(() => seen.length === 5, "the job of the other window");

  // The project is closed or another one is opened while the job is running.
  const last = await next("jobs.status");
  reader.stop();
  last.answer(job("third", "running"));
  await pause(400);
  assert.equal(held.length, 0);
  assert.equal(seen.length, 5);
});

test("the log benchmark: a state that was asked for before the start of a new job is not shown", async () => {
  const { client, next } = heldClient();
  const seen: (string | undefined)[] = [];
  const reader = new LogJobReader(client, "p", s => seen.push(s.job?.id));
  void reader.follow();
  const before = await next("jobs.status");
  const started = reader.start();
  (await next("jobs.load")).answer(job("new", "running"));
  await started;
  before.answer(job("old", "completed"));
  await next("jobs.status");
  assert.deepEqual(seen, ["new"]);
  reader.stop();
});

test(
  "the output of a script run: while it is active, both streams, and nothing twice",
  { timeout: 90_000 },
  async t => {
    if (probeSandbox().driver === "none") return t.skip("no OS sandbox on this host");
    const { base, root, projectId, journal } = await rpcHost(t, seedResults);
    const { client } = await HostClient.connect({ hostDir: `${base}/host`, transport: "ws" });
    t.after(() => client.close());
    const meta = { projectId };
    // Bytes, so that Python changes neither the encoding nor the line ends.
    fs.writeFileSync(
      path.join(root, "talk.py"),
      `import sys, time
def say(stream, text):
    stream.buffer.write(text.encode()); stream.buffer.flush()
say(sys.stdout, "начало\\n"); say(sys.stderr, "warning\\n")
time.sleep(3)
for n in range(200): say(sys.stdout, f"строка {n}\\n")
say(sys.stderr, "done\\n")
`,
    );
    // Every fourth request finds no connection.
    let requests = 0;
    const flaky = {
      request: (...args: [any, any, any]) =>
        ++requests % 4 === 0 ? Promise.reject(new Error("Host WebSocket is not connected")) : client.request(...args),
    } as unknown as Client;
    let outputs: RunOutput[] = [];
    const reader = new RunOutputReader(flaky, projectId, now => (outputs = now));
    t.after(() => reader.stop());
    // Python can say this once at its start in the Windows sandbox (it does so on the GitHub runners).
    const own = (output: string) => output.replace(/^Failed to find real location of [^\n]*\n/, "");
    const text = (stream: string) => own(outputs.find(o => o.stream === stream)?.text ?? "");
    const refresh = async () => reader.follow(scriptRuns(await client.request("project.inspect", {}, meta)));

    const runs = async () => scriptRuns(await client.request("project.inspect", {}, meta));
    assert.deepEqual(await runs(), [], "the results of the project have no output");
    await refresh();
    const spec = { attemptId: "talk", requestId: "talk", entrypointPath: "talk.py" };
    await client.request("exec.run.start", { spec }, meta);
    const ended = () => journal().some(e => e.type === "AttemptTerminal" && e.data.attempt === "talk");
    try {
      await refresh();
      await until(() => text("stdout") !== "" && text("stderr") !== "", "output of the active run");
      assert.deepEqual(await runs(), [{ attemptId: "talk", ended: false }], "the run is still active");
      assert.deepEqual([text("stdout"), text("stderr")], ["начало\n", "warning\n"]);
    } finally {
      await until(ended, "the end of the run");
    }
    const whole = "начало\n" + Array.from({ length: 200 }, (_, n) => `строка ${n}\n`).join("");
    // The window does this after an event and when the connection is back.
    for (let i = 0; i < 100 && !(text("stdout") === whole && text("stderr").endsWith("done\n")); i++) {
      await refresh();
      await pause(100);
    }
    const shown = outputs.map(o => (o.stream === "stderr" ? { ...o, text: own(o.text) } : o));
    assert.deepEqual(shown, [
      { attemptId: "talk", stream: "stdout", text: whole, cut: false },
      { attemptId: "talk", stream: "stderr", text: "warning\ndone\n", cut: false },
    ]);

    // A window that opens the project later shows the same.
    assert.deepEqual(await runs(), [{ attemptId: "talk", ended: true }]);
    let later: RunOutput[] = [];
    const second = new RunOutputReader(client as Client, projectId, now => (later = now));
    t.after(() => second.stop());
    second.follow(scriptRuns(await client.request("project.inspect", {}, meta)));
    await until(() => later.length === 2, "both streams");
    assert.deepEqual(later, outputs);
  },
);

/** A host with the output of runs in memory, which cuts pages by bytes like the real one. */
function memoryHost() {
  const files = new Map<string, Buffer>();
  const asked: string[] = [];
  const write = (attemptId: string, data: string | Uint8Array, stream = "stdout") => {
    const key = `${attemptId} ${stream}`;
    files.set(key, Buffer.concat([files.get(key) ?? Buffer.alloc(0), Buffer.from(data as string)]));
  };
  const client = {
    request: async (method: string, params: any) => {
      assert.equal(method, "exec.run.logs");
      const { attemptId, stream, byteOffset, maxBytes } = params;
      asked.push(`${attemptId} ${stream}`);
      const all = files.get(`${attemptId} ${stream}`) ?? Buffer.alloc(0);
      const bytes = all.subarray(byteOffset, byteOffset + maxBytes);
      return { nextOffset: byteOffset + bytes.length, totalBytes: all.length, text: bytes.toString("utf8") };
    },
  } as unknown as Client;
  let outputs: RunOutput[] = [];
  const reader = new RunOutputReader(client, "p", now => (outputs = now));
  const texts = () => Object.fromEntries(outputs.map(o => [`${o.attemptId} ${o.stream}`, o.text]));
  return { write, asked, reader, texts, outputs: () => outputs };
}

const active = (attemptId: string) => ({ attemptId, ended: false });
const over = (attemptId: string) => ({ attemptId, ended: true });

test("the output of script runs: characters that are cut, and bytes that are no text", async t => {
  const { write, reader, texts } = memoryHost();
  t.after(() => reader.stop());
  const euro = Buffer.from("€");
  write("r", "a");
  write("r", euro.subarray(0, 1));
  reader.follow([active("r")]);
  await until(() => texts()["r stdout"] === "a", "the whole character");
  await pause(600);
  assert.equal(texts()["r stdout"], "a", "the beginning of a character is not shown");
  write("r", euro.subarray(1));
  await until(() => texts()["r stdout"] === "a€", "the character, once it is whole");
  // Not text, and not at the end of the page: it does not stop what comes after it.
  write("r", Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff]));
  await until(() => texts()["r stdout"].length === 7, "the bytes");
  write("r", "b");
  await until(() => texts()["r stdout"] === "a€" + "\uFFFD".repeat(5) + "b", "the text after the bytes");
  // A run can end in the middle of a character.
  write("r", euro.subarray(0, 2));
  reader.follow([over("r")]);
  await until(() => texts()["r stdout"].endsWith("b\uFFFD"), "the last bytes");
});

test("the output of script runs: the same error of an active run is in the console once", async t => {
  const error = t.mock.method(console, "error", () => {});
  let requests = 0;
  const client = {
    request: async () => {
      requests++;
      throw new Error("The output is damaged");
    },
  } as unknown as Client;
  const reader = new RunOutputReader(client, "p", () => {});
  t.after(() => reader.stop());
  reader.follow([active("r")]);
  await until(() => requests >= 4, "two rounds");
  assert.deepEqual(
    error.mock.calls.map(call => call.arguments),
    [["The output of a run was not read: The output is damaged"]],
  );
});

test("the output of script runs: only the end of a long output, and the last runs", async t => {
  const { write, asked, reader, texts, outputs } = memoryHost();
  t.after(() => reader.stop());
  const limit = 32 * 1024;
  // An odd number of bytes: the jump to the end lands inside a character.
  write("long", "я".repeat(100_000) + "!");
  write("long", "short", "stderr");
  reader.follow([over("long")]);
  await until(() => outputs().length === 2, "both streams");
  const pages = asked.filter(key => key === "long stdout").length;
  assert.ok(pages <= 5, `the middle is left out, not read: ${pages} pages`);
  const [stdout, stderr] = outputs();
  assert.deepEqual([stderr.text, stderr.cut], ["short", false]);
  assert.equal(stdout.cut, true);
  assert.match(stdout.text, /^я+!$/);
  assert.ok(Buffer.byteLength(stdout.text) > limit - 4 && stdout.text.length <= limit, String(stdout.text.length));

  // Output that comes in small parts is bounded too, and a pair of UTF-16 units is not cut in half.
  write("grows", "x");
  reader.follow([over("long"), active("grows")]);
  for (let i = 0; i < 4; i++) {
    write("grows", "😀".repeat(5000));
    const { length } = asked;
    await until(() => asked.length >= length + 4, "the next round");
  }
  write("grows", "!");
  await until(() => texts()["grows stdout"].endsWith("!"), "all parts");
  assert.ok(texts()["grows stdout"].length >= limit - 1);
  assert.match(texts()["grows stdout"], /^(😀)+!$/u);

  // An ended run is not read again, and an active one stays although newer ones have ended.
  const runs = ["1", "2", "3", "4", "5"];
  for (const id of runs) write(id, `output ${id}`);
  asked.length = 0;
  reader.follow([over("long"), active("grows"), ...runs.map(over)]);
  await until(() => "5 stdout" in texts(), "the new runs");
  assert.deepEqual(Object.keys(texts()), ["grows stdout", "2 stdout", "3 stdout", "4 stdout", "5 stdout"]);
  assert.ok(!asked.includes("long stdout"));
  await pause(600);
  assert.equal(asked.filter(key => key === "5 stdout").length, 1);

  // Nothing is kept of a run that is not shown.
  reader.follow([over("long")]);
  await until(() => asked.includes("long stdout"), "it is read again");
});

test("the output of script runs: a hidden panel asks nothing, and a project that was left shows nothing", async () => {
  const { write, asked, reader, texts } = memoryHost();
  write("r", "one ");
  reader.follow([active("r")]);
  await until(() => texts()["r stdout"] === "one ", "the first part");
  reader.pause();
  await pause(600);
  write("r", "two ");
  const { length } = asked;
  await pause(600);
  assert.equal(asked.length, length);
  reader.follow([active("r")]);
  await until(() => texts()["r stdout"] === "one two ", "goes on from the same position");
  write("r", "three");
  reader.follow([over("r")]);
  reader.stop();
  await pause(600);
  assert.equal(texts()["r stdout"], "one two ");
});

test("the output of script runs: an answer that comes after the project was left is not shown", async () => {
  const { client, held, next } = heldClient();
  let shown = 0;
  const reader = new RunOutputReader(client, "p", () => shown++);
  reader.follow([active("r")]);
  const request = await next("exec.run.logs");
  assert.deepEqual(request.meta, { projectId: "p" });
  reader.stop();
  request.answer({ nextOffset: 4, totalBytes: 4, text: "late" });
  await pause(600);
  assert.deepEqual([shown, held.length], [0, 0]);
});
