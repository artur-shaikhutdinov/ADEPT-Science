import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { Project } from "../packages/storage/src/index.ts";
import { demo } from "../src/science.ts";
import { ensureHost, HostClient, readHostConnectionInfo } from "../apps/server/src/index.ts";
import { cli, desktop, hostCall, relay, removeTestDir, until } from "./desktop-fixture.ts";
import { appendRecord } from "./journal-record.ts";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT V01 проект "));
const archive = path.join(tmp, "baseline.json");
const report = {
  sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  os: os.platform(),
  cases: [] as Record<string, unknown>[],
};
const output = path.resolve("release/v01-decisions.json");
const record = (value: Record<string, unknown>) => {
  report.cases.push(value);
  console.log(JSON.stringify(value));
};

type Screen = Awaited<ReturnType<typeof desktop>>;
type Relay = Awaited<ReturnType<typeof relay>>;

async function scenario(
  name: string,
  run: (s: {
    hostDir: string;
    projectDir: string;
    wire: Relay;
    token: string;
    screen: () => Screen;
    reopen: () => Promise<void>;
    close: () => Promise<void>;
    exited: Promise<any[]> | undefined;
  }) => Promise<void>,
  prepareHostDir?: (hostDir: string) => void,
) {
  const base = fs.mkdtempSync(path.join(tmp, "case-"));
  const hostDir = path.join(base, "host");
  const projectDir = path.join(base, "project");
  const profile = path.join(base, "profile");
  Project.restore(archive, projectDir);

  let exited: Promise<any[]> | undefined;
  if (name === "writer-crash") {
    const worker = spawn(process.execPath, ["test/serve-crash.ts", hostDir, projectDir, "event", "Accepted"], {
      stdio: "inherit",
      windowsHide: true,
    });
    exited = once(worker, "exit");
    await until(
      async () => {
        try {
          return (await hostCall(hostDir, "host.ping")).pid;
        } catch {
          return null;
        }
      },
      pid => pid === worker.pid,
      "crash writer",
    );
  } else {
    prepareHostDir?.(hostDir);
    await ensureHost(hostDir);
  }

  const info = readHostConnectionInfo(hostDir);
  const wire = await relay(hostDir);
  let win: Screen | undefined;
  async function close() {
    if (win) {
      await win.close();
      win = undefined;
    }
  }
  async function reopen() {
    await close();
    const curInfo = readHostConnectionInfo(hostDir);
    win = await desktop(profile, projectDir, base, {
      hostDir,
      wsUrl: wire.wsUrl,
      token: curInfo.token,
    });
  }

  try {
    await reopen();
    const ready = await win!.state(s => s.sequence === "Event 19" && s.canAccept, "review visible");
    // SEC-02 (#49): the renderer runs at adept://app (its IPC bootstrap passed assertTrustedSender, or the review
    // would not be visible), and the host side received exactly that Origin and its own loopback Host.
    assert.equal(ready.pageUrl, "adept://app/index.html");
    assert.equal(ready.pageOrigin, "adept://app");
    assert.equal(ready.desktopBridge, true);
    assert.ok(wire.handshakes.length > 0, "the desktop opened a WebSocket");
    for (const h of wire.handshakes) {
      assert.deepEqual(h, { origin: "adept://app", host: `127.0.0.1:${wire.wsPort}` });
    }
    await run({ hostDir, projectDir, wire, token: info.token, screen: () => win!, reopen, close, exited });
    console.log("PASS " + name);
  } finally {
    await close();
    await wire.close();
    try {
      await hostCall(hostDir, "host.shutdown");
    } catch {}
  }
}

async function race(order: string) {
  await scenario(order, async ({ hostDir, projectDir, wire, token, screen }) => {
    const cliEnv = { ADEPT_IPC_ENDPOINT: wire.ipcEndpoint, ADEPT_HOST_TOKEN: token };
    const h = (await cli(hostDir, projectDir, "inspect", [], cliEnv)).value;
    assert.equal(h.sequence, 19);
    const gates = { ws: Promise.withResolvers<void>(), ipc: Promise.withResolvers<void>() };
    const arrived = new Set<string>();
    let uiID = "";
    wire.hooks.before = async (r, src) => {
      if (r.method === "review.submit") {
        arrived.add(src);
        if (src === "ws") uiID = String((r.params as any).requestId);
        await gates[src].promise;
      }
      return true;
    };
    try {
      await screen().run("accept");
      const rejection = cli(
        hostDir,
        projectDir,
        "reject",
        ["R2", h.target, "R1", "cli-reject", "independent review"],
        cliEnv,
      );
      await until(
        async () => arrived.size,
        n => n === 2,
        "both commands at barrier",
      );
      if (order === "ui-first") {
        gates.ws.resolve();
        await until(
          async () => await hostCall(hostDir, "journal.receipt", { requestId: uiID }, projectDir),
          Boolean,
          "desktop commit",
        );
      } else if (order === "cli-first") {
        gates.ipc.resolve();
        assert.equal((await rejection).status, 0);
      }
      gates.ws.resolve();
      gates.ipc.resolve();
      const cliOutcome = await rejection;
      const uiWon = cliOutcome.status === 1;
      if (order !== "simultaneous") assert.equal(uiWon, order === "ui-first");
      const uiOutcome = await screen().state(
        s =>
          s.sequence === "Event 20" &&
          (uiWon ? s.status.some((t: string) => t.includes("R2 accepted")) : s.alert?.includes("REVIEW_CONFLICT")),
        "desktop outcome",
      );
      if (uiWon) assert.equal(cliOutcome.value.code, "REVIEW_CONFLICT");
      const end = (await cli(hostDir, projectDir, "inspect")).value;
      assert.equal(end.sequence, 20);
      assert.equal(end.accepted, uiWon ? "R2" : "R1");
      const r = end.attempts.find((a: any) => a.id === "R2").receipt;
      assert.equal(r.decision, uiWon ? "Accepted" : "Rejected");
      assert.ok(r.actor);
      assert.equal(uiOutcome.cards, 3);
      assert.equal((await hostCall(hostDir, "journal.subscribe", { afterSequence: 19 }, projectDir)).events.length, 1);
      record({ scenario: order, receipt: r, cli: cliOutcome, desktop: uiWon ? uiOutcome.status : uiOutcome.alert });
    } finally {
      gates.ws.resolve();
      gates.ipc.resolve();
    }
  });
}

async function loss(mode: "before" | "after" | "changed") {
  await scenario("loss-" + mode, async ({ hostDir, projectDir, wire, screen, close, reopen }) => {
    let id = "";
    let sent = 0;
    wire.hooks.before = async (r, src) => {
      if (src === "ws" && r.method === "review.submit") {
        sent++;
        id = String((r.params as any).requestId);
        return mode === "after";
      }
      if (src === "ws" && r.method === "journal.receipt") return false;
      return true;
    };
    wire.hooks.after = async (r, _res, src) => !(src === "ws" && r.method === "review.submit");

    await screen().run("accept");
    await until(
      async () => sent,
      n => n === 1,
      "original send",
    );
    const sequence = mode === "after" ? 20 : 19;
    await until(
      async () => (await cli(hostDir, projectDir, "inspect")).value.sequence,
      n => n === sequence,
      "delivery outcome",
    );
    await close();

    wire.hooks.before = async (r, src) => {
      if (src === "ws" && r.method === "review.submit") {
        assert.equal((r.params as any).requestId, id);
        sent++;
      }
      return true;
    };
    wire.hooks.after = async () => true;

    const state = (await cli(hostDir, projectDir, "inspect")).value;
    if (mode === "changed") {
      assert.equal(
        (await cli(hostDir, projectDir, "reject", ["R2", state.target, "R1", "other-decision", "superseded"])).status,
        0,
      );
    }
    await reopen();
    if (mode === "after") {
      await screen().state(
        s => s.status.some((t: string) => t.includes("R2 accepted")) && !s.pending,
        "recovered receipt",
      );
      assert.equal(sent, 1);
      const original = (await cli(hostDir, projectDir, "receipt", [id])).value;
      assert.deepEqual((await cli(hostDir, projectDir, "accept", ["R2", state.target, "R1", id])).value, original);
    } else {
      await screen().state(s => s.pending?.includes(id), "explicit retry offered");
      assert.equal(sent, 1);
      assert.equal((await cli(hostDir, projectDir, "inspect")).value.sequence, mode === "changed" ? 20 : 19);
      await screen().run("retry");
      await screen().state(
        s =>
          !s.pending &&
          (mode === "changed"
            ? s.alert?.includes("REVIEW_CONFLICT")
            : s.status.some((t: string) => t.includes("R2 accepted"))),
        "retried decision",
      );
      assert.equal(sent, 2);
    }
    const end = (await cli(hostDir, projectDir, "inspect")).value;
    assert.equal(end.sequence, 20);
    assert.equal(end.accepted, mode === "changed" ? "R1" : "R2");
    record({
      scenario: "loss-" + mode,
      requestId: id,
      desktopSends: sent,
      sequence: end.sequence,
      accepted: end.accepted,
    });
  });
}

let failed = true;
try {
  const project = new Project(path.join(tmp, "source"));
  try {
    assert.equal((await demo(project)).sequence, 19);
    project.archive(archive);
  } finally {
    project.close();
  }
  for (const order of ["ui-first", "cli-first", "simultaneous"]) await race(order);
  for (const mode of ["before", "after", "changed"] as const) await loss(mode);

  // FUN-02 (#79): Reject needs a reason, and a confirmed decision waits 10 s in memory before anything is sent.
  await scenario("undo", async ({ hostDir, projectDir, wire, screen }) => {
    let submits = 0;
    wire.hooks.before = async (r, src) => {
      if (src === "ws" && r.method === "review.submit") submits++;
      return true;
    };

    // The sticky "Selected result" bar opens the same confirm step, with the reason required.
    await screen().run("click", "evidence-btn-R2");
    await screen().state(s => s.hasSelectedActions && s.stickyReject === true, "sticky actions for R2");
    await screen().run("click", "selected-reject-R2");
    let s = await screen().state(
      s => s.decisionConfirm === "Rejected" && s.focused === "decision-reason",
      "sticky reject confirm with focus in the reason",
    );
    assert.equal(s.confirmEnabled, false, "Confirm is disabled while the reason is empty");
    await screen().run("type", { id: "decision-reason", value: "   " });
    s = await screen().state(s => s.decisionConfirm === "Rejected", "blank reason typed");
    assert.equal(s.confirmEnabled, false, "a whitespace-only reason is not a reason");
    await screen().run("click", "decision-cancel");
    await screen().state(
      s => s.decisionConfirm === null && s.focused === "selected-reject-R2",
      "cancel returns focus to the sticky Reject",
    );

    // Accept: the preview first, focus on Cancel, then a hold that can be undone. Nothing reaches the outbox.
    await screen().run("click", "review-accept-R2");
    await screen().state(
      s => s.decisionConfirm === "Accepted" && Boolean(s.acceptPreview) && s.focused === "decision-cancel",
      "accept confirm starts on Cancel",
    );
    s = await screen().run("acceptHold");
    assert.match(s.decisionHold, /R2 will be accepted in \d+ s/);
    assert.equal(s.pending, null, "no outbox entry during the hold");
    assert.equal(s.canAccept, false, "no other decision while one is held");
    assert.equal(s.stickyAccept, false);
    assert.equal(s.stickyReject, false);
    s = await screen().state(
      s => s.holdAnnounce.includes("R2 will be accepted and published in 10 s") && s.focused === "decision-hold-undo",
      "the hold is announced once and Undo has focus",
    );
    // Closing the right rail during the hold must not hide Undo while the timer runs.
    await screen().run("click", "toggle-right-rail");
    s = await screen().state(s => !s.rightRailVisible, "right rail closed during the hold");
    assert.ok(s.decisionHold, "the Undo bar stays visible with the rail closed");
    await screen().run("click", "decision-hold-undo");
    await screen().state(s => s.decisionHold === null, "accept undone");
    await screen().run("click", "toggle-right-rail");
    await screen().state(s => s.rightRailVisible && s.canAccept, "right rail back");

    const reason = "sampling interval too coarse";
    s = await screen().run("rejectHold", { reason });
    assert.match(s.decisionHold, /R2 will be rejected in \d+ s/);
    assert.equal(s.pending, null, "no outbox entry during the hold");
    await screen().run("click", "decision-hold-undo");
    await screen().state(
      s => s.decisionHold === null && s.canAccept && s.focused === "review-reject-R2",
      "decision undone and focus back on Reject",
    );
    // In a narrow window the inspector covers the canvas. Escape takes the decision back and leaves the panel open (#206).
    // Entering narrow layout closes both rails in a React layout effect after the native resize.
    const wasWide = (await screen().run("read")).viewportWidth >= 1000;
    await screen().run("resizeSettled", [900, 740]);
    const narrow = await screen().state(
      s => s.viewportWidth < 1000 && (!wasWide || !s.rightRailVisible),
      "narrow layout applied",
    );
    if (!narrow.rightRailVisible) await screen().run("click", "toggle-right-rail");
    await screen().state(s => s.rightRailOverlay && s.canAccept, "the inspector as an overlay");
    await screen().run("acceptHold");
    await screen().state(s => s.focused === "decision-hold-undo", "Undo has focus over the panel");
    await screen().run("sendKey", "Escape");
    s = await screen().state(s => s.decisionHold === null, "Escape undoes the decision");
    assert.equal(s.rightRailVisible, true, "the panel stays");
    // Once the user has gone on to something else, Escape is for that.
    await screen().run("acceptHold");
    await screen().state(s => s.focused === "decision-hold-undo", "held again");
    await screen().run("focus", "attempt-filter-input");
    await screen().run("sendKey", "Escape");
    s = await screen().state(s => !s.rightRailVisible, "Escape closes the panel");
    assert.ok(s.decisionHold, "the decision is still held");
    await screen().run("click", "decision-hold-undo");
    await screen().run("resizeSettled", [1440, 900]);
    await screen().state(
      s => s.viewportWidth >= 1000 && s.rightRailVisible && !s.rightRailOverlay && s.canAccept,
      "the wide window again",
    );
    // Past the end of all holds, nothing was sent and the journal did not move.
    await new Promise(resolve => setTimeout(resolve, 11_000));
    assert.equal(submits, 0, "Undo sends nothing");
    assert.equal((await cli(hostDir, projectDir, "inspect")).value.sequence, 19);
    assert.equal((await screen().run("read")).sequence, "Event 19");

    const done = await screen().run("reject", { reason });
    assert.equal(done.decisionHold, null);
    const end = await screen().state(
      s => s.sequence === "Event 20" && Boolean(s.receiptR2?.includes(reason)),
      "rejection committed with its reason",
    );
    assert.equal(submits, 1);
    const r = (await cli(hostDir, projectDir, "inspect")).value.attempts.find((a: any) => a.id === "R2").receipt;
    assert.equal(r.decision, "Rejected");
    assert.equal(r.reason, reason);
    assert.ok(r.at && Number.isFinite(Date.parse(r.at)), "the receipt records when");
    // Who, when and why on the card: "R2 rejected by <actor> at <time> · event 20 · Reason: <reason>".
    assert.ok(end.receiptR2.includes(`by ${r.actor} at `), end.receiptR2);
    assert.ok(end.receiptR2.includes(String(new Date(r.at).getFullYear())), end.receiptR2);
    assert.ok(end.receiptR2.includes(`Reason: ${reason}`), end.receiptR2);
    record({ scenario: "undo", sends: submits, card: end.receiptR2, receipt: r });
  });

  // #110: a candidate whose decision was withdrawn outside the window is decided in the window again.
  await scenario("withdrawn", async ({ hostDir, projectDir, screen }) => {
    const { target } = (await cli(hostDir, projectDir, "inspect")).value;
    const rejection = await cli(hostDir, projectDir, "reject", ["R2", target, "R1", "first", "wrong file"]);
    await screen().state(s => s.sequence === "Event 20" && !s.canAccept, "R2 rejected outside the window");
    const { eventId } = rejection.value;
    const withdrawal = ["R2", target, "R1", "withdraw", eventId, "it was the right file"];
    assert.equal((await cli(hostDir, projectDir, "withdraw", withdrawal)).status, 0);
    await screen().state(s => s.sequence === "Event 21" && s.canAccept, "R2 can be decided again");
    await screen().run("accept");
    await screen().state(s => s.status.some((t: string) => t.includes("R2 accepted")), "R2 accepted in the window");
    const { accepted, attempts } = (await cli(hostDir, projectDir, "inspect")).value;
    assert.equal(accepted, "R2");
    const decisions = attempts.find((a: any) => a.id === "R2").decisionHistory.map((h: any) => h.decision);
    assert.deepEqual(decisions, ["Rejected", "Withdrawn", "Accepted"]);
    record({ scenario: "withdrawn", decisions });
  });

  // #110: the user withdraws decisions in the window, also when the request or its answer is lost, or another client is first.
  await scenario("withdraw", async ({ hostDir, projectDir, wire, screen, close, reopen }) => {
    const inspect = async () => (await cli(hostDir, projectDir, "inspect")).value;
    const { projectId, target } = await inspect();
    const rpc = (method: string, params: Record<string, unknown>) =>
      hostCall(hostDir, method, { requestId: method, ...params }, projectId);
    // Two results for the inputs as they are now. R3 is published, and a document shows it.
    await rpc("science.oscillator.run", { attemptId: "R3", stiffnessNm: 9 });
    assert.equal((await cli(hostDir, projectDir, "accept", ["R3", target, "R1", "publish-R3"])).status, 0);
    const document = { title: "Period of the pendulum", text: "Period ", language: "en" };
    await rpc("manuscript.document.create", { manuscriptId: "paper", expectedRevision: 0, document });
    const { revision, baseDigest } = await rpc("manuscript.document.get", { manuscriptId: "paper" });
    const binding = { key: "period", attemptId: "R3", artifactId: "period" };
    await rpc("manuscript.bind", { manuscriptId: "paper", expectedRevision: revision, baseDigest, binding });
    const paper = async () =>
      (await rpc("graph.snapshot", {})).nodes.findLast((n: any) => n.kind === "manuscript_fragment").freshness;
    assert.equal(await paper(), "current");
    const start = (await inspect()).sequence;

    /** The requests of the window, and what becomes of the next one. */
    const sent: { requestId: string; withdrawnEventId: string }[] = [];
    let fate: "arrives" | "is lost" | "answer is lost" = "arrives";
    let first: (() => Promise<unknown>) | null = null;
    wire.hooks.before = async (r, src) => {
      // This window must not learn it by asking for the receipt: that is for the next one.
      if (src === "ws" && r.method === "journal.receipt") return fate !== "answer is lost";
      if (src !== "ws" || r.method !== "review.withdraw") return true;
      sent.push(r.params as (typeof sent)[number]);
      await first?.();
      return fate !== "is lost";
    };
    wire.hooks.after = async (r, _res, src) =>
      !(src === "ws" && r.method === "review.withdraw" && fate === "answer is lost");
    const type = (value: string) => screen().run("type", { id: "decision-reason", value });

    // In a narrow window, with the keyboard: the button opens the question on Cancel, and Escape goes back.
    const narrow = async () => {
      const { viewportWidth, rightRailVisible } = await screen().run("setContentSize", [1024, 740]);
      assert.ok(viewportWidth <= 1024);
      if (!rightRailVisible) await screen().run("click", "toggle-right-rail");
    };
    await narrow();
    const buttons = ["withdraw-R3", "accept-R2", "reject-R2"];
    await screen().state(
      s => s.sequence === `Event ${start}` && buttons.every(b => s.decisionButtons.includes(b)),
      "R3 can be withdrawn",
    );
    await screen().run("focus", "review-withdraw-R3");
    await screen().run("sendKey", "Space");
    const asked = (candidate: string) =>
      screen().state(
        s =>
          s.decisionConfirm === "Withdrawn" && s.focused === "decision-cancel" && s.withdrawImpact.includes(candidate),
        "the question starts on Cancel",
      );
    let s = await asked("R3");
    assert.match(s.withdrawImpact, /oscillator\.period is left without an accepted result/);
    assert.match(s.withdrawImpact, /Period of the pendulum/);
    assert.equal(s.confirmFits, true, "nothing is cut off");
    assert.equal(s.confirmEnabled, false, "a reason is required");
    await screen().run("sendKey", "Escape");
    await screen().state(s => !s.decisionConfirm && s.focused === "review-withdraw-R3", "back on the button");
    assert.deepEqual([...sent], []);

    // The request never arrives. After a restart of the window it is offered again, and is the same one.
    await screen().run("click", "review-withdraw-R3");
    await asked("R3");
    await type("  ");
    assert.equal((await screen().run("read")).confirmEnabled, false, "blanks are not a reason");
    await type("wrong solver version");
    fate = "is lost";
    await screen().run("click", "decision-confirm-submit");
    await until(
      async () => sent.length,
      n => n === 1,
      "sent at once",
    );
    s = await screen().run("read");
    assert.deepEqual([s.decisionHold, s.focused], [null, "attempt-card-R3"]);
    assert.deepEqual(s.decisionButtons, [], "nothing else is decided meanwhile");
    await close();
    assert.equal((await inspect()).sequence, start);
    fate = "arrives";
    await reopen();
    await narrow();
    const { requestId } = sent[0]!;
    s = await screen().state(s => s.pending?.includes(requestId), "the withdrawal waits");
    assert.match(s.pending, /No receipt for the withdrawal of the decision on R3/);
    assert.equal(sent.length, 1, "it is not sent by itself");
    await screen().run("retry");
    s = await screen().state(
      s => !s.pending && s.withdrawnBadges.includes("R3") && s.decisionButtons.includes("accept-R3"),
      "R3 withdrawn",
    );
    assert.ok(
      s.status.some((t: string) => t.startsWith("Decision on R3 withdrawn by ")),
      JSON.stringify(s.status),
    );
    assert.equal(s.decisionHistory.R3.length, 2);
    assert.match(s.decisionHistory.R3[0], /^R3 accepted by /);
    assert.match(s.decisionHistory.R3[1], /^Decision on R3 withdrawn by .+ · Reason: wrong solver version$/);
    assert.deepEqual([sent.length, sent[1]!.requestId], [2, requestId]);
    let now = await inspect();
    assert.deepEqual([now.sequence, now.accepted, await paper()], [start + 1, null, "stale"]);

    // The host has it, but its answer is lost: nothing is sent again.
    await screen().run("reject", { reason: "wrong file" });
    await screen().state(s => s.decisionButtons.includes("withdraw-R2"), "R2 rejected");
    await screen().run("click", "review-withdraw-R2");
    s = await asked("R2");
    assert.doesNotMatch(s.withdrawImpact, /oscillator\.period/, "a rejection published nothing");
    assert.match(s.withdrawImpact, /Reason: wrong file/);
    await type("it was the right file");
    fate = "answer is lost";
    await screen().run("click", "decision-confirm-submit");
    await until(
      async () => (await inspect()).sequence,
      n => n === start + 3,
      "withdrawal of R2 committed",
    );
    await close();
    fate = "arrives";
    await reopen();
    await narrow();
    await screen().state(
      s =>
        !s.pending &&
        s.withdrawnBadges.includes("R2") &&
        s.status.some((t: string) => t.startsWith("Decision on R2 withdrawn by ")),
      "its receipt was asked for",
    );
    assert.equal(sent.length, 3);

    // R3 is accepted again, R2 replaces it, and R3 is accepted once more although it was never withdrawn since.
    const accept = async (candidate: string) => {
      await screen().state(s => s.decisionButtons.includes("accept-" + candidate), candidate + " can be accepted");
      await screen().run("click", "review-accept-" + candidate);
      await screen().state(s => s.decisionConfirm === "Accepted" && s.confirmEnabled, "accept confirm");
      await screen().run("click", "decision-confirm-submit");
      await screen().state(s => s.decisionHold, "hold");
      await screen().run("click", "decision-hold-send-now");
      await screen().state(s => s.decisionButtons.includes("withdraw-" + candidate), candidate + " accepted");
      assert.equal((await inspect()).accepted, candidate);
    };
    await accept("R3");
    await accept("R2");
    s = await screen().run("read");
    assert.deepEqual(
      s.decisionButtons.filter((b: string) => b.endsWith("-R3")),
      ["accept-R3"],
    );
    await accept("R3");

    // In Russian. Another client withdraws the same decision first: the window says so, and nothing is withdrawn twice.
    if (!(await screen().run("read")).leftRailVisible) await screen().run("click", "toggle-left-rail");
    await screen().state(s => s.leftRailVisible, "left rail open");
    await screen().run("click", "btn-open-settings");
    await screen().run("click", "settings-tab-languages");
    await screen().run("clickSelector", ".settings-card .lang-group button:nth-child(2)");
    await screen().run("sendKey", "Escape");
    await screen().state(s => !s.settingsOpen, "settings closed");
    await narrow();
    await screen().run("click", "review-withdraw-R3");
    s = await asked("R3");
    assert.match(s.withdrawImpact, /Привязка oscillator\.period останется без принятого результата/);
    assert.equal(s.confirmFits, true, "nothing is cut off in Russian");
    await type("второй раз");
    now = await inspect();
    const { eventId } = now.attempts.find((a: any) => a.id === "R3").receipt;
    first = () => cli(hostDir, projectDir, "withdraw", ["R3", target, "R3", "cli-withdraw", eventId, "first"]);
    await screen().run("click", "decision-confirm-submit");
    s = await screen().state(s => s.conflictBanner && !s.pending, "the conflict is shown");
    assert.match(s.conflictBanner, /Отзыв решения по R3 конфликтует/);
    assert.match(s.alert, /REVIEW_CONFLICT/);
    assert.equal(sent.at(-1)!.withdrawnEventId, eventId);
    const end = await inspect();
    assert.deepEqual([end.sequence, end.accepted], [now.sequence + 1, null]);
    const history = end.attempts.find((a: any) => a.id === "R3").decisionHistory;
    assert.deepEqual(
      history.map((h: any) => h.decision),
      ["Accepted", "Withdrawn", "Accepted", "Accepted", "Withdrawn"],
    );
    record({ scenario: "withdraw", sends: sent.length, history });
  });

  // FUN-02: switching project during the hold drops the decision at once, even if the switch itself is slow.
  await scenario("switch", async ({ hostDir, projectDir, wire, screen, reopen }) => {
    const other = path.join(path.dirname(projectDir), "other");
    // A second, empty project (a restored copy of the archive would share the project ID).
    new Project(other).close();
    const opened = await hostCall(hostDir, "host.projects.open", { root: other });
    // The review is visible before the project has finished loading. Hold the reply to its last subscription until the
    // switch, so the switch always comes during the load: the streams opened by then, and the late one, must all end.
    const streams = new Set<string>();
    const switched = Promise.withResolvers<void>();
    wire.hooks.after = async (r, res, src) => {
      if (!res.ok || src !== "ws" || r.meta?.projectId === opened.projectId) return true;
      if (["journal.subscribe", "harness.events.subscribe", "harness.wire.subscribe"].includes(r.method)) {
        streams.add(String((res.result as any).streamId));
        if (r.method === "harness.wire.subscribe") await switched.promise;
      }
      return true;
    };
    await reopen();
    let s = await screen().state(s => s.sequence === "Event 19" && s.canAccept, "review visible");
    if (!s.leftRailVisible) await screen().run("click", "toggle-left-rail");
    await screen().state(s => s.leftRailVisible, "left rail open");

    let submits = 0;
    const unsubscribed = new Set<string>();
    wire.hooks.before = async (r, src) => {
      if (src === "ws" && r.method === "review.submit") submits++;
      // Hold the switch past the end of the 10 s hold: the timer must not fire for the old project meanwhile.
      if (src === "ws" && r.method === "journal.unsubscribe") {
        unsubscribed.add(String((r.params as any).streamId));
        await new Promise(resolve => setTimeout(resolve, 11_000));
      }
      return true;
    };
    await screen().run("rejectHold", { reason: "wrong input revision" });
    await screen().run("click", `project-select-${opened.projectId}`);
    s = await screen().state(
      s => s.decisionHold === null && s.status.some((t: string) => t.includes("not sent because you switched project")),
      "held decision dropped with a notice",
    );
    switched.resolve();
    await new Promise(resolve => setTimeout(resolve, 12_000));
    assert.equal(streams.size, 3);
    assert.deepEqual(unsubscribed, streams, "the switch went through the delayed unsubscribe of every stream");
    assert.equal(submits, 0, "nothing was sent for the old project");
    const a = (await cli(hostDir, projectDir, "inspect")).value;
    assert.equal(a.sequence, 19);
    assert.equal(a.attempts.find((x: any) => x.id === "R2").review, "pending");

    // A state reply that arrives after a switch belongs to the project that was left, and must not be shown in this one.
    const main = a.projectId;
    const showRail = async () => {
      if (!(await screen().run("read")).leftRailVisible) await screen().run("click", "toggle-left-rail");
      await screen().state(x => x.leftRailVisible, "left rail open");
    };
    // The active project is read from the left rail, which a narrow window closes when a project is selected.
    const shown = async (id: string, sequence: string) => {
      await showRail();
      await screen().state(x => x.activeProject === id && x.sequence === sequence, sequence + " shown");
    };
    wire.hooks.before = async () => true;
    let asked = false;
    const left = Promise.withResolvers<void>();
    wire.hooks.after = async (r, _res, src) => {
      if (src === "ws" && r.method === "project.inspect" && r.meta?.projectId === main) {
        asked = true;
        await left.promise;
      }
      return true;
    };
    await showRail();
    await screen().run("click", `project-select-${main}`);
    await until(async () => asked, Boolean, "state of the first project requested");
    await showRail();
    await screen().run("click", `project-select-${opened.projectId}`);
    await shown(opened.projectId, "Event 0");
    left.resolve();
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal((await screen().run("read")).sequence, "Event 0", "the late reply of the first project is not shown");
    record({ scenario: "switch", sends: submits, notice: s.status });
  });

  // FUN-02: closing the last open project during the hold dismisses the bar at once, and nothing is sent.
  await scenario("close-during-hold", async ({ hostDir, projectDir, wire, screen }) => {
    const { projects } = await hostCall(hostDir, "host.projects.list", {});
    assert.equal(projects.length, 1, "the review project is the only open one");
    let submits = 0;
    wire.hooks.before = async (r, src) => {
      if (src === "ws" && r.method === "review.submit") submits++;
      return true;
    };
    if (!(await screen().run("read")).leftRailVisible) await screen().run("click", "toggle-left-rail");
    await screen().state(s => s.leftRailVisible, "left rail open");
    await screen().run("rejectHold", { reason: "closing the project" });
    const heldAt = Date.now();
    await screen().run("click", `project-close-${projects[0].projectId}`);
    const s = await screen().state(
      s => s.decisionHold === null && s.status.some((t: string) => t.includes("its project is no longer open")),
      "held decision dropped when its project closes",
    );
    assert.ok(Date.now() - heldAt < 9_000, "the bar goes away before the hold would have ended");
    await new Promise(resolve => setTimeout(resolve, 11_000));
    assert.equal(submits, 0, "nothing was sent for the closed project");
    assert.equal((await cli(hostDir, projectDir, "inspect")).value.sequence, 19);
    record({ scenario: "close-during-hold", sends: submits, notice: s.status });
  });

  // FUN-02: an outbox entry left by an older build (Rejected, no reason) is refused on retry and cleared with an alert.
  await scenario("legacy-outbox", async ({ hostDir, projectDir, wire, screen }) => {
    const h = (await cli(hostDir, projectDir, "inspect")).value;
    const requestId = "legacy-reject-R2";
    let submits = 0;
    wire.hooks.before = async (r, src) => {
      if (src === "ws" && r.method === "review.submit") submits++;
      return true;
    };
    await screen().run("seedOutbox", {
      projectId: h.projectId,
      requestId,
      bindingId: h.bindingId,
      candidate: "R2",
      decision: "Rejected",
      expectedAccepted: h.accepted,
      expectedTarget: h.target,
      createdAt: new Date().toISOString(),
    });
    let s = await screen().state(s => Boolean(s.pending?.includes(requestId)), "legacy entry pending");
    assert.equal(s.canAccept, false, "decisions wait while the outbox is not empty");
    await screen().run("retry");
    s = await screen().state(
      s => !s.pending && Boolean(s.alert?.includes("because it has no reason")),
      "legacy entry cleared with an alert",
    );
    assert.equal(submits, 1);
    assert.equal(s.canAccept, true, "decisions are possible again");
    assert.equal((await cli(hostDir, projectDir, "inspect")).value.sequence, 19);
    assert.equal((await cli(hostDir, projectDir, "receipt", [requestId])).value, null);
    record({ scenario: "legacy-outbox", sends: submits, alert: s.alert });
  });

  // Settings say why the host does not use host-config.json, in both languages and also in a 1024 px window.
  const notUsed = [
    {
      name: "config-moved-aside",
      put: (file: string) => fs.writeFileSync(file, '{"token":"sk-in-config"'),
      en: /was invalid.*safe default.*host-config\.json\.invalid-\d{4}-/,
      ru: /некорректным.*безопасными.*host-config\.json\.invalid-\d{4}-/,
    },
    {
      name: "config-unreadable",
      put: (file: string) => fs.mkdirSync(file),
      en: /host-config\.json could not be read \(EISDIR\).*safe default.*not saved/,
      ru: /Не удалось прочитать.*host-config\.json \(EISDIR\).*безопасные.*не сохраняются/,
    },
  ];
  for (const { name, put, en, ru } of notUsed) {
    await scenario(
      name,
      async ({ screen }) => {
        const layout = await screen().run("setContentSize", [1024, 740]);
        assert.ok(layout.viewportWidth <= 1024, "a small window");
        if (!layout.leftRailVisible) await screen().run("click", "toggle-left-rail");
        await screen().state(s => s.leftRailVisible, "left rail open");
        await screen().run("click", "btn-open-settings");
        const shown = async (text: RegExp) => {
          const { configProblem } = await screen().state(s => text.test(s.configProblem?.text ?? ""), String(text));
          assert.deepEqual({ ...configProblem, text: "" }, { text: "", role: "status", visible: true, fits: true });
          assert.doesNotMatch(configProblem.text, /sk-in-config/);
          return configProblem.text;
        };
        const texts = [await shown(en)];
        await screen().run("click", "settings-tab-languages");
        await screen().run("clickSelector", ".settings-card .lang-group button:nth-child(2)");
        texts.push(await shown(ru));
        record({ scenario: name, texts });
      },
      hostDir => {
        fs.mkdirSync(hostDir, { recursive: true });
        put(path.join(hostDir, "host-config.json"));
      },
    );
  }

  // #111: an approval that waits is visible outside the window: in its title, and in an OS notification when the window
  // is not in front. A click opens the chat of that approval; on Windows its buttons decide, by the same way as the
  // buttons in the window. The turns come from another client.
  await scenario("approval-outside-window", async ({ hostDir, projectDir, wire, screen, reopen }) => {
    const main = (await hostCall(hostDir, "host.projects.open", { root: projectDir })).projectId as string;
    const root = path.join(path.dirname(projectDir), "pendulum");
    const other = (await hostCall(hostDir, "host.projects.open", { root })).projectId as string;
    const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
    try {
      const agent = path.resolve("packages/harness-conformance/src/mock-acp-agent.ts");
      const profile = { id: "acp:mock", name: "Mock ACP", executable: process.execPath, arguments: [agent] };
      await client.request("harness.profile.register", { profile: { ...profile, envRefs: [], tier: "tier-1" } });
      const chat = async (projectId: string) => {
        const thread = await client.request("thread.create", { title: "Approval" }, { projectId });
        await client.request("thread.create", { title: "Newer" }, { projectId });
        const session = await client.request(
          "harness.session.start",
          { profileId: "acp:mock", permissionMode: "supervised", allowUnverifiedAuth: true },
          { projectId },
        );
        const pending = async () => {
          const { approvals } = await client.request("harness.approval.list", {}, { projectId });
          return approvals.filter(a => !a.decision).map(a => a.approvalId);
        };
        return {
          threadId: thread.threadId as string,
          pending,
          async history() {
            return (await client.request("harness.approval.list", {}, { projectId })).approvals;
          },
          /** Without a kind the agent of the suite says "edit". */
          async ask(title?: string, kind?: string) {
            await client.request(
              "harness.turn.send",
              {
                sessionId: session.sessionId,
                threadId: thread.threadId,
                prompt: "[APPROVAL]" + (kind ? `[KIND=${kind}]` : "") + (title ? "[TITLE]" + title : ""),
                awaitCompletion: false,
              },
              { projectId },
            );
            return (await until(pending, list => list.length === 1, "approval requested"))[0]!;
          },
          async decide(approvalId: string) {
            await client.request("harness.approval.decide", { approvalId, decision: "deny" }, { projectId });
            await screen().state(s => s.title === "ADEPT Science", "title without a number");
          },
        };
      };
      const here = await chat(main);
      const there = await chat(other);
      /** The notifications so far, after the time in which a new one would have come. */
      const settled = async () => {
        await new Promise(resolve => setTimeout(resolve, 1500));
        return await screen().run("notices");
      };
      const titled = () => screen().state(s => s.title === "(1) ADEPT Science", "title with the number");
      const texts: unknown[] = [];
      const TOOL = "Write verification artifact";
      /** What a notification says on this system. */
      const expected = (project: string, ru = false) => {
        const title = ru ? "Агент просит вашего одобрения" : "The agent asks for your approval";
        const request = ru ? "Запрос" : "Request";
        const summary = `“[Plan Gate] ${TOOL}”`;
        const kind = ru ? "Тип, по словам агента: изменение файлов" : "Type, as the agent states it: file change";
        if (process.platform === "win32") {
          return {
            text: [title, `${project} · supervised`, request, summary, kind],
            buttons: ru ? ["Один раз", "На сессию", "Отклонить"] : ["Allow once", "Allow session", "Deny"],
          };
        }
        const details = `${project} · supervised\n${kind}\n${request}: ${summary}`;
        const brief = `${project}: ${ru ? "изменить файлы" : "change files"}`;
        return { text: [title, process.platform === "darwin" ? details : brief], buttons: [] };
      };

      // In front: only the title, also for an approval of a project that is not on screen.
      await screen().run("windowFocus", true);
      let id = "";
      // Earlier decisions fill the chat, so that the next approval is below them.
      for (let i = 0; i < 6; i++) {
        id = await there.ask();
        await titled();
        await there.decide(id);
      }
      id = await there.ask();
      await titled();
      assert.deepEqual(await settled(), { notices: [], gone: [], minimized: false, title: "(1) ADEPT Science" });
      // It is not made up for later either, and not after a reconnect or a restart of the window.
      await screen().run("windowFocus", false);
      const before = wire.handshakes.length;
      wire.dropClients();
      await until(
        async () => wire.handshakes.length,
        n => n > before,
        "reconnected",
      );
      assert.deepEqual((await settled()).notices, []);
      await reopen();
      await screen().run("windowFocus", false);
      await titled();
      assert.deepEqual((await settled()).notices, []);
      await there.decide(id);

      // Minimized: one notification. The click opens that project and its thread.
      await screen().run("minimize");
      id = await there.ask();
      await titled();
      let seen = await settled();
      texts.push(...seen.notices);
      assert.deepEqual(seen.notices, [expected("pendulum")]);
      await screen().run("clickNotice");
      let s = await screen().state(
        s => s.inlineApprovalIds.length === 1 && s.inlineApprovalOnScreen,
        "approval of the other project on screen",
      );
      assert.deepEqual(s.inlineApprovalIds, [id]);
      const onScreen = async (projectId: string, threadId: string) => {
        if (!(await screen().run("read")).leftRailVisible) await screen().run("click", "toggle-left-rail");
        await screen().state(
          s => s.activeProject === projectId && s.activeThread === threadId,
          "its project and thread",
        );
      };
      await onScreen(other, there.threadId);
      seen = await screen().run("notices");
      assert.equal(seen.minimized, false);
      assert.deepEqual(await there.pending(), [id], "the click decided nothing");
      await there.decide(id);

      // In Russian, from the settings, with a result over the chat of the project.
      await onScreen(other, there.threadId);
      await screen().run("click", `project-select-${main}`);
      await screen().state(s => s.sequence.startsWith("Event ") && s.cards === 3, "first project");
      await screen().run("click", "open-center-R2");
      await screen().state(s => s.tabCount === 1 && !s.chatActive, "result over the chat");
      if (!(await screen().run("read")).leftRailVisible) await screen().run("click", "toggle-left-rail");
      await screen().state(s => s.leftRailVisible, "left rail open");
      await screen().run("click", "btn-open-settings");
      await screen().run("click", "settings-tab-languages");
      await screen().run("clickSelector", ".settings-card .lang-group button:nth-child(2)");
      id = await here.ask();
      await titled();
      seen = await settled();
      texts.push(...seen.notices.slice(1));
      assert.deepEqual(seen.notices.slice(1), [expected("project", true)]);
      await screen().run("clickNotice");
      s = await screen().state(
        s => !s.settingsOpen && s.chatActive && s.inlineApprovalIds.length === 1 && s.inlineApprovalOnScreen,
        "approval of the first project on screen",
      );
      assert.deepEqual(s.inlineApprovalIds, [id]);
      await onScreen(main, here.threadId);
      await here.decide(id);
      assert.equal((await settled()).notices.length, 2);

      // Decided in the window or by another client: the notification goes. The window is not in front here.
      id = await here.ask();
      assert.deepEqual((await settled()).gone.slice(2), [false]);
      await here.decide(id);
      assert.deepEqual((await settled()).gone.slice(2), [true]);

      // On a locked screen stands no content, and it comes back with the unlocking.
      await screen().run("lockScreen", true);
      id = await here.ask();
      seen = await settled();
      assert.deepEqual(seen.notices[3]!.buttons, []);
      assert.deepEqual(seen.notices[3]!.text.filter(Boolean), ["Агент просит вашего одобрения"]);
      await screen().run("lockScreen", false);
      seen = await settled();
      assert.deepEqual(seen.notices.slice(4), [expected("project", true)]);
      assert.deepEqual(seen.gone.slice(3), [true, false]);

      if (process.platform === "win32") {
        const last = async () => {
          const { notices, gone } = await settled();
          texts.push(notices.at(-1));
          assert.equal(gone.at(-1), false);
          return notices.at(-1)!;
        };
        const decided = async (approvalId: string) => {
          await screen().state(s => s.title === "ADEPT Science", "decided");
          const { decision, reason } = (await here.history()).find(a => a.approvalId === approvalId)!;
          return { decision, reason };
        };
        await screen().run("minimize");
        await screen().run("pressNotice", ["Один раз", ""]);
        assert.deepEqual(await decided(id), { decision: "allow-once", reason: undefined });
        id = await here.ask();
        await last();
        await screen().run("pressNotice", ["Отклонить", " не этот датчик "]);
        assert.deepEqual(await decided(id), { decision: "deny", reason: "не этот датчик" });
        assert.equal((await settled()).minimized, true, "a decision does not bring the window");

        // Nobody may allow what does not fit.
        id = await here.ask(
          "python fit.py " + "--input data/run-17/readings.csv ".repeat(20) + "&& rm -rf results",
          "execute",
        );
        const long = await last();
        assert.deepEqual(long.buttons, ["Открыть", "Отклонить"]);
        assert.equal(long.text[2], "Запрос (показан не полностью)");
        assert.match(long.text[3]!, /^“.*”…$/);
        assert.doesNotMatch(long.text[3]!, /rm -rf/);
        assert.deepEqual(long.text.slice(4), ["Тип, по словам агента: команда"]);

        // The connection breaks under the decision: nothing is decided, and the window comes and says so.
        wire.hooks.before = async (r, src) => !(src === "ws" && r.method === "harness.approval.decide");
        await screen().run("pressNotice", ["Отклонить", ""]);
        await until(
          () => screen().run("notices"),
          s => !s.minimized,
          "the window comes",
        );
        wire.hooks.before = async () => true;
        await screen().state(s => !!s.alert && s.connection === "Подключено", "the error is shown");
        assert.deepEqual(await here.pending(), [id]);
        await here.decide(id);
      } else {
        await here.decide(id);
      }

      // Turned off in the settings, by keyboard: what is shown goes, the number in the title stays, and a new request
      // is not told, also not after turning the notifications on again or after a restart of the window.
      const SWITCH = "settings-approval-notices";
      const toggle = async (on: boolean) => {
        if (!(await screen().run("read")).leftRailVisible) await screen().run("click", "toggle-left-rail");
        await screen().run("click", "btn-open-settings");
        await screen().run("click", "settings-tab-appearance");
        await screen().run("focus", SWITCH);
        await screen().run("sendKey", "Space");
        await screen().state(
          s => s.noticeSwitch === `Уведомления о запросах на одобрение: ${on}`,
          `notifications ${on ? "on" : "off"}`,
        );
        await screen().run("sendKey", "Escape");
        await screen().state(s => !s.settingsOpen, "settings closed");
      };
      await screen().run("windowFocus", false);
      let count = (await settled()).notices.length;
      id = await here.ask();
      seen = await settled();
      assert.deepEqual([seen.notices.length, seen.gone.at(-1)], [count + 1, false]);
      await toggle(false);
      seen = await settled();
      assert.deepEqual([seen.gone.at(-1), seen.title], [true, "(1) ADEPT Science"]);
      await here.decide(id);
      await reopen();
      await screen().run("windowFocus", false);
      count = (await settled()).notices.length;
      id = await here.ask();
      await titled();
      await toggle(true);
      assert.equal((await settled()).notices.length, count, "an old request is not told");
      await here.decide(id);
      id = await here.ask();
      assert.equal((await settled()).notices.length, count + 1);
      await here.decide(id);
      record({ scenario: "approval-outside-window", notices: texts });
    } finally {
      client.close();
    }
  });

  await scenario("writer-crash", async ({ hostDir, projectDir, screen, exited, reopen }) => {
    await screen().run("accept");
    assert.equal((await exited!)[0], 73);
    const index = new DatabaseSync(path.join(projectDir, ".adept", "index.sqlite"), { readOnly: true });
    try {
      assert.equal(index.prepare("SELECT sequence FROM projection").get()?.sequence, 19);
    } finally {
      index.close();
    }
    const segPath = path.join(projectDir, ".adept", "events", "seg-000001.ndjson");
    assert.ok(fs.existsSync(segPath));
    assert.equal(fs.readFileSync(segPath, "utf8").trimEnd().split("\n").length, 20);

    await ensureHost(hostDir);
    const h = (await cli(hostDir, projectDir, "inspect")).value;
    const r = h.attempts.find((a: any) => a.id === "R2").receipt;
    assert.equal(h.sequence, 20);
    assert.equal(h.accepted, "R2");
    assert.deepEqual((await cli(hostDir, projectDir, "receipt", [r.requestId])).value, r);
    // Reopen window against restarted host (new session.key) to verify full recovery from IndexedDB outbox + journal.
    await reopen();
    await screen().state(
      s =>
        s.sequence === "Event 20" &&
        s.card.includes("Published") &&
        s.status.some((t: string) => t.includes("R2 accepted")),
      "desktop recovered after writer crash",
    );
    record({ scenario: "writer-crash", projectionBefore: 19, sequence: h.sequence, receipt: r });
  });

  await scenario("reconnect", async ({ hostDir, projectDir, wire, screen }) => {
    let offline = true;
    const seen: number[] = [];
    wire.hooks.before = async (r, src) => {
      if (src === "ws" && offline) return false;
      if (src === "ws" && r.method === "journal.subscribe") {
        seen.push(Number((r.params as any).afterSequence ?? 0));
      }
      return true;
    };
    wire.dropClients();
    await screen().state(
      s => s.connection.includes("Reconnecting") || s.status.some((t: string) => t.includes("Reconnecting")),
      "window offline",
    );
    const h = (await cli(hostDir, projectDir, "inspect")).value;
    assert.equal(
      (await cli(hostDir, projectDir, "accept", ["unit-error", h.target, "R1", "invalid"])).value.code,
      "CANDIDATE_INELIGIBLE",
    );
    const r = (await cli(hostDir, projectDir, "reject", ["R2", h.target, "R1", "offline-decision", "offline review"]))
      .value;

    offline = false;
    await screen().state(s => s.sequence === "Event 20" && s.card.includes("Rejected"), "missed decision replayed");
    assert.ok(seen.includes(19), "Expected reconnect catch-up from cursor 19: " + JSON.stringify(seen));
    assert.equal((await cli(hostDir, projectDir, "subscribe", ["20"])).value.events.length, 0);
    record({ scenario: "reconnect", receipt: r, observedCursors: seen });
  });

  // FUN-03: projects that were open come back after a host restart; a closed one stays in recents, a deleted
  // one is reported in the restore notice and is not recreated. So is one that a newer build wrote.
  await scenario("host-restart-restores-projects", async ({ hostDir, projectDir, screen, close, reopen }) => {
    const base = path.dirname(projectDir);
    const roots = {
      second: path.join(base, "second"),
      closed: path.join(base, "closed"),
      gone: path.join(base, "gone"),
      newer: path.join(base, "newer"),
    };
    const main = (await hostCall(hostDir, "host.projects.open", { root: projectDir })).projectId as string;
    const ids: Record<keyof typeof roots, string> = { second: "", closed: "", gone: "", newer: "" };
    for (const key of Object.keys(roots) as (keyof typeof roots)[]) {
      ids[key] = (await hostCall(hostDir, "host.projects.open", { root: roots[key] })).projectId;
    }
    // Run at 1024 px, the window size of the Windows CI runner. Below 1280 px with the inspector open the
    // Projects panel is an overlay that closes when a project is selected, so open it before reading rows.
    const medium = async () => {
      const layout = await screen().run("setContentSize", [1024, 740]);
      assert.ok(layout.viewportWidth < 1280, "the Projects panel is an overlay at this width");
    };
    const showRail = async () => {
      if (!(await screen().state(() => true, "layout")).leftRailVisible)
        await screen().run("click", "toggle-left-rail");
      await screen().state(s => s.leftRailVisible, "Projects panel shown");
    };
    await medium();
    // Selecting the active project refreshes the project list, then the "Close project" action closes one row.
    await showRail();
    await screen().run("click", `project-select-${main}`);
    await showRail();
    await screen().state(s => s.projectRows.includes(ids.closed), "opened projects listed in the rail");
    await screen().run("click", `project-close-${ids.closed}`);
    await screen().state(
      s => !s.projectRows.includes(ids.closed) && s.projectRows.includes(ids.second),
      "closed project left the rail",
    );

    /** Restarts the host and the window; `change` runs while no program has the projects open. */
    const restart = async (change: () => void) => {
      await close();
      const pid = JSON.parse(fs.readFileSync(path.join(hostDir, "ws.json"), "utf8")).pid as number;
      assert.equal((await cli(hostDir, projectDir, "host-shutdown")).status, 0);
      await until(
        async () => {
          try {
            process.kill(pid, 0);
            return false;
          } catch {
            return true;
          }
        },
        Boolean,
        "host stopped",
      );
      change();
      await ensureHost(hostDir);
      await reopen();
    };
    await restart(() => {
      fs.rmSync(roots.gone, { recursive: true, force: true, maxRetries: 30, retryDelay: 100 });
      const newer = new Project(roots.newer);
      newer.commit({
        requestId: "s1",
        type: "SessionStarted",
        data: { sessionId: "s1", profileId: "acp:mock", permissionMode: "supervised" },
      });
      newer.close();
      appendRecord(roots.newer, { type: "FromTheFuture" });
    });
    await medium();
    await showRail();

    const restored = await screen().state(
      s =>
        s.sequence === "Event 19" &&
        s.projectRows.includes(main) &&
        s.projectRows.includes(ids.second) &&
        Boolean(s.restoreNotice),
      "projects restored after restart",
    );
    assert.equal(fs.existsSync(roots.gone), false, "a deleted project is not recreated");
    assert.ok(!restored.projectRows.includes(ids.closed), "an explicitly closed project is not reopened");
    assert.ok(!restored.projectRows.includes(ids.gone));
    assert.match(restored.restoreNotice, /gone/);
    assert.match(restored.restoreNotice, /not found/);
    assert.match(restored.restoreNotice, /newer — saved by a newer version of ADEPT Science/);

    await showRail();
    await screen().run("click", "btn-new-thread");
    const welcome = await screen().state(s => s.recentProjects.length >= 5, "welcome recents");
    const recent = Object.fromEntries(welcome.recentProjects.map((r: any) => [r.id, r]));
    assert.equal(recent[ids.second]?.open, true);
    assert.equal(recent[ids.closed]?.open, false);
    assert.equal(recent[ids.closed]?.available, true);
    assert.equal(recent[ids.gone]?.available, false);
    assert.equal(recent[ids.gone]?.disabled, true);
    assert.equal(recent[ids.newer]?.available, true);
    await screen().run("click", `recent-project-${ids.newer}`);
    await screen().state(s => /newer version.*Update ADEPT Science/.test(s.alert ?? ""), "newer project explained");

    // A closed recent reopens on click; the notice can be dismissed.
    await screen().run("click", `recent-project-${ids.closed}`);
    await showRail();
    await screen().state(s => s.projectRows.includes(ids.closed), "closed recent reopened");
    await screen().run("click", "restore-notice-dismiss");
    await screen().state(s => s.restoreNotice === null, "restore notice dismissed");
    const list = await hostCall(hostDir, "host.projects.list");
    assert.deepEqual(
      list.restore.skipped.map((x: any) => [x.projectId, x.code]),
      [
        [ids.gone, "PROJECT_NOT_FOUND"],
        [ids.newer, "PROJECT_TOO_NEW"],
      ],
    );
    // The window opens this project at startup. Without it the window is still connected and shows another one.
    await restart(() => appendRecord(projectDir, { type: "FromTheFuture" }));
    const without = await screen().state(
      s => /newer version/.test(s.alert ?? "") && s.projectRows.includes(ids.second),
      "window without its first project",
    );
    assert.ok(!without.projectRows.includes(main));
    assert.ok(!without.status.some((text: string) => text.includes("Reconnecting")));
    record({
      scenario: "host-restart-restores-projects",
      restored: restored.projectRows,
      skipped: list.restore.skipped,
    });
  });
  failed = false;
} finally {
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(report, null, 2));
  removeTestDir(tmp, failed);
}
