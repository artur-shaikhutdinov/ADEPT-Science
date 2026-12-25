// The Plan Gate judges a request by the kind that an ACP agent gives, not only by the title it writes.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultHostConfig, type HarnessProfile, type PermissionMode } from "../packages/contracts/src/index.ts";
import { MOCK_ACP_SCRIPT, MOCK_CODEX_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { BUILTIN_HARNESS_PROFILES, HarnessManager, type ProfileStore } from "../packages/harness/src/index.ts";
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

/** A manager with the mock agents. The Plan Gate is on, and sessions may have the mode "full". */
function setup(t: { after: (fn: () => unknown) => void }) {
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
    { getPolicy: () => ({ ...defaultHostConfig(), maxPermissionCeiling: "full", requirePlanGateForMutating: true }) },
  );
  const session = async (permissionMode: PermissionMode, profileId = "acp:mock") =>
    (await manager.startSession({ profileId, permissionMode, allowUnverifiedAuth: true })).sessionId;
  /** The approval that a turn asks for, as it is before `answer`, which it gets if the host did not decide it. */
  const ask = async (sessionId: string, request: string, answer: "allow-session" | "deny" = "deny") => {
    const asked = new Promise<string>(resolve => {
      const off = manager.onEvent(ev => {
        if (ev.type !== "approval.requested") return;
        off();
        // The host decides right after this event, if it does.
        setImmediate(resolve, ev.approvalId);
      });
    });
    const turn = manager.sendTurn({ sessionId, prompt: `[APPROVAL]${request}`, awaitCompletion: true });
    const approvalId = await asked;
    const approval = manager.listApprovals().find(a => a.approvalId === approvalId)!;
    const inbox = project.pendingInboxItems().find(i => i.targetObjectId === approvalId);
    if (!approval.decision) manager.decideApproval({ approvalId, decision: answer });
    await turn;
    return { ...approval, gated: !approval.decision, inbox };
  };
  return { session, ask };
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

test("Plan Gate: the kind adds to the check of the name and never takes from it", async t => {
  const { session, ask } = setup(t);
  const id = await session("full");
  const rows: Array<[title: string, kind: string, gated: boolean, shown: string | undefined]> = [
    ["the readings", "edit", true, "edit"],
    ["the readings", "delete", true, "delete"],
    ["the readings", "move", true, "move"],
    ["the readings", "read", false, "read"],
    ["the readings", "search", false, "search"],
    // An agent cannot free a request with a harmless kind.
    ["rm -rf results", "read", true, "read"],
    ["Write a file", "other", true, "other"],
    // Without a kind of the protocol only the name counts, as before.
    ["make clean", "other", false, "other"],
    ["make clean", "", false, undefined],
    ["make clean", "EXECUTE", false, undefined],
    ["make clean", "constructor", false, undefined],
    ["Write a file", "", true, undefined],
  ];
  for (const [title, kind, gated, shown] of rows) {
    const asked = await ask(id, command(title, kind));
    assert.deepEqual([title, kind, asked.gated, asked.toolKind], [title, kind, gated, shown]);
    assert.equal("toolKind" in asked, shown !== undefined);
  }
});

test("Plan Gate: a file change and a command of Codex are held, too", async t => {
  const { session, ask } = setup(t);
  const id = await session("full", "codex");
  for (const [request, toolName, kind] of [
    ["[FILE]", "fileChange", "edit"],
    ["", "commandExecution", "execute"],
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
