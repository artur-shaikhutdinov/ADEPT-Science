// @story US-100
// An agent keeps its chat (#206): a window that is loaded again gets the session that still runs, and after a restart of the
// host the agent goes on with its conversation if it can. Neither gives a session more rights or skips an approval.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { PermissionMode, SessionRecord } from "../packages/contracts/src/index.ts";
import type { StartSessionInput } from "../packages/harness/src/index.ts";
import { ACP, agentProject, CODEX, failsWith } from "./agent-fixture.ts";

type TestContext = Parameters<typeof agentProject>[0];
const CHAT = { threadId: "chat" };

function setup(t: TestContext) {
  const agents = agentProject(t);
  agents.policy.maxPermissionCeiling = "auto";
  const open = () => {
    const opened = agents.open();
    const { manager } = opened;
    const say = async (sessionId: string, prompt: string, more = {}) => {
      const turn = await manager.sendTurn({ sessionId, prompt, ...CHAT, ...more, awaitCompletion: true });
      return "text" in turn ? turn.text : undefined;
    };
    /** A session of the chat whose agent has got something to remember. */
    const told = async (input: Partial<StartSessionInput> = {}, tag = "blue") => {
      const session = await opened.start({ ...CHAT, ...input });
      assert.equal(await say(session.sessionId, `[MEM_SET:${tag}]`), "OK");
      return session;
    };
    return { ...opened, say, told };
  };
  return { ...agents, open };
}

test("a chat gets the session that still runs, for the same agent, model and mode only", async t => {
  const { manager, project, start, say, told } = setup(t).open();
  const first = await told({ model: "m1" });
  assert.equal(first.origin, "new");
  const again = await start({ ...CHAT, model: " m1 ", ownerClientId: "window" });
  assert.deepEqual([again.sessionId, again.origin, again.seq], [first.sessionId, "live", first.seq]);
  assert.deepEqual({ ...again, origin: "new" }, first);
  assert.equal(await say(again.sessionId, "[MEM_GET]"), "blue");
  assert.equal(manager.releaseLease(first.sessionId, "window").released, true, "the new client has it, too");
  assert.equal(project.events.filter(e => e.type === "SessionStarted").length, 1);

  const others: Partial<StartSessionInput>[] = [
    { threadId: "another chat" },
    { model: "m2" },
    { model: null },
    { permissionMode: "auto-edit" },
    { profileId: CODEX },
    { threadId: undefined },
    { sessionId: "own" },
    { cwd: project.root },
    { parentSessionId: first.sessionId },
  ];
  for (const other of others) {
    const session = await start({ ...CHAT, model: "m1", ...other });
    assert.notEqual(session.sessionId, first.sessionId, JSON.stringify(other));
    assert.equal(session.origin, "new", JSON.stringify(other));
  }
});

test("a chat never gets a child, a blind reviewer or a session in another folder", async t => {
  const { base, open } = setup(t);
  const { manager, start, say } = open();
  const parent = await start();
  const child = await start({ ...CHAT, parentSessionId: parent.sessionId });
  const elsewhere = await start({ ...CHAT, cwd: base });
  const reviewer = await start({ ...CHAT, isBlindReview: true });
  // Anybody who knows its ID can send it a message.
  for (const { sessionId } of [child, elsewhere, reviewer]) await say(sessionId, "[MEM_SET:red]");
  assert.equal(manager.listSessions().find(s => s.sessionId === reviewer.sessionId)?.threadId, undefined);
  const own = await start(CHAT);
  assert.ok(![child, elsewhere, reviewer].some(({ sessionId }) => sessionId === own.sessionId));
  assert.equal(own.origin, "new");
});

test("two windows that start the session of a chat at the same time get one", async t => {
  const { project, start, say } = setup(t).open();
  const [a, b] = await Promise.all([start(CHAT), start(CHAT)]);
  assert.equal(a.sessionId, b.sessionId);
  // The agent has heard nothing yet, so no window may take it for one that knows the chat.
  assert.deepEqual([a.origin, b.origin], ["new", "new"]);
  assert.equal(project.sessions.size, 1);
  await say(a.sessionId, "Derive");
  assert.equal((await start(CHAT)).origin, "live");
});

for (const profileId of [ACP, CODEX]) {
  test(`${profileId}: after a restart the agent goes on with its conversation, also after another one`, async t => {
    const { open, close } = setup(t);
    const first = await open().told({ profileId });
    for (let restart = 0; restart < 2; restart++) {
      await close();
      const { project, start, say, manager } = open();
      const next = await start({ ...CHAT, profileId });
      assert.notEqual(next.sessionId, first.sessionId, "a session of its own in the journal");
      assert.equal(next.origin, "resumed");
      const event = project.events.find(e => e.type === "SessionStarted" && e.data.sessionId === next.sessionId);
      assert.equal(typeof event?.data.resumedSessionId, "string");
      assert.equal(await say(next.sessionId, "[MEM_GET]"), "blue", "without the repeated answers");
      assert.ok(manager.listSessions().every(s => s.threadId === "chat" && !("agentSessionId" in s)));
    }
  });
}

const UNABLE: [what: string, argument: string | null, forget: boolean][] = [
  ["does not say that it can", "--no-load", false],
  ["ends when it tries", "--broken-load", false],
  ["has forgotten the conversation", null, true],
];
for (const [what, argument, forget] of UNABLE) {
  test(`after a restart an agent that ${what} starts anew, and the answer says so`, async t => {
    const { open, close, profiles } = setup(t);
    const first = open();
    // Only `[MEM_SET:…]` makes the mock agent keep its conversation.
    if (forget) await first.say((await first.start(CHAT)).sessionId, "Derive");
    else await first.told();
    await close();
    if (argument) profiles[0].arguments = [...profiles[0].arguments, argument];
    const { start, say, manager } = open();
    const next = await start(CHAT);
    assert.equal(next.origin, "new");
    assert.equal(await say(next.sessionId, "[MEM_GET]"), "NONE");
    const wire = JSON.stringify(manager.readWire(next.sessionId));
    assert.equal(wire.includes("session/load"), argument !== "--no-load");
  });
}

test("a lowered session is not resumed with its first mode, and not above the ceiling", async t => {
  const { open, close, policy } = setup(t);
  const first = open();
  await first.told({ permissionMode: "auto" });
  first.manager.onPolicyCeilingChanged("supervised");
  // The ceiling is up again, but the session stays lowered.
  assert.equal((await first.start({ ...CHAT, permissionMode: "auto" })).origin, "new");
  const lowered = await first.start({ ...CHAT, permissionMode: "supervised" });
  assert.deepEqual([lowered.origin, lowered.permissionMode], ["live", "supervised"]);
  await close();

  const { start } = open();
  const modes: [PermissionMode, string][] = [
    ["auto", "new"],
    ["supervised", "resumed"],
  ];
  for (const [permissionMode, origin] of modes) {
    const next = await start({ ...CHAT, permissionMode });
    assert.deepEqual([next.origin, next.permissionMode], [origin, permissionMode]);
  }
  policy.maxPermissionCeiling = "supervised";
  await assert.rejects(start({ ...CHAT, permissionMode: "auto" }), failsWith("SANDBOX_DENIED"));
});

test("a running session is not given out if its agent may not be started now", async t => {
  const { open, policy, profiles } = setup(t);
  const { start, told } = open();
  const { sessionId } = await told();
  policy.profileModelDefaults = { [ACP]: { defaultModel: null, enabled: false } };
  await assert.rejects(start(CHAT), failsWith("HARNESS_UNAVAILABLE"));
  policy.profileModelDefaults = {};
  // A key that nobody has approved.
  const refs = profiles[0].envRefs;
  profiles[0].envRefs = ["PATH"];
  await assert.rejects(start(CHAT), failsWith("APPROVAL_REQUIRED"));
  profiles[0].envRefs = refs;
  assert.equal((await start(CHAT)).sessionId, sessionId);
});

test("an agent that has ended is started again and goes on", async t => {
  const { manager, start, told, say } = setup(t).open();
  const { sessionId } = await told();
  await manager.closeSession(sessionId);
  const next = await start(CHAT);
  assert.deepEqual([next.sessionId === sessionId, next.origin], [false, "resumed"]);
  assert.equal(await say(next.sessionId, "[MEM_GET]"), "blue");
});

test("a journal without chats and one with a strange agent session are read, and start anew", async t => {
  const { open } = setup(t);
  const { project, start } = open();
  const session = (sessionId: string, data = {}) =>
    project.commit({
      requestId: `start/${sessionId}`,
      type: "SessionStarted",
      data: { sessionId, profileId: ACP, permissionMode: "supervised", effectiveTransport: "acp", ...data },
    });
  const turn = (sessionId: string, data = {}) =>
    project.commit({
      requestId: `turn/${sessionId}`,
      type: "TurnStarted",
      data: { sessionId, turnId: `turn-${sessionId}`, promptDigest: project.put(Buffer.from("x")), ...data },
    });
  const recorded = (sessionId: string): Partial<SessionRecord> => project.sessions.get(sessionId)!;
  session("older");
  turn("older");
  assert.ok(!("threadId" in recorded("older")) && !("agentSessionId" in recorded("older")));
  session("strange");
  turn("strange", { ...CHAT, agentSessionId: "../../other" });
  assert.deepEqual([recorded("strange").threadId, recorded("strange").agentSessionId], ["chat", undefined]);
  assert.equal((await start(CHAT)).origin, "new");
});
