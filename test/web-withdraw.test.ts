// #110: how the window shows decisions that were withdrawn, and what it says before the user withdraws one. The components
// are drawn without a browser, from the state of a real project.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { buildSync } from "esbuild";
import { bindingId } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { runOscillatorWorkflow } from "../packages/science/src/worker.ts";
import { researchRpc } from "../apps/server/src/manuscript.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import type { TestContext } from "./rpc-fixture.ts";

type Draw = (component: "RightInspector" | "DecisionConfirm", props: Record<string, unknown>) => string;

/** The components are TSX, which Node does not read. */
const draw: Draw = (() => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { DecisionConfirm } from "./apps/web/src/components/DecisionConfirm.tsx";
        import { RightInspector } from "./apps/web/src/components/RightInspector.tsx";
        const parts = { DecisionConfirm, RightInspector };
        export const draw = (name, props) => renderToStaticMarkup(React.createElement(parts[name], props));`,
      resolveDir: path.resolve("."),
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    loader: { ".css": "empty" },
  });
  const module = { exports: {} as { draw: Draw } };
  new Function("module", "exports", "require", outputFiles[0]!.text)(
    module,
    module.exports,
    createRequire(import.meta.url),
  );
  return module.exports.draw;
})();

async function setup(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-web-withdraw-"));
  const project = new Project(path.join(base, "project"));
  t.after(() => {
    project.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  await runOscillatorWorkflow(project, { attemptId: "R1", stiffnessNm: 4 });
  await runOscillatorWorkflow(project, { attemptId: "R2", stiffnessNm: 4 });
  let commands = 0;
  const seen = () => ({
    projectId: project.projectId,
    requestId: "r" + ++commands,
    bindingId,
    expectedAccepted: project.accepted,
    expectedTarget: project.target,
  });
  const decide = (candidate: string, decision: "Accepted" | "Rejected", reason?: string) =>
    project.reviewBinding({ ...seen(), candidate, decision, ...(reason ? { reason } : {}) });
  const withdraw = (candidate: string, reason: string) => {
    const withdrawnEventId = project.bindings.get(bindingId)?.reviews[candidate]?.eventId;
    return project.withdrawDecision({ ...seen(), candidate, withdrawnEventId, reason });
  };
  /** A document that shows R1, if `cited`. */
  const write = (manuscriptId: string, cited: boolean) => {
    const send = (method: string, args: object) =>
      paperRpc(project, "manuscript." + method, { manuscriptId, ...args }, method + "-" + manuscriptId);
    const document = { title: "Document " + manuscriptId, text: "Period ", language: "en" };
    send("document.create", { expectedRevision: 0, document });
    if (!cited) return;
    const { revision, baseDigest } = paperRpc(project, "manuscript.document.get", { manuscriptId });
    const binding = { key: "period", attemptId: "R1", artifactId: "period" };
    send("bind", { expectedRevision: revision, baseDigest, binding });
  };
  const fragment = (fragmentId: string, historical: boolean) => {
    const cited = { artifactId: "period", attemptId: "R1", template: "T = {{result}}", historical };
    researchRpc(project, "manuscript.bind", { fragmentId, label: "Fragment " + fragmentId, ...cited }, fragmentId);
  };
  const state = () => ({ summary: project.summary(), graph: project.graphSnapshot() });
  const ask = (candidate: string, decision: string, more: object = {}) =>
    draw("DecisionConfirm", { locale: "en", ...state(), candidate, decision, reason: "", canConfirm: true, ...more });
  const inspector = (more: object = {}) =>
    draw("RightInspector", {
      ...state(),
      locale: "en",
      tab: "evidence",
      filter: "",
      outbox: [],
      reasons: {},
      withdrawReasons: {},
      connected: true,
      resultsAreOwn: true,
      onChangeFilter: () => {},
      compareLeftId: "",
      compareRightId: "",
      ...more,
    });
  /** The card of one result, as text and as HTML. */
  const card = (id: string, more: object = {}) => {
    const html = inspector(more).match(
      new RegExp(`<article[^>]*data-testid="attempt-card-${id}".*?</article>`, "s"),
    )![0];
    return { html, text: plain(html), buttons: buttonsOf(html, id) };
  };
  return { project, decide, withdraw, write, fragment, ask, inspector, card, state };
}
const plain = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, " ");
const buttonsOf = (html: string, id: string) =>
  [...html.matchAll(new RegExp(`data-testid="review-(\\w+)-${id}"`, "g"))].map(m => m[1]);

test("only a decision in force can be withdrawn, and an acceptance that was replaced can be made again", async t => {
  const { decide, withdraw, card } = await setup(t);
  assert.deepEqual(card("R1").buttons, ["accept", "reject"]);
  decide("R1", "Accepted");
  assert.deepEqual(card("R1").buttons, ["withdraw"]);
  decide("R2", "Accepted");
  assert.deepEqual([card("R1").buttons, card("R2").buttons], [["accept"], ["withdraw"]]);
  decide("R1", "Accepted");
  assert.deepEqual([card("R1").buttons, card("R2").buttons], [["withdraw"], ["accept"]]);
  withdraw("R1", "wrong solver");
  assert.deepEqual(card("R1").buttons, ["accept", "reject"]);
  decide("R1", "Rejected", "still wrong");
  assert.deepEqual(card("R1").buttons, ["withdraw"]);
  // Nothing can be started while something waits.
  for (const more of [{ connected: false }, { busy: true }, { resultsAreOwn: false }, { heldDecision: {} }]) {
    assert.match(card("R1", more).html, /<button[^>]*disabled=""[^>]*data-testid="review-withdraw-R1"/);
  }
});

test("a card has all decisions with their reasons, and says that the last one was withdrawn", async t => {
  const { decide, withdraw, card } = await setup(t);
  decide("R2", "Rejected", "wrong <file>");
  const line = /data-testid="receipt-R2">(.*?)<\/li>/s;
  assert.match(
    plain(card("R2").html.match(line)![1]!),
    /^R2 rejected by .+ at .+ · event \d+ · Reason: wrong &lt;file&gt;$/,
  );
  assert.doesNotMatch(card("R2").html, /withdrawn-R2/);
  withdraw("R2", "it was the right file");
  assert.match(card("R2").html, /data-testid="withdrawn-R2">Withdrawn</);
  assert.doesNotMatch(card("R2").html, line, "no decision is in force");
  decide("R2", "Accepted");
  const history = (locale: string) => {
    const { html } = card("R2", { locale });
    assert.doesNotMatch(html, /withdrawn-R2/);
    const list = html.match(/<ol[^>]*aria-label="([^"]+)"[^>]*data-testid="decision-history-R2">(.*?)<\/ol>/s)!;
    return [list[1]!, ...[...list[2]!.matchAll(/<li.*?<\/li>/gs)].map(m => plain(m[0]).trim())];
  };
  const [label, ...lines] = history("en");
  assert.equal(label, "Decisions on R2");
  assert.equal(lines.length, 3);
  assert.match(lines[0]!, /^R2 rejected by .* Reason: wrong/);
  assert.match(lines[1]!, /^Decision on R2 withdrawn by .+ at .+ · event \d+ · Reason: it was the right file$/);
  assert.match(lines[2]!, /^R2 accepted by /);
  const ru = history("ru");
  assert.equal(ru[0], "Решения по R2");
  assert.match(ru[2]!, /^Решение по R2 отозвано \(.+\) · событие \d+ · Причина: it was the right file$/);
});

test("before a withdrawal the window names what the host then marks as stale, and nothing else", async t => {
  const { project, decide, withdraw, write, fragment, ask, state } = await setup(t);
  decide("R1", "Accepted");
  write("live", true);
  write("plain", false);
  fragment("live", false);
  fragment("old", true);
  const documents = (html: string) => [...html.matchAll(/<li>(.*?)<\/li>/g)].map(m => m[1]!);
  const before = ask("R1", "Withdrawn");
  assert.deepEqual(documents(before).sort(), ["Document live", "Fragment live"]);
  const text = plain(before);
  assert.match(text, /Withdraw the decision on R1\?/);
  assert.match(
    text,
    /The binding oscillator\.period is left without an accepted result\. Published now: R1 · 3\.14\d+ s/,
  );
  assert.match(text, /R1 can then be reviewed again/);
  assert.match(plain(ask("R1", "Withdrawn", { locale: "ru" })), /Привязка oscillator\.period останется без принятого/);

  const fresh = new Set(
    state()
      .graph.nodes.filter(n => n.freshness !== "stale")
      .map(n => n.id),
  );
  withdraw("R1", "wrong solver");
  const stale = project.graphSnapshot().nodes.filter(n => n.freshness === "stale" && fresh.has(n.id));
  assert.deepEqual(
    stale.filter(n => n.kind === "manuscript_fragment").map(n => n.label),
    documents(before),
  );

  decide("R1", "Accepted");
  const again = ask("R1", "Withdrawn");
  assert.deepEqual(documents(again), [], "it is stale already");
  assert.match(plain(again), /No valid document or fragment cites this result/);

  // The graph can come after the summary. Until then nothing is said about documents, and nothing can be confirmed.
  const early = (candidate: string) => ask(candidate, "Withdrawn", { graph: null, reason: "wrong solver" });
  const submit = /<button[^>]*data-testid="decision-confirm-submit"[^>]*>/;
  assert.match(plain(early("R1")), /not known yet what stops being valid/);
  assert.doesNotMatch(plain(early("R1")), /No valid document/);
  assert.match(early("R1").match(submit)![0], /disabled/);

  // The withdrawal of a rejection leaves the binding and the documents as they are.
  decide("R2", "Rejected", "coarse");
  assert.doesNotMatch(early("R2").match(submit)![0], /disabled/);
  const rejection = plain(ask("R2", "Withdrawn"));
  assert.match(rejection, /R2 rejected by .* R2 can then be reviewed again/);
  assert.doesNotMatch(rejection, /binding|document/);
});

test("a withdrawal needs a reason, and its confirm step has names for a screen reader", async t => {
  const { decide, ask, inspector } = await setup(t);
  decide("R1", "Accepted");
  const submit = (html: string) => html.match(/<button[^>]*data-testid="decision-confirm-submit"[^>]*>/)![0];
  const withdraw = (reason: string, more = {}) => ask("R1", "Withdrawn", { reason, ...more });
  assert.match(submit(withdraw("  ")), /disabled/);
  assert.match(submit(withdraw("wrong solver", { canConfirm: false })), /disabled/);
  const html = withdraw("wrong solver");
  assert.doesNotMatch(submit(html), /disabled/);
  assert.match(
    html,
    /<section[^>]*aria-label="Withdraw the decision on R1\?"[^>]*aria-describedby="decision-preview-R1"/,
  );
  assert.match(html, /id="decision-preview-R1"/);
  assert.match(html, /<textarea[^>]*aria-label="Reason for withdrawing the decision on R1"/);
  assert.match(html, /<textarea[^>]*maxLength="2048"/);
  assert.match(plain(withdraw("")), /Enter a reason to withdraw the decision\./);

  const entry = { projectId: "p", requestId: "abc", candidate: "R1", decision: "Withdrawn" };
  const waiting = plain(inspector({ outbox: [entry] }));
  assert.match(waiting, /No receipt for the withdrawal of the decision on R1\. Request abc Retry original withdrawal/);
  const reviewConflict = { candidate: "R1", attemptedDecision: "Withdrawn", winningReceipt: null, message: "" };
  assert.match(plain(inspector({ reviewConflict })), /Your withdrawal of the decision on R1 conflicted/);
});
