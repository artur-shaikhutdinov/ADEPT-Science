// @story US-001, US-010, US-011, US-043, US-070, US-080, US-105, US-108, US-130, US-132, US-140
import { createHash } from "node:crypto";
import { HarnessDiagnosticsStore } from "../apps/server/src/config.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { ensureHost, HostClient, readHostConnectionInfo } from "../apps/server/src/index.ts";
import type { ResearchThread } from "../packages/contracts/src/index.ts";
import {
  cli,
  desktop,
  hostCall,
  OSCILLATOR_SAMPLE,
  removeTestDir,
  seedLegacyStorage,
  until,
} from "./desktop-fixture.ts";

const tmp = fs.mkdtempSync(
  path.join(
    process.platform === "win32" && process.env.ADEPT_E2E_KERNELS && process.env.LOCALAPPDATA
      ? process.env.LOCALAPPDATA
      : os.tmpdir(),
    "ADEPT V05 приемка ",
  ),
);
const hostDir = path.join(tmp, "host");
const projectDir = path.join(tmp, "project");
const profile = path.join(tmp, "profile");
fs.mkdirSync(projectDir, { recursive: true });

const output = path.resolve("release/v05-workflow-report.json");
const report = {
  sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  os: os.platform(),
  steps: [] as Record<string, unknown>[],
};

function record(step: string, details: Record<string, unknown>) {
  const entry = { step, ...details };
  report.steps.push(entry);
  console.log("PASS " + step + " " + JSON.stringify(details));
}

let failed = true;
try {
  // Prepare a git-backed research workspace so Diff & Plan has a real diff to inspect.
  spawnSync("git", ["init", projectDir], { windowsHide: true });
  spawnSync("git", ["-C", projectDir, "config", "user.name", "ADEPT Science"], { windowsHide: true });
  spawnSync("git", ["-C", projectDir, "config", "user.email", "qa@adept.science"], { windowsHide: true });
  fs.writeFileSync(path.join(projectDir, "oscillator_notes.py"), "m = 1.0\nk = 4.0\n");
  spawnSync("git", ["-C", projectDir, "add", "oscillator_notes.py"], { windowsHide: true });
  spawnSync("git", ["-C", projectDir, "commit", "-m", "initial oscillator"], { windowsHide: true });
  fs.writeFileSync(path.join(projectDir, "oscillator_notes.py"), "m = 1.0\nk = 9.0  # updated stiffness\n");

  // Isolated presentation fixture only. Never call a vendor or write to the user's diagnostics.
  fs.mkdirSync(hostDir, { recursive: true });
  if (process.env.ADEPT_E2E_KERNELS) {
    for (const engine of ["r", "julia"]) {
      const name = engine + "-kernel";
      fs.cpSync(path.join(process.env.ADEPT_E2E_KERNELS, "toolchains", name), path.join(hostDir, "toolchains", name), {
        recursive: true,
        verbatimSymlinks: true,
      });
    }
  }
  const diagnostics = new HarnessDiagnosticsStore(hostDir);
  const sample = {
    profileId: "minimax",
    cliVersion: null,
    executablePath: null,
    executableDigest: null,
    transport: "acp",
    accountKey: "",
    model: "minimax/MiniMax-M3.1-Flash",
  };
  diagnostics.recordConformance({
    ...sample,
    passed: true,
    checks: Array.from({ length: 7 }, (_, i) => ({ check: String(i), passed: true, detail: "fixture" })),
  });
  diagnostics.recordLive({ ...sample, verified: true });
  diagnostics.recordLiveTurn(sample);
  await ensureHost(hostDir);
  const info = readHostConnectionInfo(hostDir);

  // Register two deterministic mock ACP harnesses (author + independent reviewer).
  const mockAcp = fileURLToPath(new URL("../packages/harness-conformance/src/mock-acp-agent.ts", import.meta.url));
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  try {
    await client.request("harness.profile.register", {
      profile: {
        id: "acp:mock-author",
        name: "Mock Author ACP",
        executable: process.execPath,
        arguments: [mockAcp],
        envRefs: [],
        tier: "tier-1",
      },
    });
    await client.request("harness.profile.register", {
      profile: {
        id: "acp:mock-reviewer",
        name: "Mock Reviewer ACP",
        executable: process.execPath,
        arguments: [mockAcp],
        envRefs: [],
        tier: "tier-1",
      },
    });
    // UX-07: an agent whose program is not on this computer.
    await client.request("harness.profile.register", {
      profile: { id: "acp:absent", name: "Absent ACP", executable: "adept-no-such-agent", arguments: [], envRefs: [] },
    });
    // Pre-existing git repos open untrusted (#53); trust this fixture so Diff & Files works even if OS git sandbox is unavailable.
    const openedFixture = await client.request("host.projects.open", { root: projectDir });
    await client.request("host.projects.trust.set", { projectId: openedFixture.projectId, trusted: true });
    await client.request("host.projects.close", { projectId: openedFixture.projectId });
  } finally {
    client.close();
  }

  // 0. SEC-02 (#49): the profile holds storage from a build that loaded the renderer from file://.
  const legacyEntry = {
    projectId: "legacy-origin-project",
    requestId: "legacy-origin-request",
    bindingId: "legacy.binding",
    candidate: "R1",
    decision: "Accepted",
    expectedTarget: "legacy.target",
    expectedAccepted: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  await seedLegacyStorage(profile, {
    local: { "adept.test.legacyOrigin": "from file://", "adept.agentLang": "en" },
    outbox: [legacyEntry],
  });

  let win = await desktop(profile, projectDir, tmp, { hostDir, wsUrl: info.wsUrl, token: info.token });
  try {
    // 0b. The renderer runs at adept://app, the host accepted that Origin (connected), and the storage was copied.
    const started = await win.state(
      s => s.connection === "Connected" && s.sequence === "Event 0",
      "EN desktop connected",
    );
    assert.equal(started.pageUrl, "adept://app/index.html");
    assert.equal(started.desktopBridge, true, "IPC bootstrap passed assertTrustedSender");
    const migrated = await win.run("legacyStorage", ["adept.test.legacyOrigin", "adept.agentLang"]);
    assert.equal(migrated.origin, "adept://app");
    assert.equal(migrated.local["adept.test.legacyOrigin"], "from file://");
    assert.deepEqual(
      migrated.outbox.filter((e: { projectId: string }) => e.projectId === legacyEntry.projectId),
      [legacyEntry],
      "pending outbox entry survives the origin change",
    );
    const marker = JSON.parse(fs.readFileSync(path.join(profile, "storage-origin-migration.json"), "utf8"));
    assert.equal(marker.from, "file://");
    assert.equal(marker.to, "adept://app");
    assert.equal(marker.records, 1);
    assert.ok(marker.keys >= 2, JSON.stringify(marker));
    record("sec02-adept-origin-and-storage-migration", { pageUrl: started.pageUrl, ...marker, at: undefined });

    // 1. Verify EN UI loads and switch live to RU -> back to EN via Command Palette & toggle.
    await win.run("click", "lang-ru");
    const ruState = await win.state(s => s.connection === "Подключено" && s.sequence === "Событие 0", "RU live switch");
    assert.ok(
      ruState.bodyText.toLowerCase().includes("проекты") && ruState.bodyText.toLowerCase().includes("требует внимания"),
      ruState.bodyText,
    );
    record("i18n-en-ru-switch", { en: "Connected", ru: ruState.connection });

    // Switch back to EN via Command Palette
    await win.run("click", "cmd-palette-open");
    await win.run("click", "palette-action-lang-en");
    await win.state(s => s.connection === "Connected", "EN restored via Command Palette");

    // 1b. Open dedicated SettingsView, verify Custom ACP inline validation error on INVALID ID, persist reviewer policy & return cleanly.
    await win.run("click", "btn-open-settings");
    await win.run("click", "btn-add-custom-acp");
    await win.run("type", { id: "acp-modal-id", value: "INVALID" });
    await win.run("type", { id: "acp-modal-name", value: "Bad ACP" });
    await win.run("type", { id: "acp-modal-exec", value: "missing-cli" });
    await win.run("click", "acp-modal-submit");
    await win.state(s => s.hasAcpModalError, "CustomAcpModal displayed visible inline validation error for INVALID ID");
    await win.run("key", "Escape");
    await win.run("click", "settings-tab-science");
    await win.run("select", { id: "settings-reviewer-harness-select", value: "acp:mock-reviewer" });
    await win.run("click", "settings-back-btn");
    await win.state(s => s.connection === "Connected", "SettingsView returned cleanly to workspace");

    // 2. Request derivation via T3-style ModelPicker + Composer using mock ACP harness and verify REAL agent KaTeX rendering (no synthetic wantsFormula).
    await win.run("click", "model-picker-trigger");
    const picker = await win.state(s => s.modelPickerOpen, "the model picker");
    assert.equal(picker.pickerHasSpeeds, false, "no speeds unless the agent has some for the chosen model (#206)");
    // UX-07: an agent that is not installed is named before anything is sent, and the way to another one is a click.
    await win.run("click", "provider-tab-acp:absent");
    await win.run("click", "model-option-acp:absent-default");
    await win.state(
      s => s.agentWarning.startsWith("Absent ACP is not installed"),
      "warning before the message is sent",
    );
    await win.run("click", "agent-not-installed-switch");
    await win.run("click", "provider-tab-acp:mock-author");
    await win.run("click", "model-option-acp:mock-author-default");
    await win.state(s => !s.agentWarning, "no warning for an installed agent");
    await win.run("type", { id: "composer-input", value: "[DERIVE_MATH] Derive the damped oscillator quasi-period" });
    await win.run("click", "composer-send");
    const turnState = await win.state(
      s => s.hasSendButton && s.hasKatex && s.streamText.includes("quasi-period") && s.streamText.includes("T_d"),
      "real agent LaTeX derivation streamed with KaTeX",
    );
    record("derivation-and-katex", { hasKatex: turnState.hasKatex });

    // 2a. Verify thread-scoped agent session isolation: Thread 1 sets LIMA-7385-Q -> Thread 2 gets NONE (zero leak!).
    await win.run("type", { id: "composer-input", value: "[MEM_SET:LIMA-7385-Q]" });
    await win.run("click", "composer-send");
    await win.state(
      s => s.hasSendButton && s.streamText.includes("LIMA-7385-Q") && s.streamText.includes("OK"),
      "Thread 1 stored tag",
    );

    await win.run("click", "btn-new-thread");
    await win.state(s => !s.streamText.includes("LIMA-7385-Q"), "Switched to empty Thread 2");
    await win.run("type", { id: "composer-input", value: "[MEM_GET]" });
    await win.run("click", "composer-send");
    const t2State = await win.state(
      s => s.streamText.includes("NONE") && !s.streamText.includes("LIMA-7385-Q") && s.hasSendButton,
      "Thread 2 received NONE with zero context leakage from Thread 1",
    );
    record("thread-session-isolation", { thread2GotNone: t2State.streamText.includes("NONE") });

    // 2a2. The ceiling is lowered and raised again: the composer never shows "auto" for the session that was lowered.
    const setCeiling = async (mode: string, allowed: string) => {
      await hostCall(hostDir, "host.config.update", { patch: { maxPermissionCeiling: mode } });
      return await win.state(s => s.permissionsAllowed.join() === allowed, `ceiling ${mode} in the picker`);
    };
    const tag = "KILO-4471-R";
    const tagCount = (s: { streamText: string }) => s.streamText.split(tag).length - 1;
    const send = async (value: string) => {
      await win.run("type", { id: "composer-input", value });
      await win.run("click", "composer-send");
    };
    await win.run("click", "btn-new-thread");
    await win.state(s => !s.streamText.includes("NONE"), "Switched to empty Thread 3");
    await win.run("click", "model-picker-trigger");
    await setCeiling("auto", "supervised,auto-edit,auto");
    await win.run("select", { id: "composer-permission", value: "auto" });
    await win.state(s => s.permission === "auto", "auto selected");
    await send(`[MEM_SET:${tag}]`);
    await win.state(s => s.hasSendButton && s.streamText.includes("OK"), "the auto session stored the tag");
    assert.equal((await setCeiling("supervised", "supervised")).permission, "supervised");
    assert.equal((await setCeiling("auto", "supervised,auto-edit,auto")).permission, "supervised");
    await send("[MEM_GET]");
    await win.state(s => s.hasSendButton && tagCount(s) === 2, "the lowered session goes on as supervised");
    await win.run("select", { id: "composer-permission", value: "auto" });
    await win.state(s => s.permission === "auto", "auto selected again");
    await send("[MEM_GET]");
    await win.state(s => s.hasSendButton && s.streamText.includes("NONE"), "auto is another session, really in auto");
    const { projects } = await hostCall(hostDir, "host.projects.list");
    const { sessions } = await hostCall(hostDir, "harness.session.list", {}, projects[0].projectId);
    const modes = sessions.slice(-2).map((s: { permissionMode: string }) => s.permissionMode);
    assert.deepEqual(modes, ["supervised", "auto"]);
    await setCeiling("supervised", "supervised");
    await win.run("click", "model-picker-trigger");
    record("composer-shows-real-permission-mode", { modes });

    // 2b. Verify Needs You approval card buttons actually work end-to-end (Allow once -> APPROVED:allow_once).
    await win.run("type", { id: "composer-input", value: "[APPROVAL] Verify Needs You Allow once button" });
    await win.run("click", "composer-send");
    // UX-02 (#58): the same host approval is shown in Needs You and in the chat, with the turn waiting for it.
    const askedState = await win.state(
      s => s.approvalCount === 1 && s.inlineApprovalIds.length === 1 && s.waitingApproval,
      "approval in Needs You and in the chat",
    );
    assert.deepEqual(askedState.inlineApprovalIds, askedState.railApprovalIds);
    assert.deepEqual(askedState.approvalKinds, Array(2).fill("Type, as the agent states it: file change"));
    const railApprovalId = askedState.railApprovalIds[0];
    await win.run("clickSelector", '[data-testid^="approval-allow-once-"]');
    const approvedState = await win.state(
      s =>
        s.approvalCount === 0 &&
        s.inlineApprovalIds.length === 0 &&
        s.approvalRecords.includes(`${railApprovalId}:allow-once`) &&
        s.streamText.includes("APPROVED:allow_once") &&
        // The reply is shown before the turn ends; until then the composer has no Send button for the next step.
        s.hasSendButton &&
        !s.alert,
      "Needs You Allow once resolved approval cleanly, and the chat keeps a record",
    );
    record("needs-you-approval-click", { approvalResolved: approvedState.approvalCount === 0 });

    // 2c. UX-02 (#58) at 960 px: the sidebar is closed, the approval is in the chat and badged on the sidebar
    // toggle, and Deny from the chat card reaches the agent like Deny from Needs You.
    const wide = await win.run("read");
    await win.run("setContentSize", [960, 860]);
    // Crossing the breakpoint closes the rails in a React effect after resize.
    await win.state(
      s => s.viewportWidth === 960 && !s.leftRailVisible && !s.rightRailVisible && s.narrowPanelsHint,
      "both panels closed at 960 px, with a hint (UX-06)",
    );
    await win.run("type", { id: "composer-input", value: "[APPROVAL] Deny from the chat card" });
    await win.run("click", "composer-send");
    const narrowAsk = await win.state(
      s => s.inlineApprovalIds.length === 1 && s.waitingApproval && s.railApprovalBadge === "1",
      "approval card in the chat and a badge on the closed sidebar toggle",
    );
    assert.match(narrowAsk.leftRailToggleLabel, /Approvals waiting for you: 1/);
    const inlineId = narrowAsk.inlineApprovalIds[0];
    await win.run("click", `inline-approval-deny-${inlineId}`);
    const deniedState = await win.state(
      s =>
        s.inlineApprovalIds.length === 0 &&
        s.railApprovalBadge === "" &&
        s.approvalRecords.includes(`${inlineId}:deny`) &&
        s.streamText.includes("DENIED_BY_CLIENT") &&
        s.hasSendButton &&
        !s.alert,
      "Deny from the chat card reached the agent",
    );
    assert.ok(deniedState.modelDetails >= 2, "each reply keeps the details of its model");
    assert.equal(deniedState.modelWarnings, 1, "the model is unconfirmed: said once, not on every reply (UX-08)");
    await win.run("click", "toggle-left-rail");
    await win.state(
      s => s.leftRailVisible && s.approvalCount === 0 && !s.narrowPanelsHint,
      "Needs You agrees: nothing pending",
    );
    record("inline-approval-960", {
      viewportWidth: deniedState.viewportWidth,
      badge: narrowAsk.railApprovalBadge,
      denied: deniedState.streamText.includes("DENIED_BY_CLIENT"),
    });
    await win.run("setContentSize", [wide.viewportWidth, 860]);
    await win.state(
      s => s.viewportWidth === wide.viewportWidth && s.rightRailVisible === wide.rightRailVisible,
      "window back to its width, and the inspector as it was (UX-06)",
    );
    for (const [visible, toggle, key] of [
      [wide.leftRailVisible, "toggle-left-rail", "leftRailVisible"],
      [wide.rightRailVisible, "toggle-right-rail", "rightRailVisible"],
    ] as const) {
      const now = await win.run("read");
      if (now[key] !== visible) await win.run("click", toggle);
    }
    await win.state(
      s => s.leftRailVisible === wide.leftRailVisible && s.rightRailVisible === wide.rightRailVisible,
      "rails restored",
    );

    // 3. Inspect Diff & Plan tab + interactive Terminal in Bottom Drawer.
    await win.run("click", "tab-diff");
    const diffState = await win.state(s => s.diffText.includes("k = 9.0"), "git diff visible");
    await win.run("click", "drawer-tab-terminal");
    await win.run("click", "terminal-open-btn");
    await win.state(s => s.hasTerminalInput, "terminal opened");
    await win.run("typeXterm", { value: "echo V05_TERMINAL_OK", enter: true });
    const termState = await win.state(s => s.terminalText.includes("V05_TERMINAL_OK"), "terminal output received");
    assert.equal(termState.terminalText.includes("eecchhoo"), false, "xterm must not double-echo typed characters");
    await win.run("click", "terminal-close-btn");
    // On Windows the terminal stays on screen until the host has ended the shell. Input of that time goes nowhere.
    await win.run("typeXterm", { value: "x" });
    await win.state(s => !s.hasTerminalInput, "terminal closed");
    await win.run("click", "tab-evidence");
    assert.equal((await win.run("read")).alert, null, "closing the terminal shows no error");
    record("diff-and-terminal", {
      diffHasStiffnessChange: diffState.diffText.includes("k = 9.0"),
      terminalOk: termState.terminalText.includes("V05_TERMINAL_OK"),
    });

    await win.run("click", "btn-scientific-actions");
    await win.run("click", "open-skills");
    const previewSkill = await win.state(
      s => s.skillPinReady && !s.skillRunReady,
      "Review the built-in method before use",
    );
    assert.match(previewSkill.skillTransferPreview, /Matching ADEPT version required/);
    await win.run("click", "skill-pin");
    await win.state(s => s.skillRunReady && !s.skillOutput, "Pinning alone does not run a skill");
    await win.run("click", "skill-run");
    const units = await win.state(s => s.skillOutput.includes("1.25 meter"), "Convert 125 cm to metres");
    const library = path.join(tmp, "Git методы");
    const methodDir = path.join(library, "skills", "fixture");
    fs.mkdirSync(methodDir, { recursive: true });
    fs.writeFileSync(
      path.join(methodDir, "manifest.json"),
      JSON.stringify({
        schema: 1,
        skillId: "fixture",
        title: "Review method",
        version: "1.0.0",
        inputs: ["mass"],
        outputs: ["dimension"],
        dependencies: [],
        permissions: ["read-inputs"],
      }),
    );
    fs.writeFileSync(path.join(methodDir, "SKILL.md"), "Fixture instructions");
    const libraryGit = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: library,
        windowsHide: true,
        encoding: "utf8",
        env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(tmp, "empty") },
      }).trim();
    libraryGit("init", "-q");
    libraryGit("add", "skills");
    libraryGit("-c", "user.name=Fixture", "-c", "user.email=test@example.org", "commit", "-qm", "fixture");
    const libraryHead = libraryGit("rev-parse", "HEAD");
    await win.run("click", "skill-library");
    await win.run("type", { id: "library-id", value: "fixture" });
    await win.run("type", { id: "library-remote", value: library });
    await win.run("click", "library-preview");
    const plan = await win.state(s => s.libraryReview.includes(libraryHead), "Review Git method before activation");
    assert.equal(plan.libraryActive, "");
    assert.match(plan.libraryReview, /read-inputs/);
    assert.match(plan.libraryReview, /SKILL.md/);
    await win.run("click", "library-confirm");
    await win.state(s => s.libraryActive.includes(libraryHead), "Activate only the reviewed commit");
    record("skill-library", { commit: libraryHead });
    await win.run("key", "Escape");
    await win.state(s => !s.skillDialog, "Close skill inspection");
    record("skill-dimensions", { output: units.skillOutput });

    // 4. Open isolated oscillator sample + run SymPy CAS & Pint SI checks via Composer Scientific Actions popover.
    await win.run("click", "btn-scientific-actions");
    await win.run("click", "btn-run-oscillator");
    await win.state(
      s => s.composerReady && s.cards === 4 && s.canAccept,
      "oscillator R1/R2/unit-error committed in isolated sample",
      OSCILLATOR_SAMPLE,
    );
    assert.equal((await win.run("read")).modelPickerOpen, false, "the picker of another project stays closed (UX-07)");
    // Verify original user research project was NOT polluted by the oscillator sample.
    const userOpened = await hostCall(hostDir, "host.projects.open", { root: projectDir });
    const userInspect = await hostCall(hostDir, "project.inspect", {}, userOpened.projectId);
    assert.equal(userInspect.attempts.length, 0, "User project must remain clean after opening oscillator sample");

    // Verify re-opening the oscillator sample does NOT duplicate the sample summary card
    // The cards are on screen before the open has ended, and a second open is blocked until then (UX-01, #80).
    await win.run("click", "btn-scientific-actions");
    await win.state(s => s.runOscillator?.disabled === false, "first open of the sample ended");
    await win.run("click", "btn-run-oscillator");
    await win.run("click", "btn-scientific-actions");
    const reopenState = await win.state(s => s.runOscillator?.disabled === false, "second open of the sample ended");
    assert.equal(reopenState.cards, 4);
    assert.equal(reopenState.streamText.match(/Harmonic Oscillator Sample/g)?.length, 1, "no duplicate summary card");
    record("sample-reopen-no-duplicate", { cards: reopenState.cards });

    await win.run("click", "btn-run-checks");
    const checkState = await win.state(
      s => s.streamText.includes("SymPy") && s.streamText.includes("Pint") && !s.needsYouText.includes("No data"),
      "SymPy + Pint cards rendered and Needs You displays real wait time (not No data)",
    );
    record("oscillator-and-checks", { cards: checkState.cards, userProjectIsolated: true, realWaitTime: true });

    // FUN-01 (#57): the review outbox must be durable (IndexedDB) in the desktop app, never the in-memory fallback.
    const outboxState = await win.run("read");
    assert.equal(outboxState.outboxMemoryWarning, "", "the outbox fell back to memory: IndexedDB is unavailable");
    record("outbox-storage", { mode: "indexeddb" });

    // 5. Record a blocking adversarial review objection in the isolated sample project, verify R2 accept is blocked, resolve it via UI, then cross-review.
    const sampleDir = path.join(hostDir, "samples", "oscillator");
    const opened = await hostCall(hostDir, "host.projects.open", { root: sampleDir });
    const ev = await hostCall(hostDir, "graph.evidence.get", { attemptId: "R2" }, opened.projectId);
    await hostCall(
      hostDir,
      "review.record",
      {
        reviewId: "rev-block-1",
        attempt: "R2",
        bindingId: "oscillator.period",
        reviewerProfileId: "acp:mock-reviewer",
        reviewerModel: "mock-v1",
        verdict: "request-changes",
        summary: "Verify tolerance bound on R2",
        evidenceDigests: [ev.manifest.artifacts.find((a: any) => a.kind === "figure").digest],
        objections: [
          {
            objectionId: "obj-tol-1",
            severity: "blocking",
            category: "numerical",
            summary: "Confirm 1e-4 tolerance margin",
          },
        ],
      },
      opened.projectId,
    );
    await win.state(s => !s.canAccept, "R2 blocked by open blocking objection");
    await win.run("click", "tab-graph");
    await win.run("type", { id: "objection-reason-obj-tol-1", value: "Verified 1e-4 tolerance bound against SymPy" });
    await win.run("click", "objection-address-obj-tol-1");
    await win.run("click", "tab-evidence");
    await win.state(s => s.canAccept, "R2 unblocked after objection addressed");

    // 5b. Verify PR-B2 ReviewDispatchModal confirmation flow + independent reviewer model provenance
    await win.run("click", "btn-scientific-actions");
    await win.run("click", "btn-cross-review");
    await win.state(s => s.hasReviewModal, "ReviewDispatchModal opened with frozen EvidencePacket preview");
    await win.run("select", { id: "review-modal-harness-select", value: "acp:mock-reviewer" });
    await win.state(
      s => s.reviewCanConfirm && s.reviewHarness === "acp:mock-reviewer",
      "evidence preview ready and mock reviewer selected",
    );
    await win.run("click", "btn-confirm-cross-review");
    await win.run("click", "tab-graph");
    const reviewState = await win.state(
      s => !s.hasReviewModal && s.graphText.includes("Independent blind audit") && !s.wireTabText.includes("(0)"),
      "real blind cross-harness review dispatched with non-zero Raw Wire",
    );
    record("cross-harness-review-and-objection", {
      objectionAddressed: true,
      reviewer: "acp:mock-reviewer",
      wireTab: reviewState.wireTabText,
    });

    // 5c. Verify PR-B2 ProvenanceGraph fullscreen modal + Esc, non-Git Diff pill, and the empty Notebook Trace
    await win.run("click", "graph-fullscreen-btn");
    await win.state(s => s.hasGraphFullscreen, "ProvenanceGraph fullscreen modal opened");
    await win.run("key", "Escape");
    await win.state(s => !s.hasGraphFullscreen, "ProvenanceGraph fullscreen modal closed on Escape");

    await win.run("click", "tab-diff");
    const nonGitDiff = await win.state(
      s => s.hasNotGitPill && !s.inspectorText.includes("Working tree is clean"),
      "non-Git sample dir shows Not a Git repository without Working tree is clean",
    );
    await win.run("click", "tab-notebook");
    // FUN-04: this project has no notebook, so the tab says so and shows nothing of the fixture that ships with the app.
    const nbState = await win.state(s => s.notebookEmpty, "Notebook Trace is empty");
    assert.match(nbState.notebookEmpty, /^No notebook trace/);
    assert.doesNotMatch(nbState.inspectorText, /k=9|k=4|fixture/i);
    const preview = await win.run("previewNotebook");
    assert.match(preview.first, /unknown provenance/);
    assert.match(preview.first, /result=42/);
    assert.equal(preview.image, false);
    assert.match(preview.second, /second cell/);
    assert.equal(preview.math, true);
    assert.equal(preview.unsafe, false);
    await win.run("click", "notebook-save");
    await win.state(s => s.notebookSaved.includes("v1"), "Notebook revision persisted to the opened project");
    await win.run("click", "notebook-expand");
    await win.state(
      s => s.notebookCentered && s.notebookSaved.includes("v1"),
      "Notebook follows the active workspace tab",
    );
    // On narrow windows expansion dismisses the overlay to expose the editor.
    async function showTrace() {
      if (!(await win.run("read")).rightRailVisible) await win.run("click", "toggle-right-rail");
      return win.state(
        s => s.notebookCentered && s.notebookTrace.includes("v1"),
        "Notebook trace shows the centered revision",
      );
    }
    const tracePanel = await showTrace();
    if (tracePanel.rightRailOverlay) await win.run("click", "toggle-right-rail");
    if (process.env.ADEPT_E2E_KERNELS) {
      await win.run("click", "notebook-run-toggle");
      for (const engine of ["python", "lean4"]) {
        await win.run("select", { id: "notebook-engine", value: engine });
        await win.state(s => s.notebookEngine === engine, "Selected " + engine);
        await win.run("click", "environment-manager");
        await win.run("click", "environment-plan");
        await win.state(
          s => s.environmentPackages?.includes(engine === "python" ? "ipykernel==" : "Lake "),
          "Review pinned " + engine,
        );
        if (engine === "lean4") {
          await win.run("click", "environment-mathlib");
          await win.state(
            s => s.environmentPackages?.includes("leanprover-community/mathlib4"),
            "Review Mathlib source pins without downloading",
          );
        }
        await win.run("click", "environment-manager");
      }
      for (const engine of ["r", "julia"]) {
        await win.run("select", { id: "notebook-engine", value: engine });
        await win.state(s => s.notebookEngine === engine && s.notebookRunnable, "Ready " + engine);
        await win.run("click", "environment-manager");
        await win.run("click", "environment-versions");
        await win.state(
          s => s.environmentActive?.includes(engine === "r" ? "4.6.2" : "1.13.3"),
          "Active profile " + engine,
        );
        if (engine === "julia") {
          await win.run("click", "environment-plan");
          await win.state(s => s.environmentPackages?.includes("IJulia 1.34.5"), "Review Julia without installing");
        }
        await win.run("click", "environment-manager");
        if (engine === "r") {
          const state = await win.state(s => s.notebookPrevious || s.notebookInteractive, "Current notebook cell");
          if (state.notebookPrevious) await win.run("click", "notebook-prev");
          await win.state(s => s.notebookInteractive, "Start R session");
          await win.run("click", "notebook-memory");
          await win.state(
            s => s.notebookMemory && s.notebookExploratory && s.notebookResult?.includes("[1] 42"),
            "Exploratory R output",
            { ms: 180000 },
          );
          await win.run("click", "notebook-stop-memory");
          await win.state(
            s => !s.notebookMemory && s.notebookRunnable && s.notebookMemoryEnded,
            "Ready after clearing memory",
          );
        }
        await win.run("click", "notebook-run-all");
        const result = await win.state(
          s =>
            s.notebookFault ||
            (s.notebookRunnable &&
              !s.notebookExploratory &&
              s.notebookResult?.includes(engine === "r" ? "[1] 42" : "42") &&
              !s.notebookResult?.includes("result=42") &&
              (engine !== "julia" || !s.notebookResult.includes("[1] 42"))),
          "Live " + engine + " cell",
          { ms: 240000 },
        );
        assert.ok(!result.notebookFault, result.notebookFault);
        record("notebook-live-" + engine, { text: result.notebookResult });
        if (engine === "julia") {
          await showTrace();
          await win.run("click", "notebook-trace-run-1");
          await win.state(
            s => s.notebookResult?.includes("[1] 42") && s.notebookTrace.includes("Julia"),
            "Review earlier R run from the inspector",
          );
          if (tracePanel.rightRailOverlay && (await win.run("read")).rightRailVisible)
            await win.run("click", "toggle-right-rail");
        }
      }
    }
    await win.run("click", "desk-chat");
    await win.state(
      s => !s.notebookCentered && s.notebookSaved.includes("v1"),
      "Notebook retains revision in inspector",
    );
    record("pr-b2-graph-diff-notebook", {
      nonGitSeparated: nonGitDiff.hasNotGitPill,
      notebookEmpty: nbState.notebookEmpty,
    });

    // 6. Verify <= 2 selections from figure to producing script & checks, plus PR-B2.1 checks (3/3, sticky bar, SVG markers, R9 empty filter, DOM paint latency, zoom 100/150/200%).
    await win.run("click", "tab-evidence");
    await win.state(s => s.cards === 4, "evidence cards after notebook navigation");
    let clicks = 0;
    await win.run("click", "evidence-btn-R2"); // Click 1: open Figure & evidence
    clicks++;
    const evState = await win.state(
      s =>
        s.hasFigure &&
        s.hasCompareOverlay &&
        s.hasSelectedActions &&
        s.hasCompareStatusesTable &&
        s.hasCompareChecksTable &&
        s.r2StatusText.includes("3/3") &&
        !s.r2StatusText.includes("6/6"),
      "figure, sticky actions, 3/3 deduplicated checks, and enriched ComparisonPanel rendered",
    );
    assert.ok(
      Number.isFinite(evState.endMarkerLeftCy) && Math.abs(evState.endMarkerLeftCy - 105) > 5,
      `Left SVG end marker must sit on actual curve endpoint (not hardcoded 105), got ${evState.endMarkerLeftCy}`,
    );
    assert.ok(
      Number.isFinite(evState.endMarkerRightCy) && Math.abs(evState.endMarkerRightCy - 105) > 5,
      `Right SVG end marker must sit on actual curve endpoint (not hardcoded 105), got ${evState.endMarkerRightCy}`,
    );
    await win.run("click", "figure-to-source-btn"); // Click 2: jump directly to producing script & checks
    clicks++;
    const provState = await win.state(
      s => s.sourceOpen && s.sourceText.includes("solve_ivp") && s.checksText.includes("CAS residual"),
      "source and checks reachable within 2 clicks",
    );
    assert.ok(clicks <= 2, "Expected <= 2 clicks from figure to source/checks");
    record("figure-to-source-within-2-clicks", { clicks, sourceOpen: provState.sourceOpen });

    // Measure real DOM input-to-paint latency and verify R9 empty filter + zoom 100/150/200%
    const paintRes = await win.run("measureFilterPaintMs", "R9");
    assert.ok(
      typeof paintRes.paintMs === "number" && paintRes.paintMs >= 0 && paintRes.paintMs <= 100,
      `Expected real DOM filter paint latency <= 100ms, got ${paintRes.paintMs}ms`,
    );
    await win.state(s => s.hasFilterEmpty && !s.hasFigure, "R9 empty filter hides unrelated figure");
    await win.run("click", "filter-reset-btn");
    await win.state(s => !s.hasFilterEmpty && s.cards === 4, "Reset filter restores all 3 attempts");

    for (const z of [1.0, 1.5, 2.0]) {
      const zState = await win.run("setZoom", z);
      assert.ok(
        zState.tabsOverflowPx <= 2,
        `Inspector tabs overflowed by ${zState.tabsOverflowPx}px at zoom ${z * 100}%`,
      );
    }
    await win.run("setZoom", 1.0);
    await win.run("click", "pill-run-R2");
    await win.state(s => s.canAccept, "R2 inspector open and ready to accept after zoom check");

    // UX-03 / UX-04 (#81): on the main screen with R2 open and the inspector at its default width, in EN and RU: every
    // visible control has an accessible name, the inspector tabs fit, keyboard focus draws a ring on the composer, and
    // mouse focus looks as before. Checked at a wide and a medium window. A display that cannot give the wide one (the
    // Windows CI runner is 1024 px wide) gets the medium one only; ADEPT_TEST_DISPLAY=1024x740 simulates it.
    const sized = await win.run("read");
    const a11y: Record<string, unknown> = {};
    for (const size of [
      [1440, 900],
      [1024, 740],
    ]) {
      const reached = await win.run("resizeSettled", size);
      const width: number = reached.viewportWidth;
      assert.ok(width >= 1000 && width <= size[0], "window width: " + JSON.stringify(reached.contentSize));
      if (a11y[width]) continue;
      if (!reached.rightRailVisible) await win.run("click", "toggle-right-rail");
      const measured: Record<string, unknown> = { height: reached.contentSize[1] };
      for (const locale of ["en", "ru"]) {
        // The language buttons are in the sidebar. Below 1280 px it lies over the center while the inspector is open:
        // scan it open, then close it, so that the composer is really on screen for the focus checks.
        if (!(await win.run("read")).leftRailVisible) await win.run("click", "toggle-left-rail");
        await win.state(s => s.leftRailVisible && s.rightRailVisible, "sidebar and inspector open");
        await win.run("click", "lang-" + locale);
        const at = `(${locale}, ${width} px)`;
        const shown = await win.state(
          s => s.connection === (locale === "ru" ? "Подключено" : "Connected") && s.canAccept,
          "main screen with R2 " + at,
        );
        const sampleName = locale === "ru" ? "Осциллятор и калибровка" : "Oscillator and calibration";
        assert.ok(shown.projectNames.includes(sampleName), `sample by its name (FUN-05): ${shown.projectNames}`);
        assert.equal(shown.leftRailOverlay, width < 1280, "sidebar over the center only at medium width " + at);
        assert.ok(Math.abs(shown.inspectorWidth - 420) <= 1, `inspector at its default width: ${shown.inspectorWidth}`);
        const unnamed = await win.run("a11yScan");
        assert.deepEqual(unnamed, [], `unnamed controls ${at}: ${JSON.stringify(unnamed)}`);
        if (shown.leftRailOverlay) {
          await win.run("click", "toggle-left-rail");
          await win.state(s => !s.leftRailVisible, "sidebar closed " + at);
        }
        // A tab that does not fit is cut off by the tab strip (tabsOverflowPx); a label that shrinks is cut off by its
        // button (tabLabelsClipped). Both must be clear.
        assert.ok(shown.tabsOverflowPx <= 2, `inspector tabs overflow by ${shown.tabsOverflowPx}px ${at}`);
        assert.deepEqual(shown.tabLabelsClipped, [], "clipped inspector tab labels " + at);
        const rings: Record<string, unknown> = {};
        for (const id of ["composer-input", "composer-mode"]) {
          const focus = await win.run("tabFocus", id);
          const seen = `${id} ${at}: ${JSON.stringify(focus)}`;
          assert.equal(focus.focusSource, "keyboard", "Tab is keyboard focus, " + seen);
          assert.ok(focus.onTop && focus.focusVisible, "focused by Tab and not covered, " + seen);
          const ring = id === "composer-input" ? focus.island : focus.own;
          assert.ok(ring && ring.width >= 2 && !ring.clippedBy, "a whole focus ring, " + seen);
          rings[id] = ring;
        }
        measured[locale] = { unnamed: unnamed.length, tabsOverflowPx: shown.tabsOverflowPx, rings };
      }

      // The checks above can fail at this size: a label too long for the strip and a control without a name are both
      // reported, and both are clear again afterwards.
      const { previous } = await win.run("setTabLabel", {
        id: "tab-evidence",
        text: "Evidence, results, checks, figures and provenance of every run",
      });
      const long = await win.run("read");
      assert.ok(
        long.tabsOverflowPx > 2 || long.tabLabelsClipped.length > 0,
        `a too-long tab label is detected at ${width} px: ${JSON.stringify([long.tabsOverflowPx, long.tabLabelsClipped])}`,
      );
      await win.run("setTabLabel", { id: "tab-evidence", text: previous });
      const clear = await win.run("read");
      assert.ok(clear.tabsOverflowPx <= 2 && clear.tabLabelsClipped.length === 0, "tab strip clear again");
      const name = await win.run("setName", { id: "composer-mode", label: null, title: null });
      const nameless = await win.run("a11yScan");
      assert.ok(
        nameless.length === 1 && nameless[0].includes("composer-mode"),
        `a control without a name is detected at ${width} px: ${JSON.stringify(nameless)}`,
      );
      await win.run("setName", { id: "composer-mode", ...name });
      assert.deepEqual(await win.run("a11yScan"), [], "names restored");

      // Mouse focus looks as before #81: a click into the composer shows the island's border and glow, no outline.
      const clicked = await win.run("pointerFocus", "composer-input");
      const seen = `at ${width} px: ${JSON.stringify(clicked)}`;
      assert.ok(clicked.onTop && clicked.focusSource === "pointer", "clicked composer " + seen);
      assert.equal(clicked.own.width, 0, "no outline on the clicked composer " + seen);
      assert.equal(clicked.island.width, 0, "no ring round the clicked composer island " + seen);
      // A shortcut that opens the palette focuses its input from a script: keyboard focus, so the ring shows, inside
      // the palette box (it clips overflow).
      const palette = await win.run("keyFocus", {
        key: "K",
        modifiers: [process.platform === "darwin" ? "meta" : "control"],
        id: "cmd-palette-input",
      });
      assert.equal(palette.focusSource, "keyboard");
      assert.ok(
        palette.onTop && palette.own.width >= 2 && !palette.own.clippedBy,
        `palette input shows a whole ring at ${width} px: ${JSON.stringify(palette)}`,
      );
      await win.run("sendKey", "Escape");
      await win.state(s => !s.paletteOpen, "palette closed");
      a11y[width] = {
        ...measured,
        longLabelOverflowPx: long.tabsOverflowPx,
        pointer: { composer: clicked.island, palette: palette.own },
      };
    }
    assert.ok(
      Object.keys(a11y).some(w => Number(w) < 1280),
      "checked at a medium width: " + Object.keys(a11y),
    );

    // Back to EN, the window width and the sidebar as they were.
    if (!(await win.run("read")).leftRailVisible) await win.run("click", "toggle-left-rail");
    await win.state(s => s.leftRailVisible, "sidebar open to switch back");
    await win.run("click", "lang-en");
    const restored = await win.run("resizeSettled", [sized.viewportWidth, 860]);
    assert.equal(restored.viewportWidth, sized.viewportWidth, "window width restored after the a11y check");
    if (!sized.leftRailVisible) await win.run("click", "toggle-left-rail");
    await win.state(
      s => s.connection === "Connected" && s.canAccept && s.leftRailVisible === sized.leftRailVisible,
      "EN and the sidebar restored",
    );
    record("ux03-ux04-a11y-main-screen", a11y);
    record("pr-b2-empty-filter-and-overlay", {
      emptyFilterPassed: true,
      overlayRendered: true,
      domPaintMs: Number(paintRes.paintMs.toFixed(2)),
      zoomChecked: [100, 150, 200],
    });

    // 7. Accept R2 in Desktop, close Desktop, verify CLI and reconnected Desktop agree on sampleDir (and thread history persists).
    // FUN-02 (#79): before anything is held or sent, Accept shows the binding, the value it replaces and the new value.
    const beforeAccept = (await cli(hostDir, sampleDir, "inspect")).value;
    const valueOf = (id: string) => {
      const a = beforeAccept.attempts.find((x: any) => x.id === id);
      return `${a.primaryValue.toFixed(6)} ${a.primaryUnit ?? ""}`.trim();
    };
    assert.equal(beforeAccept.accepted, "R1");
    await win.run("click", "review-accept-R2");
    const confirm = await win.state(s => s.decisionConfirm === "Accepted" && s.acceptPreview, "Accept confirm step");
    assert.match(confirm.acceptPreview, /oscillator\.period/);
    assert.ok(confirm.acceptPreview.includes(`R1 · ${valueOf("R1")}`), confirm.acceptPreview);
    assert.ok(confirm.acceptPreview.includes(`R2 · ${valueOf("R2")}`), confirm.acceptPreview);
    assert.equal(confirm.sequence, `Event ${beforeAccept.sequence}`, "opening the confirm step sends nothing");
    record("fun-02-accept-preview", { preview: confirm.acceptPreview });
    await win.run("accept");
    await win.state(s => s.card.includes("Published"), "R2 accepted in Desktop");
    await win.close();

    const cliState = (await cli(hostDir, sampleDir, "inspect")).value;
    assert.equal(cliState.accepted, "R2");

    // SEC-02/05 (#49, #59): a second migration run (marker removed) meets the entry already at adept://app. The
    // duplicate is skipped (ConstraintError), the run still succeeds, and nothing is overwritten or queued twice.
    const markerFile = path.join(profile, "storage-origin-migration.json");
    fs.rmSync(markerFile);
    win = await desktop(profile, sampleDir, tmp, { hostDir, wsUrl: info.wsUrl, token: info.token });
    const reconnected = await win.state(
      s =>
        s.sequence === `Event ${cliState.sequence}` && s.card.includes("Published") && s.streamText.includes("SymPy"),
      "reconnected Desktop agrees with CLI and restores persisted thread items",
    );
    const rerun = JSON.parse(fs.readFileSync(markerFile, "utf8"));
    assert.equal(rerun.records, 0, "duplicate outbox entry skipped");
    assert.equal(rerun.keys, 0, "existing adept://app keys kept");
    const afterRerun = await win.run("legacyStorage", ["adept.test.legacyOrigin"]);
    assert.equal(afterRerun.local["adept.test.legacyOrigin"], "from file://");
    assert.equal(
      afterRerun.outbox.filter((e: { projectId: string }) => e.projectId === legacyEntry.projectId).length,
      1,
      "legacy entry queued once",
    );
    // PR-B2.2 P1-1 & V-06.2 Scenario #17: Verify 7-tab SettingsView (Credentials, Permissions, Science)
    // and host-persisted reviewer harness restored after Desktop restart
    await win.run("click", "btn-open-settings");
    await win.run("click", "settings-tab-credentials");
    await win.run("click", "settings-tab-permissions");
    await win.run("click", "settings-tab-science");
    const persistedPolicy = await win.state(
      s => s.reviewerSelectValue === "acp:mock-reviewer",
      "persisted reviewerHarness restored from HostConfig after Desktop restart",
    );
    // V-06.3-A P2-2: Verify expandable Conformance breakdown (7/7 Passed + details)
    await win.run("click", "settings-tab-harnesses");
    for (const locale of ["en", "ru"]) {
      if (locale === "ru") {
        await win.run("click", "settings-tab-languages");
        await win.run("clickSelector", ".settings-card .lang-group button:nth-child(2)");
        await win.run("click", "settings-tab-harnesses");
      }
      await win.state(
        s => s.miniMaxStatus?.includes("7/7") && s.miniMaxLive?.includes(locale === "ru" ? "Успешно" : "Verified"),
        "MiniMax collapsed summary " + locale,
      );
      if (process.env.ADEPT_LAYOUT_DIR) await win.run("captureHarnesses", locale);
      for (const zoom of [1, 1.5, 2]) {
        const { harnessLayout } = await win.run("setZoom", zoom);
        assert.ok(harnessLayout.length >= 10);
        for (const row of harnessLayout) {
          assert.ok(row.aligned && row.toggleOffset === 0 && row.overflow <= 1, JSON.stringify({ locale, zoom, row }));
          assert.deepEqual(row.columns, harnessLayout[0].columns);
        }
      }
      await win.run("setZoom", 1);
      await win.run("click", "btn-expand-harness-minimax");
      await win.state(
        s => s.liveModel?.includes(sample.model) && s.lastLiveTurn?.includes(sample.model),
        "MiniMax separate live diagnostic and last turn",
      );
      await win.run("click", "btn-expand-harness-minimax");
    }
    await win.run("click", "settings-tab-languages");
    await win.run("clickSelector", ".settings-card .lang-group button:first-child");
    await win.run("click", "settings-tab-harnesses");
    await win.run("click", "btn-expand-harness-acp:mock-author");
    await win.run("click", "btn-run-conformance-acp:mock-author");
    const confState = await win.state(
      s => s.mockAuthorDiagText.includes("/") && s.hasMockAuthorConformanceDetails,
      "Conformance badge shows ratio and expandable checklist details",
    );
    await win.run("click", "settings-back-btn");

    // V-06.3-A / A.1: Verify live Needs You transitions (0 -> 1 -> 0 -> 1 -> 1 -> 0),
    // unified plan card with collapsed raw response, and GUI revision editor + diff
    await win.run("click", "model-picker-trigger");
    await win.run("clickSelector", '[data-testid="provider-tab-acp:mock-author"]');
    await win.run("clickSelector", '[data-testid="model-option-acp:mock-author-default"]');
    if ((await win.run("read")).needsYouCount < 0) await win.run("click", "toggle-left-rail");
    const baselineInbox = await win.state(s => s.needsYouCount >= 0, "Needs You badge visible");
    const baseCount = baselineInbox.needsYouCount;

    await win.run("click", "composer-plan-gate-toggle");
    await win.run("type", { id: "composer-input", value: "Update sample table title" });
    await win.run("click", "composer-send");
    const planProposedState = await win.state(
      s =>
        Array.isArray(s.planApproveTestIds) &&
        s.planApproveTestIds.length > 0 &&
        s.needsYouCount === baseCount + 1 &&
        s.planRawDetailsCount >= 1,
      "GUI Plan Gate proposed unified P1 card and live-incremented Needs You without restart",
    );
    // V-06.3-A.2 P0-2 & P1: Revise P1 in GUI to QA631_BLUE, approve & execute, then verify
    // outgoing Raw Wire session/prompt ACTUALLY contains the revised steps + executionPromptDigest!
    const p1Id = planProposedState.planApproveTestIds[0].replace(/^plan-approve-/, "");
    await win.run("click", `plan-revise-${p1Id}`);
    await win.run("type", { id: `plan-revise-input-${p1Id}`, value: "Use title QA631_BLUE\nVerify column headings" });
    await win.run("click", `plan-revise-save-${p1Id}`);
    await win.state(
      s => s.planRevs.some((r: string) => r.includes("2")) && s.planDiffCount >= 1 && s.needsYouCount === baseCount + 1,
      "GUI revision editor bumped P1 to rev 2 with diff",
    );
    // Closing the renderer must not orphan the host's still-live approved session.
    const before = await hostCall(hostDir, "harness.plan.list", {}, opened.projectId);
    const original = before.plans.find((p: any) => p.planId === p1Id);
    await win.close();
    win = await desktop(profile, sampleDir, tmp, { hostDir, wsUrl: info.wsUrl, token: info.token });
    await win.state(
      s =>
        s.planApproveTestIds.includes(`plan-approve-${p1Id}`) &&
        s.planDiffCount === 1 &&
        s.needsYouCount === baseCount + 1 &&
        s.streamText.includes("QA631_BLUE"),
      "pending rev 2 after renderer restart",
    );
    await win.run("click", `plan-approve-${p1Id}`);
    const planCompletedState = await win.state(
      s =>
        Array.isArray(s.planStatuses) &&
        s.planStatuses.some((st: string) => /completed|выполнен/i.test(st)) &&
        s.needsYouCount === baseCount &&
        s.hasSendButton,
      "GUI Plan Gate executed revised P1 to Completed and live-decremented Needs You back to baseline",
    );
    const planListAfterP1 = await hostCall(hostDir, "harness.plan.list", {}, opened.projectId);
    const executedP1 = (planListAfterP1.plans as any[]).find(pl => pl.planId === p1Id);
    assert.ok(
      executedP1?.executionPromptDigest && /^[a-f0-9]{64}$/.test(executedP1.executionPromptDigest),
      "P1 must persist executionPromptDigest",
    );
    assert.equal(executedP1.approvalScope.sessionId, original.sessionId);
    assert.equal(planListAfterP1.plans.length, before.plans.length);
    assert.equal(planCompletedState.planStatuses.length, 1);
    assert.equal(planCompletedState.streamText.includes("Proposed Plan"), false);
    const wireAfterP1 = await hostCall(
      hostDir,
      "harness.wire.read",
      { sessionId: executedP1.approvalScope?.sessionId || executedP1.sessionId, afterSeq: 0, limit: 200 },
      opened.projectId,
    );
    const prompts = (wireAfterP1.records as any[])
      .filter(r => r.direction === "out" && r.packet?.method === "session/prompt")
      .map(r => r.packet.params.prompt[0].text as string);
    assert.equal(prompts.filter(p => p.includes("[PLAN_GATE:")).length, 1);
    assert.equal(prompts.filter(p => p.includes("[APPROVED_PLAN_EXECUTION]")).length, 1);
    assert.equal(createHash("sha256").update(prompts.at(-1)!).digest("hex"), executedP1.executionPromptDigest);
    const lastExecPrompt =
      (wireAfterP1.records as any[])
        .filter(r => r.direction === "out" && r.packet?.method === "session/prompt")
        .map(r => JSON.stringify(r.packet?.params ?? {}))
        .at(-1) ?? "";
    assert.ok(lastExecPrompt.includes("1. Use title QA631_BLUE"), "E2E outgoing Raw Wire must contain revised step 1");
    assert.ok(
      lastExecPrompt.includes("2. Verify column headings"),
      "E2E outgoing Raw Wire must contain revised step 2",
    );

    // The renderer's per-composer toggle starts off after relaunch.
    await win.run("click", "composer-plan-gate-toggle");
    // Create P2 -> Needs You +1 -> Reject -> baseline
    await win.run("type", { id: "composer-input", value: "Edit report.md to add second result" });
    await win.run("click", "composer-send");
    const p2Proposed = await win.state(
      s =>
        Array.isArray(s.planRejectTestIds) &&
        s.planRejectTestIds.length > 0 &&
        s.needsYouCount === baseCount + 1 &&
        s.hasSendButton,
      "GUI Plan Gate proposed P2 and live-incremented Needs You",
    );
    const p2Id = p2Proposed.planRejectTestIds[0].replace(/^plan-reject-/, "");
    await win.run("click", `plan-reject-${p2Id}`);
    await win.state(
      s => s.planStatuses.some((st: string) => /rejected|отклон/i.test(st)) && s.needsYouCount === baseCount,
      "Rejecting P2 updated status to Rejected and live-decremented Needs You back to baseline",
    );

    record("desktop-cli-reconnect-agreement", {
      cliSequence: cliState.sequence,
      cliAccepted: cliState.accepted,
      desktopSequence: reconnected.sequence,
      threadHistoryRestored: reconnected.streamText.includes("SymPy"),
      reviewerPolicyPersisted: persistedPolicy.reviewerSelectValue === "acp:mock-reviewer",
      settingsTabsVerified: 7,
      rendererRestartSameSession: true,
      harnessLayoutLocales: ["en", "ru"],
      conformanceBreakdown: confState.mockAuthorDiagText,
      guiPlanGateCompleted: planCompletedState.planStatuses,
      liveNeedsYouTransitions: true,
      guiPlanRevisionDiff: true,
      wireVerifiedRevisedSteps: true,
      executionPromptDigest: executedP1.executionPromptDigest.slice(0, 12),
    });

    // 8. The user opens another project while a turn is running, comes back, and then closes the window and opens it again.
    /** The rail closes by itself in a small window. */
    const inRail = async (id: string) => {
      if (!(await win.run("read")).leftRailVisible) await win.run("click", "toggle-left-rail");
      await win.state(s => s.leftRailVisible, "left rail open");
      await win.run("click", id);
    };
    const select = async (projectId: string) => {
      await inRail(`project-select-${projectId}`);
      await win.state(s => s.activeProject === projectId || !s.leftRailVisible, "project selected");
    };
    await win.run("click", "composer-plan-gate-toggle");
    await inRail("btn-new-thread");
    await win.state(s => !s.streamText.includes("QA631_BLUE"), "empty thread");
    const slowPrompt = "[SLOW] Derive the period while I look at another project";
    await win.run("type", { id: "composer-input", value: slowPrompt });
    await win.run("click", "composer-send");
    await win.state(s => s.streamText.includes("tick-5 "), "the answer has begun");
    await select(userOpened.projectId);
    await win.state(s => !s.streamText.includes("tick-"), "chat of the other project");
    const ticksIn = (text: string) => [...text.matchAll(/tick-(\d+)/g)].map(m => Number(m[1]));
    const hostTicks = async (): Promise<number> =>
      ticksIn((await hostCall(hostDir, "harness.events.subscribe", {}, opened.projectId)).runningTurns[0].text).length;
    // After a quick switch the window would have missed nothing.
    const left = await hostTicks();
    const meanwhile = await until(hostTicks, n => n >= left + 10, "the agent goes on while the window is away");
    await select(opened.projectId);
    await win.state(s => {
      const ticks = ticksIn(s.streamText);
      // At its end the turn brings the whole text in any case, a moment before the composer is free again.
      const whole = ticks.length >= meanwhile && ticks.length < 200 && ticks.every((n, i) => n === i + 1);
      return !s.hasSendButton && s.streamText.includes(slowPrompt) && whole;
    }, "the running turn shows the message of the user and all of the answer so far, also what came meanwhile");
    await win.close();
    win = await desktop(profile, sampleDir, tmp, { hostDir, wsUrl: info.wsUrl, token: info.token });
    await win.state(
      s => s.hasSendButton && s.streamText.includes(slowPrompt) && s.streamText.includes("tick-200"),
      "the new window has the message and the whole answer, also if the turn ended without a window",
    );
    const ended = (th: ResearchThread) => th.items.some(it => it.body.includes("tick-200"));
    const saved = await until(
      async (): Promise<ResearchThread[]> => (await hostCall(hostDir, "thread.list", {}, opened.projectId)).threads,
      threads => threads.some(ended),
      "turn saved",
    );
    assert.deepEqual(
      saved.find(ended)?.items.map(it => [it.body, it.status]),
      // Also the text that came while the other project was open, or no window.
      [
        [slowPrompt, undefined],
        [Array.from({ length: 200 }, (_, i) => `tick-${i + 1} `).join(""), "done"],
      ],
    );
    record("project-switch-during-turn", {
      messageKept: true,
      caughtUp: true,
      windowClosed: true,
      answerSavedWhole: true,
    });

    // 9. Closing the last project takes its chat off the screen.
    const stillOpen = (await hostCall(hostDir, "host.projects.list", {})).projects;
    for (const p of stillOpen) if (p.projectId !== opened.projectId) await inRail(`project-close-${p.projectId}`);
    await win.state(
      s => (s.projectRows.length === 1 || !s.leftRailVisible) && s.streamText.includes("tick-200"),
      "only the project on screen is left",
    );
    await inRail(`project-close-${opened.projectId}`);
    const closed = await win.state(
      s => !s.sequence.startsWith("Event") && !s.streamText.includes("tick-") && !s.streamText.includes(slowPrompt),
      "no chat without a project",
    );
    assert.ok(closed.tutorials.length > 0, "the welcome screen");
    record("last-project-closed", { projects: stillOpen.length, tutorials: closed.tutorials.length });
  } finally {
    await win.close();
  }
  failed = false;
} finally {
  try {
    await hostCall(hostDir, "host.shutdown");
  } catch {}
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n");
  removeTestDir(tmp, failed);
}
