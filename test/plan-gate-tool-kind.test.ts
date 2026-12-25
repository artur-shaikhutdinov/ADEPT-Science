// The Plan Gate lets a request pass only if its kind is read, search or think and nothing in its title speaks against it.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultHostConfig, type HarnessProfile, type PermissionMode } from "../packages/contracts/src/index.ts";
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
    { getPolicy: () => ({ ...defaultHostConfig(), maxPermissionCeiling: "full", requirePlanGateForMutating }) },
  );
  const session = async (permissionMode: PermissionMode, profileId = "acp:mock") =>
    (await manager.startSession({ profileId, permissionMode, allowUnverifiedAuth: true })).sessionId;
  /** The approval that a turn asks for, as it is before `answer`, which it gets if the host did not decide it. */
  const ask = async (
    sessionId: string,
    request: string,
    answer: "allow-session" | "deny" = "deny",
    plan: Partial<SendTurnInput> = {},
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
    if (!approval.decision) manager.decideApproval({ approvalId, decision: answer });
    await turn;
    return { ...approval, gated: !approval.decision, inbox };
  };
  return { manager, session, ask };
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
  const { manager, session, ask } = setup(t);
  const sessionId = await session("full");
  for (const [i, request] of HELD.entries()) {
    const scope = { taskId: `task-${i}`, mutating: true };
    await manager.sendTurn({ sessionId, prompt: `[APPROVAL]${request}`, awaitCompletion: true, ...scope });
    const { planId } = manager.listPlans().find(p => p.taskId === scope.taskId)!;
    manager.approvePlan(planId);
    const { reason, summary } = await ask(sessionId, request, "deny", { ...scope, approvedPlanId: planId });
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
