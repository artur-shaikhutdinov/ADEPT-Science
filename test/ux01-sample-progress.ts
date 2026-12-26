// UX-01 (#80): tutorial samples open with progress on their own card, on a fresh host, through the desktop UI.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { desktop, hostCall, OSCILLATOR_SAMPLE, removeTestDir } from "./desktop-fixture.ts";
import { ensureHost, readHostConnectionInfo } from "../apps/server/src/index.ts";

type Card = { disabled: boolean | null; busy: boolean; stage: string | null; reason: string | null };
type View = { tutorials?: Card[] };

const BLOCKED = "Another sample is opening. Wait until it is ready.";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-ux01-"));
const host = path.join(dir, "host");
const user = path.join(dir, "user-research");
fs.mkdirSync(user, { recursive: true });
await ensureHost(host);
let failed = true;
try {
  const info = readHostConnectionInfo(host)!;
  const win = await desktop(path.join(dir, "profile"), user, dir, {
    hostDir: host,
    wsUrl: info.wsUrl,
    token: info.token,
  });
  try {
    const idle = (s: View) =>
      s.tutorials?.length === 3 && s.tutorials.every((t: Card) => t.disabled === false && !t.busy && t.stage === null);
    // Run at 1024 px, the window size of the Windows CI runner. There the Projects panel is an overlay that closes on
    // select while the inspector is open (opening a sample opens the inspector), and the driver reads the active project
    // from that panel. So dock the panel, with the inspector closed, before each use of its rows.
    const layout = await win.run("setContentSize", [1024, 740]);
    assert.ok(layout.viewportWidth >= 1000 && layout.viewportWidth < 1280, "medium width: " + layout.viewportWidth);
    const dockRail = async () => {
      if ((await win.run("read")).rightRailVisible) await win.run("click", "toggle-right-rail");
      if (!(await win.run("read")).leftRailVisible) await win.run("click", "toggle-left-rail");
      await win.state(s => s.leftRailVisible && !s.rightRailVisible, "Projects panel docked, inspector closed");
    };
    const clickRow = async (testId: string) => {
      await dockRail();
      await win.run("click", testId);
    };
    await dockRail();
    const start = await win.state(s => idle(s) && s.activeProject, "welcome with idle tutorials");
    const userProject = start.activeProject;
    await win.run("click", "lang-en");

    // 1. Manuscript: one preparing stage, the clicked button keeps focus, the others are disabled and say why.
    await win.run("focus", "open-manuscript");
    await win.run("click", "open-manuscript");
    const manuscript = await win.state(s => s.tutorials?.[2]?.busy, "manuscript opening");
    const [oscCard, galleryCard, paperCard] = manuscript.tutorials;
    assert.equal(paperCard.stage, "Preparing the project");
    assert.ok(paperCard.spinner && paperCard.ariaDisabled && paperCard.disabled === false, JSON.stringify(paperCard));
    assert.match(paperCard.elapsed, /^\d+ s$/);
    assert.equal(manuscript.focused, "open-manuscript", "focus stays on the button that was clicked");
    for (const card of [oscCard, galleryCard]) {
      assert.ok(card.disabled && !card.busy && card.stage === null, JSON.stringify(card));
      assert.equal(card.reason, BLOCKED);
    }
    assert.equal(manuscript.sampleAnnounce, "Preparing the project");
    assert.ok(
      manuscript.projectTools.length >= 2 && manuscript.projectTools.every((b: { disabled: boolean }) => !b.disabled),
    );
    const lab = await win.state(
      s => s.activeProject && s.activeProject !== userProject && s.sampleAnnounce === "",
      "manuscript sample active and loaded",
    );
    const manuscriptProject = lab.activeProject;
    assert.equal(lab.alert, null);
    console.log("PASS manuscript opens with one stage on its own card");

    // 2. Oscillator on a fresh host: real stages reach the card; the other Open buttons and the isolated oscillator run
    //    are blocked; Verify and Import data stay usable.
    await clickRow("project-select-" + userProject);
    await win.state(s => s.activeProject === userProject && idle(s), "back to the empty project");
    await win.run("click", "btn-open-sample-project");
    const computing = await win.state(
      s => /^Computing (R1|unit-error|R2) \([123]\/4\)$/.test(s.tutorials?.[0]?.stage ?? ""),
      "a real oscillator stage on the card",
    );
    const osc = computing.tutorials[0];
    assert.ok(osc.busy && osc.spinner && osc.ariaDisabled && osc.disabled === false, JSON.stringify(osc));
    assert.ok(computing.tutorials.slice(1).every((t: Card) => t.disabled && t.reason === BLOCKED));
    assert.match(computing.sampleAnnounce, /^(Preparing the project|Computing .+|Calibration .+)$/);
    assert.ok(
      computing.projectTools.every((b: { disabled: boolean }) => !b.disabled),
      JSON.stringify(computing.projectTools),
    );
    await win.run("click", "btn-scientific-actions");
    const menu = await win.state(s => s.runOscillator, "actions menu");
    assert.ok(menu.tutorials[0].busy, "still opening while the menu is read");
    assert.deepEqual(menu.runOscillator, { disabled: true, reason: BLOCKED });
    await win.run("click", "btn-scientific-actions");
    // 3. The user moves on while it builds: switching to another project leaves the sample to finish in the background.
    await clickRow("project-select-" + manuscriptProject);
    const background = await win.state(s => s.sampleReadyNotice, "sample ready in the background", OSCILLATOR_SAMPLE);
    assert.equal(background.activeProject, manuscriptProject, "the sample did not take the window back");
    assert.ok(
      background.status.some((t: string) => t.includes("The sample project is ready")),
      JSON.stringify(background.status),
    );
    assert.equal(background.projectItems, 3, "the sample is listed");
    await win.run("click", "notice-open-sample");
    // The attempt cards are in the inspector.
    if (!(await win.run("read")).rightRailVisible) await win.run("click", "toggle-right-rail");
    const sample = await win.state(
      s => s.cards === 4 && s.streamText.includes("Harmonic Oscillator Sample"),
      "oscillator with its guided card",
    );
    assert.ok(![userProject, manuscriptProject].includes(sample.activeProject));
    assert.equal(sample.alert, null);
    await win.run("click", "btn-scientific-actions");
    const after = await win.state(s => s.runOscillator, "actions menu after the open");
    assert.equal(after.runOscillator.disabled, false);
    assert.equal(after.runOscillator.reason, null);
    await win.run("click", "btn-scientific-actions");
    console.log("PASS oscillator stage on its card (" + osc.stage + "), background ready with its guided card");

    // 4. A failed open puts the card back to idle and shows the host's error.
    const marker = path.join(host, "samples", "oscillator", ".adept", "sample-project.json");
    const good = fs.readFileSync(marker, "utf8");
    fs.writeFileSync(marker, JSON.stringify({ schema: 2, kind: "oscillator", managedByHost: false }));
    try {
      await clickRow("project-select-" + userProject);
      await win.state(s => s.activeProject === userProject && idle(s), "back to the empty project again");
      await win.run("click", "btn-open-sample-project");
      const failedOpen = await win.state(s => s.alert?.includes("Unmanaged sample"), "host error shown");
      assert.ok(idle(failedOpen), JSON.stringify(failedOpen.tutorials));
      assert.equal(failedOpen.activeProject, userProject);
    } finally {
      fs.writeFileSync(marker, good);
    }
    const reopened = await hostCall(host, "host.sample.open", { kind: "oscillator" });
    assert.equal(reopened.projectId, sample.activeProject, "the host recovers after the failed open");
    console.log("PASS failed open returns the card to idle");

    // 5. A closed sample reopened from Recent projects opens like its card: progress on the card, and a double click
    //    sends one host.sample.open, not two.
    await clickRow("project-close-" + manuscriptProject);
    await win.state(
      s =>
        s.activeProject === userProject &&
        !s.projectRows.includes(manuscriptProject) &&
        s.recentProjects.some((r: { id: string; open: boolean }) => r.id === manuscriptProject && !r.open) &&
        idle(s),
      "manuscript closed, listed in Recent projects",
    );
    await win.run("watchSamples");
    await win.run("clickTwice", "recent-project-" + manuscriptProject);
    const recent = await win.state(
      s => s.activeProject === manuscriptProject && s.sampleAnnounce === "",
      "manuscript reopened from Recent projects",
    );
    assert.equal(recent.sampleWatch.opens, 1, "one host.sample.open for two clicks");
    // The card shows the host's stage, then the window catching up, and nothing on the other cards.
    assert.deepEqual(recent.sampleWatch.stages, [
      "tutorial-manuscript: Preparing the project",
      "tutorial-manuscript: Loading the project",
    ]);
    assert.equal(recent.alert, null);
    console.log("PASS reopen from Recent projects shows progress on the card and opens once");
  } finally {
    await win.close();
  }
  failed = false;
} finally {
  await hostCall(host, "host.shutdown");
  removeTestDir(dir, failed);
}
