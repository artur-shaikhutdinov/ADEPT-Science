import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureHost, HostClient } from "../apps/server/src/index.ts";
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
  sequence: number;
  alreadyInitialized?: boolean;
  summary: { attempts: Array<{ id: string }> };
};

// UX-01 (#80): host.sample.open reports ephemeral progress to its caller, and concurrent opens share one run.

async function withHost(prefix: string, fn: (client: HostClient) => Promise<void>) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const hostDir = path.join(tmp, "host");
  await ensureHost(hostDir);
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    await fn(client);
  } finally {
    try {
      await client.request("host.shutdown");
    } catch {
      // the host may already be gone
    }
    client.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  }
}

/** Collects the progress frames of one call, and records whether the response came after all of them. */
function collect(client: HostClient, progressId: string) {
  const frames: RpcEvtFrame[] = [];
  const off = client.onStream(progressId, ev => frames.push(ev));
  return { frames, off };
}

const stages = (frames: RpcEvtFrame[]) =>
  frames.map(f => {
    const p = f.payload as SampleProgress;
    return `${p.stage}${p.attemptId ? ":" + p.attemptId : ""} ${p.step}/${p.totalSteps}`;
  });

test("UX-01: oscillator open streams ordered provisional stages before the result, none on reopen", async () => {
  await withHost("adept-ux01-osc-", async client => {
    const progressId = newProgressId();
    const { frames, off } = collect(client, progressId);
    const opened = await client.request<OpenResult>("host.sample.open", { kind: "oscillator", progressId });
    const atResponse = frames.length;
    off();
    assert.equal(opened.alreadyInitialized, false);
    assert.equal(opened.summary.attempts.length, 4);
    assert.deepEqual(stages(frames), [
      "preparing 0/4",
      "run:R1 1/4",
      "run:unit-error 2/4",
      "run:R2 3/4",
      "calibration:CAL1 4/4",
    ]);
    assert.equal(atResponse, frames.length, "every frame arrives before the result");
    let last = -1;
    for (const f of frames) {
      assert.equal(f.topic, SAMPLE_PROGRESS_TOPIC);
      assert.equal(f.provisional, true);
      const p = sampleProgressSchema.parse(f.payload);
      assert.equal(p.sample, "oscillator");
      assert.ok(p.sequence >= last && p.sequence <= opened.sequence, "sequence is monotonic and not ahead");
      last = p.sequence;
    }

    // Reopening an initialized sample does no work: only the preparing frame.
    const againId = newProgressId();
    const again = collect(client, againId);
    const second = await client.request<OpenResult>("host.sample.open", { kind: "oscillator", progressId: againId });
    again.off();
    assert.equal(second.alreadyInitialized, true);
    assert.equal(second.projectId, opened.projectId);
    assert.deepEqual(stages(again.frames), ["preparing 0/4"]);

    // Without a progressId the call is as before: no frames on any stream.
    const any: RpcEvtFrame[] = [];
    const offAny = client.onAnyEvent(ev => {
      if (ev.topic === SAMPLE_PROGRESS_TOPIC) any.push(ev);
    });
    await client.request<OpenResult>("host.sample.open", { kind: "oscillator" });
    offAny();
    assert.equal(any.length, 0);
  });
});

test("UX-01: concurrent oscillator opens share one run and both get the full summary", async () => {
  await withHost("adept-ux01-coalesce-", async client => {
    const a = newProgressId();
    const b = newProgressId();
    const ca = collect(client, a);
    const cb = collect(client, b);
    const [first, second] = await Promise.all([
      client.request<OpenResult>("host.sample.open", { kind: "oscillator", progressId: a }),
      client.request<OpenResult>("host.sample.open", { kind: "oscillator", progressId: b }),
    ]);
    ca.off();
    cb.off();
    assert.equal(first.projectId, second.projectId);
    assert.equal(first.summary.attempts.length, 4);
    assert.equal(second.summary.attempts.length, 4, "the second caller is not handed a partial summary");
    assert.equal(second.sequence, first.sequence);
    assert.equal(stages(ca.frames).length, 5);
    assert.deepEqual(stages(cb.frames), ["preparing 0/4"], "the waiting caller only sees preparing");
    const ids = new Set(first.summary.attempts.map(x => x.id));
    assert.deepEqual([...ids].sort(), ["CAL1", "R1", "R2", "unit-error"].sort());
  });
});

test("UX-01: gallery and manuscript send one preparing frame; concurrent opens share the result", async () => {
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
      assert.deepEqual(stages(ca.frames), ["preparing 0/1"], kind);
      assert.deepEqual(stages(cb.frames), ["preparing 0/1"], kind);
      assert.equal((ca.frames[0].payload as SampleProgress).sample, kind);
    }
  });
});

test("UX-01: host.sample.open fails closed on a bad progressId or kind", async () => {
  await withHost("adept-ux01-invalid-", async client => {
    for (const progressId of ["", "has space", "x".repeat(65), "../evil", 42]) {
      await assert.rejects(
        () => client.request("host.sample.open", { kind: "gallery", progressId }),
        /progressId must be/,
        String(progressId),
      );
    }
    await assert.rejects(() => client.request("host.sample.open", { kind: "nope" }), /Unsupported sample/);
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
  assert.equal(elapsedSeconds(opening, 3_999), 2);
  assert.equal(elapsedSeconds(opening, 0), 0);
});
