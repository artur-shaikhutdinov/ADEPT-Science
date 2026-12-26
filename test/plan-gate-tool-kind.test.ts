// @story US-011, US-120
// The Plan Gate lets a request pass only if its kind is read, search or think and nothing in its title speaks against it.
// An agent gets one-time permissions only: what the user allows for the session is known to the host alone.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  defaultHostConfig,
  type ClientApprovalDecision,
  type HarnessProfile,
  type HostConfig,
  type PermissionMode,
} from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT, MOCK_CODEX_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import {
  BUILTIN_HARNESS_PROFILES,
  HarnessManager,
  type ProfileStore,
  type SendTurnInput,
} from "../packages/harness/src/index.ts";
import { readPermissionProfile } from "../packages/harness/src/transports/codex-permissions.ts";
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
  const policy: HostConfig = { ...defaultHostConfig(), maxPermissionCeiling: "full", requirePlanGateForMutating };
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

test("an agent gets one-time permissions only, whatever the user or the host decides, and the journal keeps the decision", async t => {
  const { project, policy, session, ask } = setup(t);
  for (const [profileId, held, once] of [
    ["acp:mock", MAKE, "allow_once"],
    ["codex", "", "accept"],
  ] as const) {
    for (const gate of [true, false]) {
      policy.requirePlanGateForMutating = gate;
      const id = await session("supervised", profileId);
      for (const [decision, told] of [
        ["deny", "DENIED_BY_CLIENT"],
        ["allow-once", `APPROVED:${once}`],
        ["allow-session", `APPROVED:${once}`],
      ] as const) {
        const asked = await ask(id, held, decision);
        assert.deepEqual([asked.gated, asked.told, asked.outcome], [true, told, "completed"], `${gate} ${decision}`);
        assert.equal(project.approvals.get(asked.approvalId)?.decision, decision);
      }
      // From here on the host answers for the user, except where the gate holds the request.
      const later = await ask(id, held);
      const reason = gate ? undefined : "Session-wide approval active";
      assert.deepEqual([later.gated, later.reason], [gate, reason]);
      if (!gate) assert.deepEqual([later.decision, later.told], ["allow-session", `APPROVED:${once}`]);
      const full = await ask(await session("full", profileId), profileId === "codex" ? held : LOOK);
      if (!gate || profileId !== "codex") {
        assert.deepEqual([full.reason, full.told], ["Session mode is full", `APPROVED:${once}`]);
      }
      // The answer that the agent really got is in the wire log.
      const wire = fs.readFileSync(path.join(project.dir, "streams", "harness", `${id}.ndjson`), "utf8");
      const answers = [...wire.matchAll(/"(?:optionId|decision)":"(\w+)"\}/g)].map(m => m[1]);
      assert.deepEqual(new Set(answers), new Set(profileId === "codex" ? [once, "decline"] : [once]));
    }
  }
});

test("Allow for the session ends where the Plan Gate begins: after the turn of an approved plan, and when it is switched on", async t => {
  const { manager, policy, session, ask, plan } = setup(t);
  const planned = await session("supervised");
  const approved = await plan(planned, MAKE, "task");
  manager.approvePlan(approved.approvedPlanId);
  const during = await ask(planned, MAKE, "allow-session", approved);
  assert.deepEqual([during.summary.includes("[Plan Gate]"), during.told], [false, "APPROVED:allow_once"]);
  assert.equal((await ask(planned, MAKE)).gated, true);

  policy.requirePlanGateForMutating = false;
  const free = await session("supervised");
  await ask(free, MAKE, "allow-session");
  assert.equal((await ask(free, MAKE)).gated, false);
  policy.requirePlanGateForMutating = true;
  assert.equal((await ask(free, MAKE)).gated, true);
});

test("the journal says when the Plan Gate narrows Allow for the session, as it is when the user decides", async t => {
  const { manager, project, policy, session, ask, plan } = setup(t);
  const switchGate = (on: boolean) => () => void (policy.requirePlanGateForMutating = on);
  const narrowed: Array<string | undefined> = [];
  const decide = async (gate: boolean, narrowedBy: "plan-gate" | undefined, ...args: Parameters<typeof ask>) => {
    switchGate(gate)();
    const { approvalId } = await ask(...args);
    assert.equal(project.approvals.get(approvalId)!.narrowedBy, narrowedBy, `${narrowed.length}`);
    narrowed.push(narrowedBy);
  };
  const codex = await session("supervised", "codex");
  for (const request of ["", "[FILE]", "[PERMISSIONS]"]) {
    await decide(true, "plan-gate", codex, request, "allow-session");
  }
  const acp = await session("supervised");
  await decide(true, "plan-gate", acp, MAKE, "allow-session");
  // Once and never mean what they say.
  for (const decision of ["allow-once", "deny"] as const) await decide(true, undefined, codex, "", decision);
  // The gate does not hold this one.
  await decide(true, undefined, await session("supervised"), LOOK, "allow-session");
  // Without the gate the host answers from now on, and says nothing about the gate.
  await decide(false, undefined, codex, "", "deny");
  await decide(false, undefined, await session("supervised", "codex"), "", "allow-session");
  // Switched while the request waits.
  const later = await session("supervised", "codex");
  await decide(true, undefined, later, "", "allow-session", {}, switchGate(false));
  await decide(false, "plan-gate", await session("supervised", "codex"), "", "allow-session", {}, switchGate(true));
  switchGate(true)();
  const planned = await session("supervised");
  const approved = await plan(planned, MAKE, "task");
  manager.approvePlan(approved.approvedPlanId);
  await decide(true, undefined, planned, MAKE, "allow-session", approved);
  const root = project.root;
  await manager.closeAll();
  project.close();
  const again = new Project(root);
  const read = [...again.approvals.values()].map(a => a.narrowedBy);
  again.close();
  assert.deepEqual(read, narrowed);
});

test("the journal says which answers the host gave by itself, and why", async t => {
  const { manager, project, session, ask } = setup(t, false);
  const supervised = await session("supervised", "codex");
  const full = await session("full", "codex");
  const asked = [
    await ask(supervised, "", "allow-session"),
    await ask(supervised, ""),
    await ask(supervised, "[PERMISSIONS]", "allow-session"),
    await ask(supervised, "[PERMISSIONS]"),
    await ask(full, ""),
    await ask(full, "[PERMISSIONS]"),
  ];
  const answers = [undefined, "session", undefined, "session", "full", "full"];
  assert.deepEqual(
    asked.map(a => a.automatic),
    answers,
  );
  // A client can give any reason, also the one of the host, and it stays a decision of the user.
  const waiting = new Promise<string>(resolve => {
    manager.onEvent(ev => ev.type === "approval.requested" && setImmediate(resolve, ev.approvalId));
  });
  const turn = manager.sendTurn({
    sessionId: await session("supervised", "codex"),
    prompt: "[APPROVAL]",
    awaitCompletion: true,
  });
  const given = { decision: "allow-session", reason: "Session-wide approval active", automatic: "session" } as const;
  manager.decideApproval({ approvalId: await waiting, ...given });
  await turn;
  const root = project.root;
  project.close();
  const again = new Project(root);
  const read = [...again.approvals.values()].map(a => [a.decision, a.automatic]);
  again.close();
  assert.deepEqual(
    read,
    [...answers, undefined].map(automatic => ["allow-session", automatic]),
  );
});

test("Allow for the session ends when the ceiling is lowered, for commands and for permissions", async t => {
  const { manager, policy, session, ask } = setup(t, false);
  for (const mode of ["auto-edit", "supervised"] as const) {
    policy.maxPermissionCeiling = "full";
    const id = await session(mode, "codex");
    for (const request of ["", "[PERMISSIONS]"]) {
      await ask(id, request, "allow-session");
      assert.equal((await ask(id, request)).gated, false, `${mode} ${request}`);
    }
    policy.maxPermissionCeiling = "supervised";
    manager.onPolicyCeilingChanged("supervised");
    for (const request of ["", "[PERMISSIONS]"]) {
      assert.equal((await ask(id, request)).gated, true, `${mode} ${request}`);
    }
  }
});

test("an agent that offers no one-time permission is refused, and the turn says why", async t => {
  const { project, policy, session, ask } = setup(t);
  for (const gate of [true, false]) {
    policy.requirePlanGateForMutating = gate;
    const id = await session("supervised");
    assert.equal((await ask(id, `[NO_ONCE]${MAKE}`, "deny")).outcome, "completed");
    for (const decision of ["allow-once", "allow-session"] as const) {
      const asked = await ask(id, `[NO_ONCE]${MAKE}`, decision);
      assert.deepEqual([asked.gated, asked.told, asked.outcome], [true, "DENIED_BY_CLIENT", "failed"]);
      assert.match(asked.error!, /offers no one-time permission/);
      assert.equal(project.approvals.get(asked.approvalId)?.decision, decision);
    }
    if (gate) continue;
    // The host answers now, and the agent still offers nothing that it could take.
    const later = await ask(id, `[NO_ONCE]${MAKE}`);
    assert.deepEqual([later.gated, later.told, later.outcome], [false, "DENIED_BY_CLIENT", "failed"]);
  }
});

test("Codex: the permissions that it asks for are shown, and granted as they are for one turn", async t => {
  const { manager, project, policy, session, ask } = setup(t);
  const shown = [{ access: "write", path: "/data/readings" }];
  const events: unknown[] = [];
  manager.onEvent(ev => {
    if (ev.type === "approval.requested") events.push(ev.permissions);
  });
  for (const [gate, decision, told] of [
    [true, "allow-once", "APPROVED:turn"],
    [true, "allow-session", "APPROVED:turn"],
    [true, "deny", "DENIED_BY_CLIENT"],
    [false, "allow-once", "APPROVED:turn"],
    [false, "allow-session", "APPROVED:turn"],
    [false, "deny", "DENIED_BY_CLIENT"],
  ] as const) {
    policy.requirePlanGateForMutating = gate;
    const asked = await ask(await session("supervised", "codex"), "[PERMISSIONS]", decision);
    assert.deepEqual([gate, decision, asked.told, asked.outcome], [gate, decision, told, "completed"]);
    assert.deepEqual([asked.permissions, asked.inbox?.payload.permissions, events.pop()], [shown, shown, shown]);
    assert.equal(asked.summary, `${gate ? "[Plan Gate] " : ""}Look at the shared readings`);
    assert.equal(project.approvals.get(asked.approvalId)?.decision, decision);
  }
  const full = await ask(await session("full", "codex"), "[PERMISSIONS]");
  assert.deepEqual([full.reason, full.told], ["Session mode is full", "APPROVED:turn"]);
  assert.equal("permissions" in (await ask(await session("supervised", "codex"), "")), false);
});

/** What a request for permissions asks for, as the mock Codex takes it. */
const wish = (read: string[], write: string[] = [], network = false) =>
  `[PERMISSIONS]${JSON.stringify({
    network: network ? { enabled: true } : null,
    fileSystem: read.length || write.length ? { read, write } : null,
  })}`;

test("Codex: the host remembers the permissions that are allowed for the session, and answers for these only", async t => {
  const { session, ask } = setup(t, false);
  const id = await session("supervised", "codex");
  // To allow a command for the session says nothing about permissions.
  assert.equal((await ask(id, "", "allow-session")).gated, true);
  const rows: Array<[request: string, decision: ClientApprovalDecision | null]> = [
    // Allowed once, or refused: not remembered.
    [wish([], ["/data/a"]), "allow-once"],
    [wish([], ["/data/a"]), "deny"],
    [wish([], ["/data/a"]), "allow-session"],
    [wish([], ["/data/a"]), null],
    // The card calls writing "reading and writing".
    [wish(["/data/a"]), null],
    [wish(["/data/a"], ["/data/a"]), null],
    // Only the same text is the same path.
    [wish(["/data"]), "deny"],
    [wish(["/data/a/b"]), "deny"],
    [wish(["/data/a/"]), "deny"],
    [wish(["/data/A"]), "deny"],
    [wish(["/data/a/../a"]), "deny"],
    [wish([], [], true), "deny"],
    // One new permission is enough to ask.
    [wish(["/data/a", "/data/b"]), "allow-session"],
    [wish(["/data/a", "/data/b"]), null],
    // Reading is not writing.
    [wish([], ["/data/b"]), "deny"],
    [wish(["/data/b"], [], true), "allow-session"],
    // Allowed on several cards.
    [wish(["/data/b"], ["/data/a"], true), null],
    // A refusal is about that request.
    [wish(["/data"]), "deny"],
    [wish([], ["/data/a"]), null],
  ];
  for (const [i, [request, decision]] of rows.entries()) {
    const asked = await ask(id, request, decision ?? "deny");
    const row = `${i} ${request}`;
    assert.equal(asked.gated, decision !== null, row);
    assert.equal(asked.told, decision === "deny" ? "DENIED_BY_CLIENT" : "APPROVED:turn", row);
    if (!decision) {
      assert.deepEqual(
        [asked.decision, asked.reason],
        ["allow-session", "These permissions are allowed for the session"],
        row,
      );
    }
  }
  // It was for that session.
  assert.equal((await ask(await session("supervised", "codex"), wish([], ["/data/a"]))).gated, true);
});

test("Codex: the Plan Gate holds a request for permissions also after they were allowed for the session", async t => {
  const { policy, session, ask } = setup(t);
  const id = await session("supervised", "codex");
  for (const _ of [1, 2]) assert.equal((await ask(id, "[PERMISSIONS]", "allow-session")).gated, true);
  policy.requirePlanGateForMutating = false;
  assert.equal((await ask(id, "[PERMISSIONS]")).gated, false);
});

test("Codex: Allow for the session on a request for permissions allows nothing else", async t => {
  const { session, ask } = setup(t, false);
  const id = await session("supervised", "codex");
  assert.equal((await ask(id, "[PERMISSIONS]", "allow-session")).told, "APPROVED:turn");
  for (const [request, decision, gated] of [
    ["", "deny", true],
    ["[FILE]", "allow-session", true],
    ["[FILE]", "deny", false],
    // A file change does not say where it is made, so it allows no command, and a command no file change.
    ["", "allow-session", true],
    ["", "deny", false],
    ["[ENVIRONMENT=gpu-box]", "deny", true],
  ] as const) {
    assert.equal((await ask(id, request, decision)).gated, gated, `${request} ${decision}`);
  }
});

test("Codex: permissions that cannot be shown in full are refused without a question", async t => {
  const { manager, session } = setup(t);
  const id = await session("supervised", "codex");
  manager.onEvent(ev => {
    if (ev.type === "approval.requested") manager.decideApproval({ approvalId: ev.approvalId, decision: "allow-once" });
  });
  const profile = { network: null, fileSystem: null, processes: { spawn: true } };
  const prompt = `[APPROVAL][PERMISSIONS]${JSON.stringify(profile)}`;
  const turn = await manager.sendTurn({ sessionId: id, prompt, awaitCompletion: true });
  const { text, outcome, error } = turn as { text: string; outcome: string; error?: string };
  assert.deepEqual([text, outcome], ["DENIED_BY_CLIENT", "failed"]);
  assert.match(error!, /permissions that cannot be shown in full/);
  assert.deepEqual(manager.listApprovals(), []);
});

test("Codex: a request for permissions is read whole or not at all", () => {
  const file = (path: unknown, access: unknown, more = {}) => ({ path: { type: "path", path }, access, ...more });
  const files = (fileSystem: unknown) => ({ network: null, fileSystem });
  const good: Array<[raw: unknown, asked: unknown, grant: unknown]> = [
    [{ network: { enabled: true }, fileSystem: null }, [{ access: "network" }], { network: { enabled: true } }],
    [
      { network: { enabled: false }, fileSystem: { read: ["C:\\data", "C:\\data"], write: null } },
      [{ access: "read", path: "C:\\data" }],
      { fileSystem: { read: ["C:\\data", "C:\\data"], write: null } },
    ],
    // Codex may look at `entries` only, so both lists are shown.
    [
      files({ read: ["/a"], write: ["/b"], entries: [file("/b", "write"), file("/c\u202E", "read")] }),
      [
        { access: "read", path: "/a" },
        { access: "write", path: "/b" },
        { access: "read", path: "/c\u202E" },
      ],
      { fileSystem: { read: ["/a"], write: ["/b"], entries: [file("/b", "write"), file("/c\u202E", "read")] } },
    ],
  ];
  for (const [raw, asked, grant] of good) assert.deepEqual(readPermissionProfile(raw), { asked, grant });
  const bad = [
    undefined,
    null,
    "all",
    [],
    {},
    { network: null, fileSystem: null },
    { network: true },
    { network: { enabled: false } },
    { network: { enabled: "yes" } },
    { network: { enabled: true, hosts: ["example.org"] } },
    { network: { enabled: true }, other: {} },
    files([]),
    files({ read: "/a" }),
    files({ read: ["/a", 7] }),
    files({ read: ["/a", ""] }),
    // Nobody can see from which folder it counts.
    files({ write: ["data"] }),
    files({ write: ["~/data"] }),
    files({ read: ["/a"], globScanMaxDepth: 2 }),
    files({ read: ["/a"], entries: {} }),
    files({ read: ["/a"], entries: [null] }),
    files({ entries: [file("/a", "deny")] }),
    files({ entries: [file("/a", "read", { except: "/a/b" })] }),
    files({ entries: [{ path: { type: "glob_pattern", pattern: "/**" }, access: "read" }] }),
    files({ entries: [{ path: { type: "special", value: { kind: "root" } }, access: "write" }] }),
    files({ entries: [{ path: { type: "path", path: "/a", pattern: "/**" }, access: "read" }] }),
  ];
  for (const raw of bad) assert.equal(readPermissionProfile(raw), null, JSON.stringify(raw));
});

test("a journal keeps the permissions that were asked for, and leaves out a list that it cannot read", t => {
  const root = tempDir(t);
  let project = new Project(root);
  seedTurn(project);
  const good = [{ access: "network" }, { access: "read", path: "/a" }];
  const base = {
    sessionId: "s1",
    turnId: "t1",
    toolName: "permissions",
    summary: "Look",
    permissionMode: "supervised",
  };
  const lists = { good, none: undefined, empty: [], odd: [{ access: "read" }], text: "all" };
  for (const [approvalId, permissions] of Object.entries(lists)) {
    const data = { ...base, approvalId, ...(permissions ? { permissions } : {}) };
    project.commit({ requestId: `approval/${approvalId}/request`, type: "ApprovalRequested", data });
  }
  project.close();
  project = new Project(root);
  const read = [...project.approvals.values()].map(a => [a.approvalId, a.permissions]);
  project.close();
  assert.deepEqual(read, [["good", good], ...["none", "empty", "odd", "text"].map(id => [id, undefined])]);
});

test("a journal keeps the environment of a request, and one without it is read as before", t => {
  const root = tempDir(t);
  let project = new Project(root);
  seedTurn(project);
  const permissions = [{ access: "read", path: "/a" }];
  const base = { sessionId: "s1", turnId: "t1", summary: "Look", permissionMode: "supervised" };
  // What is no name is not taken for the absence of one.
  const cases = { old: undefined, none: null, local: "local", other: "gpu-box", empty: "", odd: 7 };
  for (const request of [{ toolName: "permissions", permissions }, { toolName: "commandExecution" }]) {
    for (const [name, environment] of Object.entries(cases)) {
      const approvalId = `${request.toolName}-${name}`;
      const data = { ...base, ...request, approvalId, ...(environment === undefined ? {} : { environment }) };
      project.commit({ requestId: `approval/${approvalId}/request`, type: "ApprovalRequested", data });
    }
  }
  const read = () => [
    [...project.approvals.values()].map(a => ("environment" in a ? a.environment : "absent")),
    project.pendingInboxItems().map(i => ("environment" in i.payload ? i.payload.environment : "absent")),
  ];
  const names = ["absent", null, "local", "gpu-box", null, null];
  const expected = [...names, ...names];
  const written = read();
  project.close();
  project = new Project(root);
  const again = read();
  project.close();
  assert.deepEqual([written, again], Array(2).fill([expected, expected]));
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
