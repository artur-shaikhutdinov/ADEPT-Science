// #110: what a manuscript and a comparison show after the acceptance of the result they cite is withdrawn.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { bindingId, comparisonSnapshotInput, type ServiceError } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { runOscillatorWorkflow } from "../packages/science/src/worker.ts";
import { storeSnapshot } from "../apps/server/src/comparisonSnapshot.ts";
import { currentFragments, researchRpc } from "../apps/server/src/manuscript.ts";
import { paperRpc, refreshComparisonSide, snapshotEvidence } from "../apps/server/src/paper.ts";
import { paperInbox } from "../apps/server/src/paperInbox.ts";
import type { TestContext } from "./rpc-fixture.ts";

async function setup(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-withdraw-paper-"));
  const open = { project: new Project(path.join(base, "project")) };
  t.after(() => {
    open.project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const { project } = open;
  await runOscillatorWorkflow(project, { attemptId: "R1", stiffnessNm: 4 });
  let commands = 0;
  const seen = () => ({ expectedAccepted: project.accepted, expectedTarget: project.target });
  const accept = (requestId: string) =>
    project.reviewBinding({
      projectId: project.projectId,
      requestId,
      bindingId,
      candidate: "R1",
      decision: "Accepted",
      ...seen(),
    });
  const withdraw = (reason = "Wrong solver version") =>
    project.withdrawDecision({
      projectId: project.projectId,
      requestId: "withdraw-" + ++commands,
      bindingId,
      candidate: "R1",
      withdrawnEventId: project.bindings.get(bindingId)?.reviews.R1?.eventId,
      ...seen(),
      reason,
    });
  const read = (manuscriptId: string) => paperRpc(open.project, "manuscript.document.get", { manuscriptId });
  const run = (manuscriptId: string, method: string, args = {}) => {
    const { revision, baseDigest } = read(manuscriptId);
    const change = { manuscriptId, expectedRevision: revision, baseDigest, ...args };
    return paperRpc(project, "manuscript." + method, change, "cmd-" + ++commands);
  };
  const create = (manuscriptId: string, text: string) =>
    paperRpc(
      project,
      "manuscript.document.create",
      { manuscriptId, expectedRevision: 0, document: { title: manuscriptId, text, language: "en" } },
      "create-" + manuscriptId,
    );
  const final = (manuscriptId: string) => () =>
    run(manuscriptId, "export.source", { mode: "final", format: "md" }).content;
  const reopen = () => {
    open.project.close();
    return (open.project = new Project(path.join(base, "project")));
  };
  return { base, project, accept, withdraw, read, run, create, final, reopen };
}
/** How the graph shows the last revision of each text. */
const freshness = (project: Project) =>
  Object.fromEntries(
    project
      .graphSnapshot()
      .nodes.filter(n => n.kind === "manuscript_fragment" && !n.id.startsWith("project:"))
      .map(n => [n.id.replace(/^(paper:manuscript_fragment|manuscript):/, "").replace(/:\d+$/, ""), n.freshness]),
  );
const pick = ({ title, text, language }: { title: string; text: string; language: string }) => ({
  title,
  text,
  language,
});
const codes = (doc: { issues: Array<{ code: string }> }) => doc.issues.map(i => i.code);

test("a document that cites a withdrawn result is not exported as final, and a historical citation stays as it was", async t => {
  const { project, accept, withdraw, read, run, create, final, reopen } = await setup(t);
  const { eventId } = accept("a1");
  const binding = { key: "period", attemptId: "R1", artifactId: "period" };
  for (const name of ["live", "old", "late"]) {
    create(name, "Period ");
    run(name, "bind", { binding });
  }
  run("old", "markHistorical", { keys: ["period"], reason: "First stiffness" });
  const [live, old] = [read("live"), read("old")];
  assert.deepEqual([live.allowed, old.allowed], [true, true]);
  assert.match(final("live")(), /3\.14159/);
  assert.deepEqual(paperInbox(project), []);

  assert.deepEqual(freshness(project), { live: "current", old: "current", late: "current" });

  withdraw();
  assert.deepEqual(freshness(project), { live: "stale", old: "current", late: "stale" });
  assert.deepEqual(codes(read("live")), ["CANDIDATE_PENDING"]);
  assert.equal(read("live").allowed, false);
  assert.throws(final("live"), /Unresolved/);
  assert.match(run("live", "export.source", { mode: "draft", format: "md" }).content, /DRAFT/);
  assert.deepEqual(read("old"), old, "nothing of the historical one changes");
  assert.match(final("old")(), /historical R1/);
  assert.deepEqual(
    paperInbox(project).map(i => [i.targetObjectId, i.payload.group, i.payload.count]),
    [
      ["live", "stale", 1],
      ["late", "stale", 1],
    ],
  );
  // A withdrawn result can neither be taken over nor become a historical citation.
  const before = project.events.length;
  assert.throws(() => run("late", "markHistorical", { keys: ["period"], reason: "Too late" }));
  assert.throws(() => run("late", "rebind", { binding }));
  assert.throws(() => run("live", "proposeUpdate", { keys: ["period"] }), "there is nothing to update to");
  assert.equal(project.events.length, before);
  run("late", "document.update", { document: { ...pick(read("late")), title: "New title" } });
  assert.equal(freshness(project).late, "stale", "a new title is no new evidence");

  // The new acceptance is another one: the author takes it over, as any other update.
  const again = accept("a2");
  assert.deepEqual(codes(read("live")), ["CANDIDATE_PENDING"]);
  run("live", "proposeUpdate", { keys: ["period"] });
  run("live", "applyChangeSet", { keys: ["period"] });
  assert.equal(read("live").allowed, true);
  assert.equal(freshness(project).live, "current");
  assert.equal(read("live").bindings[0].reviewEventId, again.eventId);
  assert.throws(() => run("live", "proposeUpdate", { keys: ["period"] }), "it has the acceptance in force already");
  assert.deepEqual(read("old"), old);
  assert.equal(read("old").bindings[0].reviewEventId, eventId);
  const last = [read("live"), read("old"), read("late")];
  reopen();
  assert.deepEqual([read("live"), read("old"), read("late")], last);
});

test("a final export says that the acceptance of a historical citation was withdrawn, with both receipts", async t => {
  const { base, project, accept, withdraw, read, run, create, final } = await setup(t);
  const accepted = accept("a1");
  const binding = { key: "period", attemptId: "R1", artifactId: "period" };
  for (const name of ["ru", "en", "unused"]) {
    create(name, "Period ");
    run(name, "bind", { binding });
    run(name, "markHistorical", { keys: ["period"], reason: "First stiffness" });
  }
  // A citation that is not in the text any more says nothing.
  run("unused", "document.update", { document: { title: "Unused", text: "Nothing", language: "en" } });
  run("ru", "document.update", { document: { ...pick(read("ru")), language: "ru" } });
  assert.doesNotMatch(final("en")(), /withdrawn/);
  const files = (name: string, mode = "final") => {
    const dest = path.join(base, name + "-" + mode + "-" + project.events.length);
    const { revision, baseDigest } = read(name);
    const p = { manuscriptId: name, expectedRevision: revision, baseDigest, mode, dest };
    paperRpc(project, "manuscript.export", p, dest);
    const file = (of: string) => fs.readFileSync(path.join(dest, of), "utf8");
    return { md: file("manuscript.md"), tex: file("manuscript.tex"), provenance: JSON.parse(file("provenance.json")) };
  };
  assert.equal("withdrawnAcceptances" in files("en").provenance, false);

  const withdrawal = withdraw("50 % off_by\none $x$ {y}");
  const day = withdrawal.at?.slice(0, 10);
  const { md, tex, provenance } = files("en");
  const ids = `(acceptance ${accepted.eventId}, withdrawal ${withdrawal.eventId})`;
  const note = `Note: the acceptance of result R1, which this text cites as historical, was withdrawn later ${day}. Reason: 50 % off`;
  assert.ok(md.endsWith(`\n\n${note}\\_by one \\$x\\$ {y} ${ids}`), md);
  assert.ok(tex.includes(`${note.replace("%", "\\%")}\\_by one \\$x\\$ \\{y\\} ${ids}`), tex);
  assert.ok(tex.indexOf("Note: ") < tex.indexOf("\\end{document}"));
  assert.match(md, /historical R1/);
  assert.deepEqual(provenance.withdrawnAcceptances, [
    {
      projectId: project.projectId,
      bindingId,
      attemptId: "R1",
      artifactId: "period",
      receipt: accepted,
      withdrawal,
    },
  ]);
  // The text that TeX compiles is the one of the export.
  const source = run("en", "export.source", { mode: "final", format: "tex" }).content;
  assert.equal(source, tex);
  assert.equal(final("en")(), md);
  assert.match(final("ru")(), /Примечание: принятие результата R1.* отозвано .*Причина: 50 % off/);
  assert.match(files("en", "draft").md, /withdrawn later/);
  assert.doesNotMatch(final("unused")(), /withdrawn/);

  // Another acceptance does not undo the withdrawal of the one that the text relies on.
  accept("a2");
  assert.equal(files("en").provenance.withdrawnAcceptances[0].withdrawal.eventId, withdrawal.eventId);
});

test("fragments: a live one is unresolved after the withdrawal, a historical one keeps its acceptance", async t => {
  const { base, project, accept, withdraw } = await setup(t);
  const first = accept("a1");
  const bind = (fragmentId: string, historical = false) =>
    researchRpc(
      project,
      "manuscript.bind",
      { fragmentId, artifactId: "period", attemptId: "R1", template: "T = {{result}}", historical },
      "bind-" + fragmentId,
    );
  bind("old", true);
  const statuses = () => currentFragments(project).map(f => [f.fragmentId, f.status]);
  const send = (method: string, args = {}) => researchRpc(project, "manuscript." + method, args, "r-" + method);
  const exportTo = (name: string) => {
    const dest = path.join(base, name);
    send("export", { dest, format: "markdown" });
    return fs
      .readdirSync(dest, { recursive: true, encoding: "utf8" })
      .filter(f => f.endsWith(".json"))
      .map(f => fs.readFileSync(path.join(dest, f), "utf8"))
      .join("\n");
  };
  const imported = () => {
    const [{ manuscriptId }] = paperRpc(project, "manuscript.document.list", {});
    return paperRpc(project, "manuscript.document.get", { manuscriptId });
  };
  assert.ok(exportTo("before").includes(first.eventId));
  const document = imported();
  assert.equal(document.allowed, true);

  withdraw();
  assert.deepEqual(statuses(), [["old", "historical"]]);
  exportTo("withdrawn");
  const text = (name: string, file: string) => fs.readFileSync(path.join(base, name, file), "utf8");
  const [fragment] = JSON.parse(text("withdrawn", "provenance.json")).fragments;
  assert.deepEqual(fragment.receipt, first, "the export still has the receipt it relied on");
  assert.deepEqual(fragment.withdrawal, project.receipt(project.projectId, "withdraw-1"));
  assert.equal("withdrawal" in JSON.parse(text("before", "provenance.json")).fragments[0], false);
  assert.doesNotMatch(text("before", "manuscript.md"), /withdrawn/);
  assert.match(text("withdrawn", "manuscript.md"), /withdrawn later .*Reason: Wrong solver version/);
  assert.deepEqual(imported(), document);
  const ineligible = (error: ServiceError) => error.failure?.code === "CANDIDATE_INELIGIBLE";
  assert.throws(() => bind("live"), ineligible);
  assert.throws(() => bind("late", true), ineligible);

  const second = accept("a2");
  bind("live");
  assert.deepEqual(statuses(), [
    ["old", "historical"],
    ["live", "current"],
  ]);
  const both = exportTo("both");
  assert.ok(both.includes(first.eventId) && both.includes(second.eventId));
  assert.deepEqual(freshness(project), { old: "current", live: "current" });
  withdraw();
  assert.deepEqual(freshness(project), { old: "current", live: "stale" });
  assert.deepEqual(statuses(), [
    ["old", "historical"],
    ["live", "unresolved"],
  ]);
  assert.partialDeepStrictEqual(send("export.preview"), {
    allowed: false,
    issues: [{ fragmentId: "live", status: "unresolved" }],
  });
  assert.throws(() => exportTo("refused"), ineligible);
  assert.equal(fs.existsSync(path.join(base, "refused")), false);
  assert.throws(
    () => send("markHistorical", { fragmentId: "live", expectedRevision: 1 }),
    ineligible,
    "its acceptance is no longer in force",
  );
});

test("a comparison shows that its source was withdrawn, and the frozen one stays", async t => {
  const { project, accept, withdraw, read, create, final } = await setup(t);
  accept("a1");
  const evidence = [0, 1].map(() => snapshotEvidence(project, { attemptId: "R1", artifactId: "period" }));
  const refs = evidence.map(({ binding: b }) => ({
    attemptId: b.attemptId,
    artifactId: b.artifactId,
    inputRevision: b.inputRevision,
    kind: b.kind,
    projectId: project.projectId,
    digest: b.artifactDigest,
  }));
  const { snapshotId } = storeSnapshot(project, "capture", comparisonSnapshotInput.parse({ refs }), {
    ownerProjectId: project.projectId,
    allowed: true,
    refs,
    evidence,
    quantity: { unitsCompatible: true, delta: 0, deltaUnit: "s" },
  });
  create("current", "{{comparison-current:" + snapshotId + "}}");
  create("frozen", "{{comparison:" + snapshotId + "}}");
  const frozen = read("frozen");
  assert.deepEqual([read("current").allowed, frozen.allowed], [true, true]);
  const side = evidence[0].binding;
  assert.equal(refreshComparisonSide(project, side).state, "current");

  withdraw();
  assert.deepEqual(refreshComparisonSide(project, side), { state: "candidate_pending" });
  assert.equal(snapshotEvidence(project, side).eligibility, "candidate_pending");
  assert.equal(read("current").allowed, false);
  assert.throws(final("current"), /Unresolved/);
  assert.deepEqual(read("frozen"), frozen);
  assert.match(final("frozen")(), /Historical A\/B/);
  assert.equal(final("frozen")().match(/withdrawn later/g)?.length, 1, "both sides rely on the same acceptance");

  accept("a2");
  const refreshed = refreshComparisonSide(project, side);
  assert.deepEqual([refreshed.state, refreshed.ref?.attemptId], ["candidate_pending", "R1"], "a side to take over");
  assert.equal(snapshotEvidence(project, side).eligibility, "historical");
});
