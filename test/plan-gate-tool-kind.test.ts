// The Plan Gate lets a request pass only if its kind is read, search or think and nothing in its title speaks against it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultHostConfig,
  type ClientApprovalDecision,
  type HarnessProfile,
  type PermissionMode,
} from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT, MOCK_CODEX_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import {
  BUILTIN_HARNESS_PROFILES,
  HarnessManager,
  type ProfileStore,
  type SendTurnInput,
} from "../packages/harness/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { seedTurn } from "./rpc-fixture.ts";

/** A folder that is removed at the end, after `close`: Windows keeps the files of an open project. */
function tempDir(t: { after: (fn: () => unknown) => void }, close: () => unknown = () => {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-tool-kind-"));
  t.after(async () => {
    await close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  return dir;
}

/** A manager with the mock agents. The Plan Gate is on, if not said otherwise, and sessions may have the mode "full". */
function setup(t: { after: (fn: () => unknown) => void }, requirePlanGateForMutating = true) {
  const policy = { ...defaultHostConfig(), maxPermissionCeiling: "full" as const, requirePlanGateForMutating };
  const base = tempDir(t, async () => {
    await manager.closeAll();
    project.close();
  });
  const codex = BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!;
  const own = { executable: process.execPath, envRefs: [] };
  const profiles: HarnessProfile[] = [
    { ...codex, ...own, id: "acp:mock", transport: "acp", arguments: [MOCK_ACP_SCRIPT] },
    { ...codex, ...own, arguments: [MOCK_CODEX_SCRIPT] },
  ];
  const store = { get: (id: string) => profiles.find(p => p.id === id), list: () => profiles };
  const project = new Project(path.join(base, "proj"));
  const manager = new HarnessManager(
    project,
    store as unknown as ProfileStore,
    { homeDir: base },
    { getPolicy: () => policy },
  );
  const session = async (permissionMode: PermissionMode, profileId = "acp:mock") =>
    (await manager.startSession({ profileId, permissionMode, allowUnverifiedAuth: true })).sessionId;
  /**
   * The approval that a turn asks for, as it is before `answer`, which it gets if the host did not decide it. `meanwhile`
   * runs while the request waits. `told` is what the agent says about the answer that it got.
   */
  const ask = async (
    sessionId: string,
    request: string,
    answer: ClientApprovalDecision = "deny",
    plan: Partial<SendTurnInput> = {},
    meanwhile = () => {},
  ) => {
    const asked = new Promise<string>(resolve => {
      const off = manager.onEvent(ev => {
        if (ev.type !== "approval.requested") return;
        off();
        // The host decides right after this event, if it does.
        setImmediate(resolve, ev.approvalId);
      });
    });
    const turn = manager.sendTurn({ sessionId, prompt: `[APPROVAL]${request}`, awaitCompletion: true, ...plan });
    const approvalId = await asked;
    const approval = manager.listApprovals().find(a => a.approvalId === approvalId)!;
    const inbox = project.pendingInboxItems().find(i => i.targetObjectId === approvalId);
    if (!approval.decision) {
      meanwhile();
      manager.decideApproval({ approvalId, decision: answer });
    }
    const { text: told, outcome, error } = (await turn) as { text: string; outcome: string; error?: string };
    return { ...approval, gated: !approval.decision, inbox, told, outcome, error };
  };
  /** Runs a turn that proposes a plan for this request, and gives the input of the turn that may carry it out. */
  const plan = async (sessionId: string, request: string, taskId: string) => {
    const scope = { taskId, mutating: true };
    await manager.sendTurn({ sessionId, prompt: `[APPROVAL]${request}`, awaitCompletion: true, ...scope });
    const { planId } = manager.listPlans().find(p => p.taskId === taskId)!;
    return { ...scope, approvedPlanId: planId };
  };
  return { manager, project, policy, session, ask, plan };
}

const command = (title: string, kind: string) => `[KIND=${kind}][TITLE]${title}`;

for (const mode of ["full", "supervised"] as const) {
  test(`Plan Gate: a command is not allowed without the user in ${mode} mode, whatever its title`, async t => {
    const { session, ask } = setup(t);
    const id = await session(mode);
    // From here on the user has allowed everything for the session.
    if (mode === "supervised") await ask(id, command("Look at the readings", "read"), "allow-session");
    // The check of the name finds nothing in these titles.
    for (const title of ["python fit.py --sensor S2", "make clean", "npm test"]) {
      const { decision, reason, summary, toolKind, inbox } = await ask(id, command(title, "execute"));
      assert.deepEqual(
        [decision, reason, summary, toolKind],
        [undefined, undefined, `[Plan Gate] ${title}`, "execute"],
      );
      assert.equal(inbox?.payload.toolKind, "execute");
    }
  });
}

type KindRow = [title: string, kind: string, gated: boolean, shown: string | undefined];

test("Plan Gate: only reading, searching and thinking pass, and only with a harmless title", async t => {
  const { session, ask } = setup(t);
  const id = await session("full");
  const rows: KindRow[] = [
    ["the readings", "edit", true, "edit"],
    ["the readings", "delete", true, "delete"],
    ["the readings", "move", true, "move"],
    ["the readings", "read", false, "read"],
    ["the readings", "search", false, "search"],
    ["the readings", "think", false, "think"],
    // Neither is known to change nothing: a download can write a file, and a mode can free the agent.
    ["the readings", "fetch", true, "fetch"],
    ["the readings", "switch_mode", true, "switch_mode"],
    // An agent cannot free a request with a harmless kind.
    ["rm -rf results", "read", true, "read"],
    ["Write a file", "other", true, "other"],
    ["Run the search", "think", true, "think"],
    // Without a kind of the protocol nobody knows what the tool does, however harmless its title is.
    ["make clean", "other", true, "other"],
    ["the readings", "other", true, "other"],
    ["make clean", "", true, undefined],
    ["the readings", "", true, undefined],
    ["the readings", "READ", true, undefined],
    ["the readings", "constructor", true, undefined],
    ["Write a file", "", true, undefined],
  ];
  for (const [title, kind, gated, shown] of rows) {
    const asked = await ask(id, command(title, kind));
    assert.deepEqual([title, kind, asked.gated, asked.toolKind], [title, kind, gated, shown]);
    assert.equal("toolKind" in asked, shown !== undefined);
    assert.equal(asked.summary, gated ? `[Plan Gate] ${title}` : title);
  }
});

test("Plan Gate: a request without a title is judged, and shown, by the title of its tool call", async t => {
  const { session, ask } = setup(t);
  const id = await session("full");
  const rows: Array<[request: string, toolName: string, summary: string, gated: boolean]> = [
    ["[KIND=read][ANNOUNCED=rm -rf results]", "rm -rf results", "[Plan Gate] rm -rf results", true],
    ["[KIND=read][ANNOUNCED=the readings]", "the readings", "the readings", false],
    ["[KIND=other][ANNOUNCED=the readings]", "the readings", "[Plan Gate] the readings", true],
    // The title of the turn before is forgotten, although the tool call has the same ID.
    [command("", "read"), "read", "Agent requested tool permission", false],
  ];
  for (const [request, toolName, summary, gated] of rows) {
    const asked = await ask(id, request);
    assert.deepEqual([asked.toolName, asked.summary, asked.gated], [toolName, summary, gated]);
  }
});

/** Requests that the gate holds, each for a reason of its own: the kind, no kind, "other". */
const HELD = [command("make clean", "execute"), command("make clean", ""), command("make clean", "other")];

test("Plan Gate: a request of an unknown kind waits for the user after Allow for the session, too", async t => {
  const { session, ask } = setup(t);
  const id = await session("supervised");
  await ask(id, command("Look at the readings", "read"), "allow-session");
  assert.equal((await ask(id, command("Look at the readings", "read"))).reason, "Session-wide approval active");
  for (const request of HELD) assert.equal((await ask(id, request)).gated, true, request);
});

test("Plan Gate: switched off, it holds nothing", async t => {
  const { session, ask } = setup(t, false);
  const acp = await session("full");
  const codex = await session("full", "codex");
  const requests = [...HELD.map(request => [acp, request] as const), [codex, "[PERMISSIONS]"] as const];
  for (const [id, request] of requests) {
    const { reason, summary } = await ask(id, request);
    assert.deepEqual([request, reason, summary.includes("[Plan Gate]")], [request, "Session mode is full", false]);
  }
});

test("Plan Gate: in a turn with an approved plan it holds nothing", async t => {
  const { manager, session, ask, plan } = setup(t);
  const sessionId = await session("full");
  for (const [i, request] of HELD.entries()) {
    const approved = await plan(sessionId, request, `task-${i}`);
    manager.approvePlan(approved.approvedPlanId);
    const { reason, summary } = await ask(sessionId, request, "deny", approved);
    assert.deepEqual([request, reason, summary.includes("[Plan Gate]")], [request, "Session mode is full", false]);
    // The plan was for that turn only.
    assert.equal((await ask(sessionId, request)).gated, true, request);
  }
});

test("Plan Gate: a file change, a command and a wish for more permissions of Codex are held", async t => {
  const { session, ask } = setup(t);
  const id = await session("full", "codex");
  for (const [request, toolName, kind] of [
    ["[FILE]", "fileChange", "edit"],
    ["", "commandExecution", "execute"],
    // The method says nothing about what the agent will do with them.
    ["[PERMISSIONS]", "permissions", undefined],
  ]) {
    const asked = await ask(id, request!);
    assert.deepEqual([asked.toolName, asked.toolKind, asked.gated], [toolName, kind, true]);
  }
});

const LOOK = command("the readings", "read");
const MAKE = command("make clean", "execute");

test("Plan Gate: without an approved plan the agent gets a one-time permission, and the journal keeps the decision", async t => {
  const { manager, project, policy, session, ask } = setup(t);
  const rows = [
    // [profile, a request that the gate holds, one-time, lasting]
    ["acp:mock", MAKE, "APPROVED:allow_once", "APPROVED:allow_always"],
    ["codex", "", "APPROVED:accept", "APPROVED:acceptForSession"],
  ] as const;
  for (const [profileId, held, once, lasting] of rows) {
    policy.requirePlanGateForMutating = true;
    const id = await session("supervised", profileId);
    for (const decision of ["allow-once", "allow-session"] as const) {
      const asked = await ask(id, held, decision);
      assert.deepEqual([asked.gated, asked.told, asked.outcome], [true, once, "completed"], decision);
      assert.equal(project.approvals.get(asked.approvalId)?.decision, decision);
    }
    assert.equal((await ask(id, held, "deny")).told, "DENIED_BY_CLIENT");
    // The host answers for the user now, except where the gate holds the request.
    if (profileId === "acp:mock") {
      const read = await ask(id, LOOK);
      assert.deepEqual([read.reason, read.told], ["Session-wide approval active", once]);
      const full = await ask(await session("full", profileId), LOOK);
      assert.deepEqual([full.reason, full.told], ["Session mode is full", once]);
    }
    // The answer that the agent really got is in the wire log.
    const wire = fs.readFileSync(path.join(project.dir, "streams", "harness", `${id}.ndjson`), "utf8");
    const answers = [...wire.matchAll(/"(?:optionId|decision)":"(\w+)"\}/g)].map(m => `APPROVED:${m[1]}`);
    assert.deepEqual(new Set(answers), new Set(profileId === "codex" ? [once, "APPROVED:decline"] : [once]));
    policy.requirePlanGateForMutating = false;
    assert.equal((await ask(id, held)).told, lasting);
    const fresh = await session("supervised", profileId);
    assert.equal((await ask(fresh, held, "allow-once")).told, once);
    assert.equal((await ask(fresh, held, "allow-session")).told, lasting);
  }
  assert.equal(manager.listApprovals().filter(a => !a.decision).length, 0);
});

test("Plan Gate: a request that it lets pass gets a one-time permission, too, when the user allows the session", async t => {
  const { session, ask } = setup(t);
  const asked = await ask(await session("supervised"), LOOK, "allow-session");
  assert.deepEqual([asked.summary, asked.told], ["the readings", "APPROVED:allow_once"]);
});

test("Plan Gate: switched on or off while a request waits, it leaves the agent a one-time permission", async t => {
  const { policy, session, ask } = setup(t, false);
  const flip = () => void (policy.requirePlanGateForMutating = !policy.requirePlanGateForMutating);
  for (const before of [false, true]) {
    policy.requirePlanGateForMutating = before;
    const { told } = await ask(await session("supervised"), MAKE, "allow-session", {}, flip);
    assert.equal(told, "APPROVED:allow_once", `on at first: ${before}`);
  }
});

test("Plan Gate: only a plan that is approved for the turn, and still is, allows a lasting permission", async t => {
  const { manager, session, ask, plan } = setup(t);
  const id = await session("supervised");
  const during = await plan(id, MAKE, "during");
  // Approved while the request of another turn waits: that turn has no plan.
  const early = await ask(id, MAKE, "allow-session", {}, () => {
    assert.throws(() => manager.approvePlan(during.approvedPlanId), /idle/);
  });
  assert.equal(early.told, "APPROVED:allow_once");
  for (const [taskId, meanwhile, told] of [
    ["kept", () => {}, "APPROVED:allow_always"],
    ["rejected", (planId: string) => manager.rejectPlan(planId), "APPROVED:allow_once"],
    ["revised", (planId: string) => manager.revisePlan(planId, [{ description: "Look" }]), "APPROVED:allow_once"],
  ] as const) {
    const fresh = await session("supervised");
    const approved = await plan(fresh, MAKE, taskId);
    manager.approvePlan(approved.approvedPlanId);
    const asked = await ask(fresh, MAKE, "allow-session", approved, () => meanwhile(approved.approvedPlanId));
    assert.deepEqual([taskId, asked.summary.includes("[Plan Gate]"), asked.told], [taskId, false, told]);
  }
});

test("Plan Gate: an agent that offers no one-time permission is refused, and the turn says why", async t => {
  const { project, session, ask } = setup(t);
  const id = await session("supervised");
  for (const decision of ["allow-once", "allow-session"] as const) {
    const asked = await ask(id, `[NO_ONCE]${MAKE}`, decision);
    assert.deepEqual([asked.told, asked.outcome], ["DENIED_BY_CLIENT", "failed"]);
    assert.match(asked.error!, /offers no one-time permission/);
    assert.equal(project.approvals.get(asked.approvalId)?.decision, decision);
  }
  assert.equal((await ask(id, `[NO_ONCE]${MAKE}`, "deny")).outcome, "completed");
});

test("a journal keeps the kind of a tool, and one without it is read as before", t => {
  const root = tempDir(t);
  let project = new Project(root);
  seedTurn(project);
  const base = { sessionId: "s1", turnId: "t1", toolName: "make clean", summary: "make clean" };
  const kinds: Record<string, unknown> = { none: undefined, known: "execute", unknown: "launch", odd: ["edit"] };
  for (const [approvalId, toolKind] of Object.entries(kinds)) {
    project.commit({
      requestId: `approval/${approvalId}/request`,
      type: "ApprovalRequested",
      data: { ...base, approvalId, permissionMode: "supervised", ...(toolKind ? { toolKind } : {}) },
    });
  }
  for (const when of ["written", "opened again"]) {
    const shown = [...project.approvals.values()].map(({ requestedAt: _at, ...a }) => a);
    const expected = { ...base, permissionMode: "supervised" };
    assert.deepEqual(
      shown,
      [
        { approvalId: "none", ...expected },
        { approvalId: "known", ...expected, toolKind: "execute" },
        { approvalId: "unknown", ...expected },
        { approvalId: "odd", ...expected },
      ],
      when,
    );
    project.close();
    if (when === "written") project = new Project(root);
  }
});
