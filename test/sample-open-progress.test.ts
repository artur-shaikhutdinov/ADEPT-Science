import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostClient, HostServer } from "../apps/server/src/index.ts";
import {
  SAMPLE_PROGRESS_TOPIC,
  sampleProgressSchema,
  type RpcEvtFrame,
  type SampleProgress,
} from "../packages/contracts/src/browser.ts";
import {
  elapsedSeconds,
  newProgressId,
  parseSampleProgress,
  sampleStageText,
  type SampleTranslate,
} from "../apps/web/src/lib/sampleProgress.ts";

const messages = (locale: "en" | "ru") =>
  JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "../apps/web/src/i18n", locale + ".json"), "utf8"));
const translator =
  (locale: "en" | "ru"): SampleTranslate =>
  (key, vars) =>
    String(messages(locale)[key]).replace(/\{(\w+)\}/g, (_, name) => String(vars?.[name] ?? ""));

type OpenResult = {
  projectId: string;
  root: string;
  sequence: number;
  alreadyInitialized?: boolean;
  summary: { attempts: Array<{ id: string }> };
};

// UX-01 (#80): host.sample.open reports ephemeral progress to its caller, and concurrent opens share one run.

/** An in-process host, so a test can also look at its state (e.g. hold a sample as a running demo would). */
async function withHost(
  prefix: string,
  fn: (client: HostClient, hostDir: string, server: HostServer) => Promise<void>,
) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const hostDir = path.join(tmp, "host");
  const server = new HostServer(hostDir);
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    await fn(client, hostDir, server);
  } finally {
    client.close();
    await server.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  }
}

/** Collects the progress frames of one call. */
function collect(client: HostClient, progressId: string) {
  const frames: RpcEvtFrame[] = [];
  const off = client.onStream(progressId, ev => frames.push(ev));
  return { frames, off };
}

const label = (f: RpcEvtFrame) => {
  const p = f.payload as SampleProgress;
  return `${p.stage}${p.attemptId ? ":" + p.attemptId : ""} ${p.step}/${p.totalSteps}`;
};
const stages = (frames: RpcEvtFrame[]) => frames.map(label);
const payloads = (frames: RpcEvtFrame[]) => frames.map(f => f.payload as SampleProgress);

async function waitFor(check: () => boolean, what: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out waiting for " + what);
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/** Every file under `dir`, as text (binary files too: a journaled frame would still show its topic string). */
function allText(dir: string): string {
  let out = "";
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    out += entry.isDirectory() ? allText(full) : fs.readFileSync(full, "latin1");
  }
  return out;
}

/** A ServiceError from the host with this failure code (HostClient keeps it in `failure.code`). */
const failsWith = (code: string, message: RegExp) => (err: unknown) => {
  const e = err as { failure?: { code?: string }; message?: string };
  assert.equal(e.failure?.code, code, e.message);
  assert.match(e.message ?? "", message);
  return true;
};

const OSCILLATOR_STAGES = ["preparing 0/4", "run:R1 1/4", "run:unit-error 2/4", "run:R2 3/4", "calibration:CAL1 4/4"];

test("UX-01: oscillator open streams its stages to the caller only, a joiner gets the rest, nothing is journaled", async () => {
  await withHost("adept-ux01-osc-", async (client, hostDir, server) => {
    const other = (await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" })).client;
    try {
      const elsewhere: RpcEvtFrame[] = [];
      const offElsewhere = other.onAnyEvent(ev => {
        if (ev.topic === SAMPLE_PROGRESS_TOPIC) elsewhere.push(ev);
      });
      const a = newProgressId();
      const ca = collect(client, a);
      const first = client.request<OpenResult>("host.sample.open", { kind: "oscillator", progressId: a });
      // A second caller (here: the other connection, as after a reload) joins while R2 or CAL1 is running.
      await waitFor(() => ca.frames.length >= 4, "the R2 stage");
      const b = newProgressId();
      const cb = collect(other, b);
      const joined = other.request<OpenResult>("host.sample.open", { kind: "oscillator", progressId: b });
      const [opened, second] = await Promise.all([first, joined]);
      ca.off();
      cb.off();
      offElsewhere();

      assert.equal(opened.alreadyInitialized, false);
      assert.equal(opened.summary.attempts.length, 4);
      assert.deepEqual(stages(ca.frames), OSCILLATOR_STAGES);
      for (const f of ca.frames) {
        assert.equal(f.topic, SAMPLE_PROGRESS_TOPIC);
        assert.equal(f.provisional, true);
        assert.equal(sampleProgressSchema.parse(f.payload).sample, "oscillator");
      }
      // Each frame announces a step after the previous step's result is journaled: sequences strictly increase.
      const seq = payloads(ca.frames).map(p => p.sequence);
      // preparing and R1 may share the starting length (a fresh project has no events before R1).
      assert.ok(seq[0] <= seq[1], `sequence ${seq.join(",")} starts in order`);
      for (let i = 2; i < seq.length; i++) assert.ok(seq[i] > seq[i - 1], `sequence ${seq.join(",")} increases`);
      assert.ok(seq[seq.length - 1] <= opened.sequence);

      // The joiner gets the frame that was current when it joined (with its real sequence), then every later one.
      assert.ok(cb.frames.length >= 1, "the joiner sees at least the current stage");
      const start = ca.frames.length - cb.frames.length;
      assert.ok(start >= 3, "joined at R2 or CAL1: " + stages(cb.frames).join(", "));
      assert.deepEqual(payloads(cb.frames), payloads(ca.frames).slice(start));
      assert.equal(second.projectId, opened.projectId);
      assert.equal(second.summary.attempts.length, 4, "the joiner is not handed a partial summary");
      // Only the callers that asked hear anything: the other connection gets its own frames, never the first caller's.
      assert.deepEqual(
        elsewhere.map(f => f.streamId),
        cb.frames.map(() => b),
      );

      // Progress is ephemeral: nothing in the sample project's files mentions it.
      const files = allText(path.join(hostDir, "samples", "oscillator"));
      assert.ok(!files.includes(SAMPLE_PROGRESS_TOPIC), "no progress topic in the journal or index");
      assert.ok(!files.includes(a) && !files.includes(b), "no progressId in the journal or index");

      // Reopening an initialized sample does no work: only the preparing frame, with the real journal length.
      const againId = newProgressId();
      const again = collect(client, againId);
      const reopened = await client.request<OpenResult>("host.sample.open", {
        kind: "oscillator",
        progressId: againId,
      });
      again.off();
      assert.equal(reopened.alreadyInitialized, true);
      assert.deepEqual(stages(again.frames), ["preparing 0/4"]);
      assert.equal((again.frames[0].payload as SampleProgress).sequence, reopened.sequence);

      // Without a progressId the call is as before: no frames on any stream.
      const any: RpcEvtFrame[] = [];
      const offAny = client.onAnyEvent(ev => {
        if (ev.topic === SAMPLE_PROGRESS_TOPIC) any.push(ev);
      });
      await client.request<OpenResult>("host.sample.open", { kind: "oscillator" });
      offAny();
      assert.equal(any.length, 0);

      // A failed open rejects every caller and is cleared, so the next open starts afresh.
      const marker = path.join(hostDir, "samples", "oscillator", ".adept", "sample-project.json");
      const good = fs.readFileSync(marker, "utf8");
      fs.writeFileSync(marker, JSON.stringify({ schema: 2, kind: "oscillator", managedByHost: false }));
      const failing = [
        client.request("host.sample.open", { kind: "oscillator", progressId: newProgressId() }),
        other.request("host.sample.open", { kind: "oscillator", progressId: newProgressId() }),
      ];
      for (const call of failing) {
        await assert.rejects(call, failsWith("INVALID_REQUEST", /Unmanaged sample/));
      }
      fs.writeFileSync(marker, good);
      const retried = await client.request<OpenResult>("host.sample.open", { kind: "oscillator" });
      assert.equal(retried.projectId, opened.projectId);

      // A rerun goes through all the stages again.
      const c = newProgressId();
      const cc = collect(client, c);
      await client.request<OpenResult>("host.sample.open", { kind: "oscillator", rerun: true, progressId: c });
      cc.off();
      assert.deepEqual(stages(cc.frames), OSCILLATOR_STAGES);

      // A rerun while a demo run holds the sample fails closed instead of interleaving with it; an open that needs no
      // work still succeeds. (The in-process host lets the test hold the sample as a running demo would.)
      const runtime = (server as unknown as { projects: Map<string, { demoBusy: boolean }> }).projects.get(
        opened.projectId,
      )!;
      runtime.demoBusy = true;
      try {
        await assert.rejects(
          client.request("host.sample.open", { kind: "oscillator", rerun: true }),
          failsWith("ATTEMPT_ACTIVE", /already running/),
        );
        assert.equal(
          (await client.request<OpenResult>("host.sample.open", { kind: "oscillator" })).projectId,
          opened.projectId,
        );
      } finally {
        runtime.demoBusy = false;
      }
    } finally {
      other.close();
    }
  });
});

test("UX-01: gallery and manuscript send one preparing frame; concurrent opens share the result", async () => {
  const markers = {
    gallery: '{"schema":1,"kind":"scientific-artifact-gallery","managedByHost":true}',
    manuscript: '{"kind":"linked-manuscript-lab","managedByHost":true,"schema":1}',
  };
  await withHost("adept-ux01-gallery-", async client => {
    for (const kind of ["gallery", "manuscript"] as const) {
      const a = newProgressId();
      const b = newProgressId();
      const ca = collect(client, a);
      const cb = collect(client, b);
      const [first, second] = await Promise.all([
        client.request<OpenResult>("host.sample.open", { kind, progressId: a }),
        client.request<OpenResult>("host.sample.open", { kind, progressId: b }),
      ]);
      ca.off();
      cb.off();
      assert.equal(first.projectId, second.projectId, kind);
      assert.equal(first.root, second.root, kind);
      assert.equal(fs.readFileSync(path.join(first.root, ".adept", "sample-project.json"), "utf8"), markers[kind]);
      assert.deepEqual(stages(ca.frames), ["preparing 0/1"], kind);
      // The joiner gets the replayed preparing frame: the same payload, not a made-up one.
      assert.deepEqual(payloads(cb.frames), payloads(ca.frames), kind);
      assert.deepEqual(payloads(ca.frames)[0], {
        sample: kind,
        stage: "preparing",
        step: 0,
        totalSteps: 1,
        sequence: 0,
      });
    }
  });
});

test("UX-01: host.sample.open fails closed on a bad progressId or kind", async () => {
  await withHost("adept-ux01-invalid-", async client => {
    for (const progressId of ["", "has space", "x".repeat(65), "../evil", 42]) {
      await assert.rejects(
        () => client.request<unknown>("host.sample.open", { kind: "gallery", progressId }),
        failsWith("INVALID_REQUEST", /progressId must be/),
        String(progressId),
      );
    }
    await assert.rejects(
      () => client.request<unknown>("host.sample.open", { kind: "nope" }),
      failsWith("INVALID_REQUEST", /Unsupported sample/),
    );
  });
});

test("UX-01: progress schema and web parsing reject anything unexpected", () => {
  const ok = { sample: "oscillator", stage: "run", attemptId: "R1", step: 1, totalSteps: 4, sequence: 3 };
  assert.ok(sampleProgressSchema.safeParse(ok).success);
  assert.ok(!sampleProgressSchema.safeParse({ ...ok, stage: "done" }).success, "unknown stage");
  assert.ok(!sampleProgressSchema.safeParse({ ...ok, ready: true }).success, "extra field");
  assert.ok(!sampleProgressSchema.safeParse({ ...ok, step: 5 }).success, "step beyond total");
  assert.ok(!sampleProgressSchema.safeParse({ ...ok, sample: "other" }).success, "unknown sample");

  const id = newProgressId();
  assert.match(id, /^[A-Za-z0-9_-]{1,64}$/);
  assert.notEqual(newProgressId(), id);
  const frame = (over: Partial<RpcEvtFrame>): RpcEvtFrame =>
    ({
      kind: "evt",
      streamId: id,
      topic: SAMPLE_PROGRESS_TOPIC,
      provisional: true,
      payload: ok,
      ...over,
    }) as RpcEvtFrame;
  assert.deepEqual(parseSampleProgress(frame({}), id), ok);
  assert.equal(parseSampleProgress(frame({ streamId: "other" }), id), null, "another call's frame");
  assert.equal(parseSampleProgress(frame({ topic: "project.events" }), id), null, "another topic");
  assert.equal(parseSampleProgress(frame({ payload: { ...ok, stage: "ready" } }), id), null, "invalid payload");

  const opening = { kind: "oscillator" as const, progress: null, loading: false, startedAt: 1_000 };
  assert.equal(sampleStageText(translator("en"), opening), "Preparing the project");
  assert.equal(sampleStageText(translator("en"), { ...opening, progress: ok as SampleProgress }), "Computing R1 (1/4)");
  assert.equal(
    sampleStageText(translator("ru"), {
      ...opening,
      progress: { ...ok, stage: "calibration", attemptId: "CAL1", step: 4 } as SampleProgress,
    }),
    "Калибровка CAL1 (4/4)",
  );
  assert.equal(sampleStageText(translator("en"), { ...opening, loading: true }), "Loading the project");
  // Loading wins over the last frame: the host has answered, the window is catching up.
  assert.equal(
    sampleStageText(translator("en"), { ...opening, loading: true, progress: ok as SampleProgress }),
    "Loading the project",
  );
  assert.equal(elapsedSeconds(opening, 3_999), 2);
  assert.equal(elapsedSeconds(opening, 0), 0);
});
