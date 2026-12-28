// @story US-104, US-126
// An agent that is started again within a session gets its keys only if they are still approved, for the program that is
// there now. One that was switched off in the settings is not started again at all. Neither ends an agent that runs.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultHostConfig,
  type HarnessProfile,
  type HarnessTransportKind,
  type NormalizedTurnEvent,
} from "../packages/contracts/src/index.ts";
import {
  checkCredentialGrant,
  computeExecutableDigest,
  HarnessManager,
  ModelHealthStore,
  type ProfileStore,
} from "../packages/harness/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void };

const KEY = "ADEPT_RESTART_KEY";
const ID = "acp:restart";

// It writes its key to a file at its start. Its first model does not exist any more: an agent that was started for it
// refuses each prompt, and one that was started for another model says its key, in two pieces and at once. Once there is a file
// `broken`, a new agent ends at once.
const AGENT = `
import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
if (process.argv.includes("--version")) { console.log("restart-agent 1.0.0"); process.exit(0); }
const dir = path.dirname(process.argv[1]);
const key = process.env.${KEY} ?? "none";
fs.appendFileSync(path.join(dir, "starts"), key + "\\n");
if (fs.existsSync(path.join(dir, "broken"))) process.exit(3);
const out = m => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const pieces = ["key " + key.slice(0, 9), key.slice(9) + " and " + key];
if (process.argv.includes("--print")) {
  for (const text of pieces) out({ type: "assistant", message: { content: [{ text }] } });
  process.exit(0);
}
let model = "first";
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (method === "session/new") out({ id, result: { sessionId: "s", models: { currentModelId: model } } });
  else if (method === "session/set_model" || method === "session/set_config_option") {
    model = params.modelId ?? params.value;
    out({ id, result: {} });
  } else if (method === "session/prompt") {
    if (model === "first") return out({ id, error: { code: -1, message: "unknown model" } });
    for (const text of pieces)
      out({ method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text } } } });
    out({ id, result: { stopReason: "end_turn" } });
  } else if (id != null) out({ id, result: {} });
});
`;

async function setup(t: TestContext, transport: HarnessTransportKind = "acp") {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-restart-approval-"));
  const script = path.join(base, "agent.mjs");
  fs.writeFileSync(script, AGENT, { mode: 0o755 });
  let executable = script;
  if (process.platform === "win32") {
    executable = path.join(base, "agent.cmd");
    fs.writeFileSync(executable, `@"${process.execPath}" "${script}" %*\r\n`);
  }
  const profile: HarnessProfile = {
    id: ID,
    name: "Restart",
    builtin: false,
    tier: "experimental",
    transport,
    executable,
    arguments: transport === "stream-json" ? ["--print"] : [],
    envRefs: [KEY],
  };
  const config = { ...defaultHostConfig(), allowFallbackToVerifiedModel: true };
  const approve = () => {
    const executableDigest = computeExecutableDigest(executable);
    const { argumentsDigest } = checkCredentialGrant(profile, executableDigest, config);
    config.profileCredentialGrants = { [ID]: { envRefs: [KEY], executableDigest, argumentsDigest, grantedAt: "x" } };
  };
  const revoke = () => (config.profileCredentialGrants = {});
  const switchTo = (enabled: boolean) => (config.profileModelDefaults = { [ID]: { defaultModel: null, enabled } });
  approve();
  const env: NodeJS.ProcessEnv = { ...process.env, [KEY]: "first-key-11111" };
  const project = new Project(path.join(base, "proj"));
  const modelHealth = new ModelHealthStore(null);
  const events: NormalizedTurnEvent[] = [];
  const manager = new HarnessManager(
    project,
    { get: (id: string) => (id === ID ? profile : undefined), list: () => [profile] } as unknown as ProfileStore,
    { homeDir: base, env },
    // Each time as it is now, as from the host: what the session has read at its start does not change.
    { modelHealth, getPolicy: () => ({ ...config }) },
  );
  manager.onEvent(ev => events.push(ev));
  t.after(async () => {
    await manager.closeAll();
    project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const { sessionId } = await manager.startSession({ profileId: ID, allowUnverifiedAuth: true });
  // Known only now, so that the session itself starts with the default.
  modelHealth.recordSuccess(ID, "default", "second");
  const send = async () => {
    const turn = manager.sendTurn({ sessionId, prompt: "Hello", awaitCompletion: true });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, fail) => {
      timer = setTimeout(() => fail(new Error("The turn does not end")), 15_000);
    });
    return (await Promise.race([turn, late]).finally(() => clearTimeout(timer))) as {
      turnId: string;
      outcome: string;
      text: string;
      error?: string;
      errorCode?: string;
    };
  };
  return {
    base,
    executable,
    env,
    project,
    manager,
    sessionId,
    approve,
    revoke,
    switchTo,
    send,
    /** The key of each process, in the order of the starts. */
    starts: () => fs.readFileSync(path.join(base, "starts"), "utf8").trim().split("\n"),
    /** All that the session left for others to read. The wire log keeps each message as it came, so also the two pieces. */
    records: () => {
      const wire = fs.readFileSync(path.join(project.dir, "streams", "harness", `${sessionId}.ndjson`), "utf8");
      return JSON.stringify([events, project.events]) + wire;
    },
    live: () => manager.listSessions().find(s => s.sessionId === sessionId)?.live,
  };
}

test("an agent that is still approved is started again for another model, with the key of now", async t => {
  const { env, send, starts, records, live } = await setup(t);
  env[KEY] = "second-key-22222";
  const turn = await send();
  assert.deepEqual([turn.outcome, turn.text], ["completed", "key [REDACTED] and [REDACTED]"]);
  assert.deepEqual(starts(), ["first-key-11111", "second-key-22222"]);
  assert.doesNotMatch(records(), /first-key-11111|second-key-22222/);
  assert.equal(live(), true);
});

const REFUSALS: [what: string, change: (s: Awaited<ReturnType<typeof setup>>) => void, reason: RegExp][] = [
  ["its approval was revoked", s => void s.revoke(), /requires explicit credential grant for ADEPT_RESTART_KEY/],
  ["its program was replaced", s => fs.appendFileSync(s.executable, "\n"), /executable changed; re-approval required/],
];
for (const [what, change, reason] of REFUSALS) {
  test(`an agent is not started again when ${what}, and the session goes on after a new approval`, async t => {
    const s = await setup(t);
    change(s);
    for (let i = 0; i < 2; i++) {
      const turn = await s.send();
      assert.deepEqual([turn.outcome, turn.errorCode], ["failed", "APPROVAL_REQUIRED"]);
      assert.match(turn.error!, reason);
      assert.match(turn.error!, /'first' is not available.*'second'/);
      assert.equal(s.project.turns.get(turn.turnId)?.outcome, "failed");
    }
    assert.equal(s.starts().length, 1, "no process");
    assert.equal(s.live(), true, "the agent that runs is not ended");

    s.approve();
    assert.equal((await s.send()).outcome, "completed");
    assert.equal(s.starts().length, 2);
    assert.doesNotMatch(s.records(), /first-key-11111/);
  });
}

test("an agent that is switched off is not started again for another model, and the session goes on once it is on", async t => {
  const s = await setup(t);
  s.switchTo(false);
  for (let i = 0; i < 2; i++) {
    const turn = await s.send();
    assert.deepEqual([turn.outcome, turn.errorCode], ["failed", "HARNESS_UNAVAILABLE"]);
    const reason = "the agent cannot be started again with 'second': Harness 'Restart' is disabled in settings";
    assert.equal(turn.error, `The model 'first' is not available, and ${reason}`);
    assert.equal(s.project.turns.get(turn.turnId)?.outcome, "failed");
  }
  assert.equal(s.starts().length, 1, "no process");
  assert.equal(s.live(), true, "the agent that runs is not ended");

  s.switchTo(true);
  assert.equal((await s.send()).outcome, "completed");
  assert.equal(s.starts().length, 2);
  // It runs already, so it is not started for the next turn, and that goes on also if it is switched off meanwhile.
  s.switchTo(false);
  assert.equal((await s.send()).outcome, "completed");
  assert.equal(s.starts().length, 2);
});

test("an agent that is switched off while its old process ends is not started either", async t => {
  const { manager, sessionId, switchTo, send, starts, live } = await setup(t);
  const { sessions } = manager as unknown as { sessions: Map<string, { transport: { close: () => Promise<void> } }> };
  const { transport } = sessions.get(sessionId)!;
  const close = transport.close.bind(transport);
  transport.close = async () => {
    await close();
    switchTo(false);
  };
  assert.equal((await send()).errorCode, "HARNESS_UNAVAILABLE");
  assert.equal(starts().length, 1);
  await manager.closeSession(sessionId);
  assert.equal(live(), false);
});

test("stream-json: an agent that is switched off gets no process for the next turn, and the running one goes on", async t => {
  const { base, manager, sessionId, project, switchTo, send, starts, live } = await setup(t, "stream-json");
  // Switched off while the first turn runs.
  const running = manager.sendTurn({ sessionId, prompt: "Hello", awaitCompletion: true });
  for (let i = 0; i < 500 && !fs.existsSync(path.join(base, "starts")); i++) {
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  switchTo(false);
  assert.equal(((await running) as { outcome: string }).outcome, "completed");

  const refused = await send();
  assert.deepEqual([refused.outcome, refused.errorCode], ["failed", "HARNESS_UNAVAILABLE"]);
  assert.equal(refused.error, "Harness 'Restart' is disabled in settings");
  assert.equal(project.turns.get(refused.turnId)?.outcome, "failed");
  assert.equal(starts().length, 1);
  assert.equal(live(), true);

  switchTo(true);
  assert.equal((await send()).outcome, "completed");
  assert.equal(starts().length, 2);
});

test("a session whose agent could not be started again is closed", async t => {
  const { base, manager, sessionId, send, starts, live } = await setup(t);
  fs.writeFileSync(path.join(base, "broken"), "");
  await manager.sendTurn({ sessionId, prompt: "Hello", awaitCompletion: false });
  await manager.queueTurn({ sessionId, prompt: "Next" });
  for (let i = 0; i < 500 && live(); i++) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(live(), false);
  assert.equal(starts().length, 2);
  await assert.rejects(send(), /No active live session/);
});

test("an approval that is revoked while the old agent ends does not count either", async t => {
  const { manager, sessionId, revoke, send, starts, live } = await setup(t);
  const { sessions } = manager as unknown as { sessions: Map<string, { transport: { close: () => Promise<void> } }> };
  const { transport } = sessions.get(sessionId)!;
  const close = transport.close.bind(transport);
  transport.close = async () => {
    await close();
    revoke();
  };
  assert.equal((await send()).errorCode, "APPROVAL_REQUIRED");
  assert.equal(starts().length, 1);
  await manager.closeSession(sessionId);
  assert.equal(live(), false);
  await assert.rejects(send(), /No active live session/);
});

test("stream-json: each turn starts a process, and only with an approval", async t => {
  const { env, approve, revoke, send, starts, records, project } = await setup(t, "stream-json");
  assert.equal((await send()).text, "key [REDACTED] and [REDACTED]");
  revoke();
  const refused = await send();
  assert.deepEqual([refused.outcome, refused.errorCode], ["failed", "APPROVAL_REQUIRED"]);
  assert.match(refused.error!, /requires explicit credential grant for ADEPT_RESTART_KEY/);
  assert.equal(project.turns.get(refused.turnId)?.outcome, "failed");
  approve();
  env[KEY] = "second-key-22222";
  const turn = await send();
  assert.deepEqual([turn.outcome, turn.text], ["completed", "key [REDACTED] and [REDACTED]"]);
  assert.deepEqual(starts(), ["first-key-11111", "second-key-22222"]);
  assert.doesNotMatch(records(), /first-key-11111|second-key-22222/);
});
