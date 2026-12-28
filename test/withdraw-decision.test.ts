// #110: a committed decision is withdrawn with an event of its own. The journal keeps both, and a replay gives the same state.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { bindingId, type Decision, type Receipt, type ServiceError } from "../packages/contracts/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";
import { appendRecord, SEGMENT } from "./journal-record.ts";
import { seedResults, type TestContext } from "./rpc-fixture.ts";

function setup(t: TestContext, seed: (project: Project) => void = seedResults) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-withdraw-"));
  const open = { project: new Project(root) };
  t.after(() => {
    open.project.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  seed(open.project);
  const reopen = () => {
    open.project.close();
    open.project = new Project(root);
    return open.project;
  };
  return { root, project: open.project, open, reopen };
}

/** What a decision and a withdrawal on a binding are checked against, as the project has it now. */
function expected(project: Project, binding: string) {
  const state = project.bindings.get(binding);
  return { expectedAccepted: state?.accepted ?? null, expectedTarget: state?.target ?? "none" };
}

function decide(project: Project, candidate: string, decision: Decision, requestId: string, binding = bindingId) {
  return project.reviewBinding({
    projectId: project.projectId,
    requestId,
    bindingId: binding,
    candidate,
    decision,
    ...expected(project, binding),
    ...(decision === "Rejected" ? { reason: "NaN" } : {}),
  });
}

/** The command that withdraws the decision of `receipt`. */
const withdrawal = (project: Project, receipt: Receipt, requestId: string, more: Record<string, unknown> = {}) => ({
  projectId: project.projectId,
  requestId,
  bindingId: receipt.bindingId,
  candidate: receipt.candidate,
  withdrawnEventId: receipt.eventId,
  ...expected(project, receipt.bindingId),
  reason: "Wrong solver version",
  ...more,
});

const codeOf = (run: () => unknown): string => {
  try {
    run();
  } catch (error) {
    return (error as ServiceError).failure?.code ?? String(error);
  }
  return "ok";
};

const attemptOf = (project: Project, id: string) => {
  const attempt = project.summary().attempts.find(a => a.id === id);
  assert.ok(attempt);
  return attempt;
};
const waiting = (project: Project) =>
  project
    .pendingInboxItems()
    .filter(i => i.kind === "review")
    .map(i => i.targetAttemptId);
const stateOf = (project: Project) => {
  const state = project.bindings.get(bindingId);
  assert.ok(state);
  return state;
};

test("a withdrawn acceptance unbinds the binding, and the result before it does not come back by itself [US-070]", t => {
  const { project, root } = setup(t);
  decide(project, "R1", "Accepted", "a1");
  const accepted = decide(project, "R2", "Accepted", "a2");
  const revisions = structuredClone(stateOf(project).revisions);
  const written = fs.readFileSync(path.join(root, SEGMENT), "utf8");

  const command = withdrawal(project, accepted, "w2");
  const receipt = project.withdrawDecision(command);
  const { seq, eventId, actor, at } = receipt;
  assert.deepEqual(receipt, {
    projectId: project.projectId,
    requestId: "w2",
    bindingId,
    candidate: "R2",
    decision: "Withdrawn",
    reason: "Wrong solver version",
    previousDecision: "Accepted",
    withdrawnEventId: accepted.eventId,
    withdrawnSeq: accepted.seq,
    seq: accepted.seq + 1,
    eventId,
    actor,
    at,
  });
  assert.ok(actor && at && Number.isFinite(Date.parse(at)));
  assert.ok(fs.readFileSync(path.join(root, SEGMENT), "utf8").startsWith(written), "written events are not touched");
  assert.deepEqual(project.events.at(-1)?.data, {
    attempt: "R2",
    withdrawnEventId: accepted.eventId,
    withdrawnSeq: accepted.seq,
    previousDecision: "Accepted",
    expectedAccepted: "R2",
    expectedTarget: command.expectedTarget,
    reason: "Wrong solver version",
  });

  const state = stateOf(project);
  assert.deepEqual([state.accepted, project.accepted, project.summary().accepted], [null, null, null]);
  assert.deepEqual(state.revisions, revisions, "readers of the published candidates see no difference");
  assert.deepEqual(
    state.decisionHistory.map(h => [h.candidate, h.decision, h.previousAccepted, h.withdrawnEventId]),
    [
      ["R1", "Accepted", null, undefined],
      ["R2", "Accepted", "R1", undefined],
      ["R2", "Withdrawn", "R2", accepted.eventId],
    ],
  );
  const withdrawn = attemptOf(project, "R2");
  assert.deepEqual([withdrawn.review, withdrawn.receipt, withdrawn.published], ["Withdrawn", null, false]);
  assert.deepEqual(withdrawn.decisionHistory, state.decisionHistory.slice(1));
  assert.deepEqual([attemptOf(project, "R1").review, attemptOf(project, "R1").published], ["Accepted", false]);
  assert.equal("decisionHistory" in attemptOf(project, "R3"), false);

  // Both receipts stay readable by their requests.
  assert.deepEqual(project.receipt(project.projectId, "a2"), accepted);
  assert.deepEqual(project.receipt(project.projectId, "w2"), receipt);

  const graph = project.graphSnapshot();
  const node = graph.nodes.find(n => n.id === "binding:" + bindingId);
  assert.deepEqual([node?.status, node?.data.accepted, node?.updatedSeq], ["unbound", null, seq]);
  const edges = graph.edges.filter(e => ["binds", "supersedes", "withdraws"].includes(e.kind)).map(e => e.id);
  assert.deepEqual(edges, [
    `binds:binding:${bindingId}->attempt:R1`,
    `binds:binding:${bindingId}->attempt:R2`,
    "supersedes:attempt:R2->attempt:R1",
    `withdraws:attempt:R2->binding:${bindingId}`,
  ]);
  const lineage = project.lineage("binding:" + bindingId);
  assert.deepEqual([lineage.attemptId, lineage.published], [null, false]);
  assert.equal(project.lineage("attempt:R2").receipt, null);
  assert.equal(project.compare("R2", "R3").left.review, "Withdrawn");
  assert.equal(project.compare("R2", "R3").acceptedAttempt, null);

  // The same candidate again. Nothing was published in between.
  const again = decide(project, "R2", "Accepted", "a3");
  assert.equal(stateOf(project).accepted, "R2");
  assert.equal(stateOf(project).revisions.at(-1)?.previousAccepted, null);
  assert.deepEqual(attemptOf(project, "R2").receipt, again);
  assert.deepEqual(
    attemptOf(project, "R2").decisionHistory?.map(h => h.decision),
    ["Accepted", "Withdrawn", "Accepted"],
  );
});

test("a result that was accepted before can be accepted again while it is not the published one", t => {
  const { root, project, reopen } = setup(t);
  const { target } = project;
  const first = decide(project, "R1", "Accepted", "a1");
  const second = decide(project, "R2", "Accepted", "a2");
  project.withdrawDecision(withdrawal(project, second, "w2"));
  assert.equal(
    codeOf(() => decide(project, "R1", "Rejected", "r1")),
    "REVIEW_CONFLICT",
    "its acceptance was replaced and not withdrawn, so it cannot be rejected",
  );
  const again = decide(project, "R1", "Accepted", "a3");
  assert.deepEqual([stateOf(project).accepted, project.accepted], ["R1", "R1"]);
  assert.deepEqual([attemptOf(project, "R1").receipt, attemptOf(project, "R1").published], [again, true]);
  assert.deepEqual(
    attemptOf(project, "R1").decisionHistory?.map(h => [h.decision, h.eventId, h.previousAccepted]),
    [
      ["Accepted", first.eventId, null],
      ["Accepted", again.eventId, null],
    ],
  );
  assert.deepEqual(project.receipt(project.projectId, "a1"), first);
  assert.equal(
    codeOf(() => decide(project, "R1", "Accepted", "a4")),
    "REVIEW_CONFLICT",
    "it is the published one",
  );
  assert.equal(
    codeOf(() => project.withdrawDecision(withdrawal(project, first, "w1"))),
    "REVIEW_CONFLICT",
    "the first acceptance is not the one in force",
  );
  // Also directly in the place of a published one.
  decide(project, "R3", "Accepted", "a5");
  assert.equal(stateOf(project).revisions.at(-1)?.previousAccepted, "R1");
  decide(project, "R1", "Accepted", "a6");
  assert.equal(stateOf(project).accepted, "R1");
  project.withdrawDecision(withdrawal(project, decide(project, "R2", "Accepted", "a7"), "w7"));

  // Only a result that may be accepted.
  project.commit({ requestId: "t2", type: "TargetChanged", data: { target: project.json({ k: 9 }) } });
  assert.equal(
    codeOf(() => decide(project, "R1", "Accepted", "a8")),
    "CANDIDATE_INELIGIBLE",
  );
  project.commit({ requestId: "t3", type: "TargetChanged", data: { target } });
  project.recordAdversarialReview("rev-1/record", {
    reviewId: "rev-1",
    attempt: "R3",
    reviewerProfileId: "human",
    verdict: "request-changes",
    summary: "Unit",
    objections: [{ objectionId: "b1", severity: "blocking", category: "units", summary: "Unit" }],
  });
  assert.equal(
    codeOf(() => decide(project, "R3", "Accepted", "a9")),
    "CANDIDATE_INELIGIBLE",
  );
  const count = project.events.length;
  const last = decide(project, "R1", "Accepted", "a10");
  assert.equal(project.events.length, count + 1);
  assert.deepEqual(project.receipt(project.projectId, "a10"), last);

  // Only these records have the schema that an older build does not know.
  const records = fs.readFileSync(path.join(root, SEGMENT), "utf8").trim().split("\n");
  assert.deepEqual(
    records.map(line => JSON.parse(line)).flatMap(e => (e.schema === 2 ? [] : [[e.schema, e.type, e.requestId]])),
    [
      [3, "Accepted", "a3"],
      [3, "Accepted", "a6"],
      [3, "Accepted", "a10"],
    ],
  );
  const [summary, graph] = [project.summary(), project.graphSnapshot()];
  assert.deepEqual([reopen().summary(), stateOf(reopen()).accepted], [summary, "R1"]);
  for (const name of ["snapshot-head.json", "index.sqlite"]) {
    const replayed = reopen();
    replayed.close();
    fs.rmSync(path.join(root, ".adept", name));
    const from = JSON.parse(JSON.stringify([reopen().summary(), reopen().graphSnapshot()]));
    assert.deepEqual(from, JSON.parse(JSON.stringify([summary, graph])), "without " + name);
  }
});

test("a second acceptance in the old format is a conflict, and the new format is not taken for another event", t => {
  const { root, project, open } = setup(t);
  decide(project, "R1", "Accepted", "a1");
  decide(project, "R2", "Accepted", "a2");
  const data = { attempt: "R1", ...expected(project, bindingId) };
  project.close();
  const file = path.join(root, SEGMENT);
  const written = fs.readFileSync(file, "utf8");
  const failure = (change: Record<string, unknown>) => {
    fs.writeFileSync(file, written);
    appendRecord(root, change);
    return codeOf(() => {
      open.project = new Project(root);
      open.project.close();
    });
  };
  assert.match(failure({ type: "Accepted", schema: 2, data }), /Cannot replay .*Review conflict/);
  const elsewhere = [
    { type: "Accepted", data: { ...data, attempt: "R3" } },
    { type: "Rejected", data: { ...data, attempt: "R3" } },
    { type: "BindingDecisionWithdrawn", data },
  ];
  for (const change of elsewhere) assert.equal(failure({ ...change, schema: 3 }), "PROJECT_TOO_NEW", change.type);
  assert.equal(failure({ type: "Accepted", schema: 3, data }), "ok");
});

test("a withdrawn rejection leaves the published result, and the candidate can be decided again", t => {
  const { project } = setup(t);
  decide(project, "R1", "Accepted", "a1");
  const rejected = decide(project, "R2", "Rejected", "r2");
  const before = project.graphSnapshot().nodes.find(n => n.id === "binding:" + bindingId);
  const receipt = project.withdrawDecision(withdrawal(project, rejected, "w2"));
  assert.equal(receipt.previousDecision, "Rejected");
  assert.equal(stateOf(project).accepted, "R1");
  assert.equal(project.accepted, "R1");
  assert.equal(attemptOf(project, "R1").published, true);
  assert.equal(attemptOf(project, "R2").review, "Withdrawn");
  assert.deepEqual(
    project.graphSnapshot().nodes.find(n => n.id === "binding:" + bindingId),
    before,
  );
  decide(project, "R2", "Rejected", "r3");
  assert.equal(attemptOf(project, "R2").review, "Rejected");
  assert.equal(
    codeOf(() => decide(project, "R2", "Accepted", "a2")),
    "REVIEW_CONFLICT",
    "decided once more",
  );
});

test("only the decision in force can be withdrawn, once, and against the binding that the user saw", t => {
  const { project } = setup(t);
  const replaced = decide(project, "R1", "Accepted", "a1");
  const accepted = decide(project, "R2", "Accepted", "a2");
  const rejected = decide(project, "R3", "Rejected", "r3");
  const count = project.events.length;
  const tryWith = (receipt: Receipt, more: Record<string, unknown> = {}, requestId = "x") =>
    codeOf(() => project.withdrawDecision(withdrawal(project, receipt, requestId, more)));
  const refused: Array<[string, Receipt, Record<string, unknown>]> = [
    ["an acceptance that a later one replaced", replaced, {}],
    ["another accepted candidate was seen", accepted, { expectedAccepted: "R1" }],
    ["none was seen", rejected, { expectedAccepted: null }],
    ["another target was seen", accepted, { expectedTarget: "other" }],
    ["the decision on another candidate", accepted, { withdrawnEventId: rejected.eventId }],
    ["no such event", accepted, { withdrawnEventId: "nope" }],
    ["an event that is no decision", accepted, { withdrawnEventId: project.events[0].eventId }],
    ["a candidate without a decision", accepted, { candidate: "R4" }],
    ["no such candidate", accepted, { candidate: "zz" }],
    ["another binding", accepted, { bindingId: "other.binding" }],
  ];
  for (const [what, receipt, more] of refused) assert.equal(tryWith(receipt, more), "REVIEW_CONFLICT", what);
  for (const reason of [undefined, "", " \n", "x".repeat(2049), 5])
    assert.equal(tryWith(accepted, { reason }), "INVALID_REQUEST", String(reason));
  assert.equal(tryWith(accepted, { later: 1 }), "INVALID_REQUEST");
  assert.equal(tryWith(accepted, { projectId: "other" }), "PROJECT_MISMATCH");
  assert.equal(project.events.length, count, "a refused withdrawal appends nothing");

  const command = withdrawal(project, accepted, "w2", { reason: "x".repeat(2048) });
  const receipt = project.withdrawDecision(command);
  assert.deepEqual(project.withdrawDecision(command), receipt, "a repeated request gets its receipt");
  assert.equal(project.events.length, count + 1);
  assert.equal(
    codeOf(() => project.withdrawDecision({ ...command, reason: "Other" })),
    "REQUEST_ID_REUSED",
  );
  assert.equal(tryWith(accepted, {}, "w3"), "REVIEW_CONFLICT", "a second withdrawal is another request");
  assert.equal(
    codeOf(() => decide(project, "R4", "Rejected", "w2")),
    "REQUEST_ID_REUSED",
  );
  assert.throws(
    () => project.withdrawDecision(withdrawal(project, accepted, "w4")),
    (error: ServiceError) => {
      assert.deepEqual(error.failure.details, {
        projectId: project.projectId,
        bindingId,
        target: project.target,
        accepted: null,
        sequence: count + 1,
        candidate: "R2",
        review: "pending",
      });
      return true;
    },
  );

  // An old receipt does not withdraw the decision that came after it.
  const again = decide(project, "R2", "Accepted", "a4");
  assert.equal(tryWith(accepted, {}, "w5"), "REVIEW_CONFLICT");
  assert.equal(tryWith(again, {}, "w5"), "ok");
});

test("the journal takes no withdrawal that names its decision wrongly or has no reason", t => {
  const { project } = setup(t);
  const { seq, eventId } = decide(project, "R1", "Accepted", "a1");
  const data = {
    attempt: "R1",
    withdrawnEventId: eventId,
    withdrawnSeq: seq,
    previousDecision: "Accepted",
    ...expected(project, bindingId),
    reason: "Wrong",
  };
  const commit = (more: Record<string, unknown>) =>
    codeOf(() => project.commit({ requestId: "w", type: "BindingDecisionWithdrawn", data: { ...data, ...more } }));
  for (const more of [{ withdrawnSeq: seq - 1 }, { previousDecision: "Rejected" }, { reason: " " }, { reason: null }])
    assert.equal(commit(more), "INVALID_REQUEST", JSON.stringify(more));
  assert.equal(commit({}), "ok");
});

test('"Needs You" shows a withdrawn candidate only while it is current', t => {
  const { project } = setup(t);
  const { target } = project;
  const accepted = decide(project, "R1", "Accepted", "a1");
  const rejected = decide(project, "R2", "Rejected", "r2");
  assert.deepEqual(waiting(project), ["R0", "R3", "R4", "R5", "R6"]);
  project.withdrawDecision(withdrawal(project, rejected, "w2"));
  assert.deepEqual(waiting(project), ["R0", "R2", "R3", "R4", "R5", "R6"]);
  assert.equal(project.pendingInboxItems().find(i => i.targetAttemptId === "R2")?.payload.eligible, true);

  const change = (requestId: string, to: string) =>
    project.commit({ requestId, type: "TargetChanged", data: { target: to } });
  change("t2", project.json({ k: 9 }));
  project.withdrawDecision(withdrawal(project, accepted, "w1"));
  // Those that were never decided stay, as before.
  assert.deepEqual(waiting(project), ["R0", "R3", "R4", "R5", "R6"]);
  assert.equal(attemptOf(project, "R1").review, "Withdrawn");
  assert.equal(
    codeOf(() => decide(project, "R1", "Accepted", "a2")),
    "CANDIDATE_INELIGIBLE",
  );
  change("t3", target);
  assert.deepEqual(waiting(project), ["R0", "R1", "R2", "R3", "R4", "R5", "R6"]);
});

test("what depends on the binding becomes stale when its acceptance is withdrawn, not when a rejection is", t => {
  const { project } = setup(t);
  const root = "binding:" + bindingId;
  const accepted = decide(project, "R1", "Accepted", "a1");
  const rejected = decide(project, "R2", "Rejected", "r2");
  const record = (nodeId: string, kind: string, targetId: string, edge = "dependsOn", data = {}) =>
    project.commit({
      requestId: nodeId,
      type: "EpistemicNodeRecorded",
      data: { nodeId, kind, label: nodeId, data, edges: [{ kind: edge, targetId }] },
    });
  record("claim:a", "claim", root);
  record("claim:b", "claim", "claim:a", "derivedFrom");
  record("dead:a", "dead_end", root);
  record("text:live", "manuscript_fragment", root, "binds_manuscript");
  record("text:old", "manuscript_fragment", root, "binds_manuscript", { historical: true });
  record("claim:other", "claim", "attempt:R1");
  const freshness = () =>
    Object.fromEntries(
      project
        .graphSnapshot()
        .nodes.filter(n => /^(claim|dead|text|attempt:R1)/.test(n.id))
        .map(n => [n.id, n.freshness]),
    );
  const before = freshness();
  project.withdrawDecision(withdrawal(project, rejected, "w2"));
  assert.deepEqual(freshness(), before);
  const { seq } = project.withdrawDecision(withdrawal(project, accepted, "w1"));
  assert.deepEqual(freshness(), { ...before, "claim:a": "stale", "claim:b": "stale", "text:live": "stale" });
  assert.deepEqual(project.staleExplanation("claim:b"), {
    nodeId: "claim:b",
    reason: `Acceptance of R1 on binding ${bindingId} was withdrawn`,
    rootCauseNodeId: root,
    rootCauseSeq: seq,
    edgePath: [
      { from: "claim:a", to: root, kind: "dependsOn" },
      { from: "claim:b", to: "claim:a", kind: "derivedFrom" },
    ],
    markedAtSeq: seq,
  });
  // The result itself did not change.
  assert.equal(project.staleExplanation("attempt:R1"), null);
  assert.equal(
    codeOf(() => decide(project, "R1", "Accepted", "a2")),
    "ok",
  );
});

test("the live citations of the withdrawn result become stale, and it can still be accepted again", t => {
  const { root, project, open, reopen } = setup(t);
  const cite = (nodeId: string, targetId: string, data = {}, kind = "manuscript_fragment", edge = "binds_manuscript") =>
    project.commit({
      requestId: nodeId,
      type: "EpistemicNodeRecorded",
      data: { nodeId, kind, label: nodeId, data, edges: [{ kind: edge, targetId }] },
    });
  decide(project, "R1", "Accepted", "a1");
  cite("text:before", "artifact:R1:T");
  const accepted = decide(project, "R2", "Accepted", "a2");
  cite("text:live", "artifact:R2:T");
  cite("export:live", "text:live", {}, "publication", "derivedFrom");
  cite("text:historical", "artifact:R2:T", { historical: true });
  cite("comparison:c", "artifact:R2:T", {}, "evidence", "derivedFrom");
  cite("text:compares", "comparison:c");
  cite("text:compared", "comparison:c", {}, "manuscript_fragment", "historicalReference");
  const of = (p: Project) =>
    Object.fromEntries(
      p
        .graphSnapshot()
        .nodes.filter(n => /^(text|export|comparison|artifact:R2|attempt:R2)/.test(n.id))
        .map(n => [n.id, n.freshness]),
    );
  const before = of(project);
  assert.deepEqual([...new Set(Object.values(before))], ["current"]);

  const { seq } = project.withdrawDecision(withdrawal(project, accepted, "w2"));
  const stale = { "text:live": "stale", "export:live": "stale", "text:compares": "stale" };
  assert.deepEqual(of(project), { ...before, ...stale });
  assert.deepEqual(project.staleExplanation("text:live"), {
    nodeId: "text:live",
    reason: `Acceptance of R2 on binding ${bindingId} was withdrawn`,
    rootCauseNodeId: "binding:" + bindingId,
    rootCauseSeq: seq,
    edgePath: [{ from: "text:live", to: "artifact:R2:T", kind: "binds_manuscript" }],
    markedAtSeq: seq,
  });

  // An edited text still cites the withdrawn result. One that cites a result without a decision is as before.
  cite("text:edited", "artifact:R2:T");
  cite("text:compares-again", "comparison:c");
  cite("text:pending", "artifact:R3:T");
  const rejected = decide(project, "R4", "Rejected", "r4");
  project.withdrawDecision(withdrawal(project, rejected, "w4"));
  cite("text:never-accepted", "artifact:R4:T");
  const edited = {
    "text:edited": "stale",
    "text:compares-again": "stale",
    "text:pending": "current",
    "text:never-accepted": "current",
  };
  assert.deepEqual(of(project), { ...before, ...stale, ...edited });
  for (const id of ["text:edited", "text:compares-again"])
    assert.equal(project.staleExplanation(id)?.rootCauseNodeId, "binding:" + bindingId, id);

  // A checkpoint and an index of the build before are not taken over: it did not mark the citations.
  const live = of(project);
  project.close();
  const adept = path.join(root, ".adept");
  const checkpoint = path.join(adept, "snapshot-head.json");
  const saved = JSON.parse(fs.readFileSync(checkpoint, "utf8"));
  for (const [, node] of saved.state.nodes) if (node.freshness === "stale") node.freshness = "current";
  fs.writeFileSync(checkpoint, JSON.stringify({ ...saved, schema: "v063b-withdrawn" }));
  const db = new DatabaseSync(path.join(adept, "index.sqlite"));
  db.exec("UPDATE graph_nodes SET freshness = 'current'");
  db.close();
  open.project = new Project(root);
  assert.equal(open.project.lastOpenMode, "incremental");
  assert.deepEqual(of(open.project), live);
  open.project.close();
  const rows = tables(root)["graph_nodes ORDER BY id"] as Array<{ id: string; freshness: string }>;
  assert.equal(rows.find(r => r.id === "text:live")?.freshness, "stale");

  assert.equal(
    codeOf(() => decide(reopen(), "R2", "Accepted", "a3")),
    "ok",
  );
  assert.equal(attemptOf(open.project, "R2").published, true);
});

/** A second binding with result `M1`, besides those of the default one. */
function seedTwoBindings(project: Project) {
  seedResults(project);
  const target = project.json({ mass: 1 });
  const source = project.put(Buffer.from("mass solver"));
  const environment = project.json({ runtime: "test" });
  project.commit({ requestId: "mass/target", type: "BindingTargetChanged", data: { bindingId: "mass", target } });
  project.commit({
    requestId: "M1/run",
    type: "RunRequested",
    data: { attempt: "M1", bindingId: "mass", target, source, environment },
  });
  const like = project.results.get("R1");
  assert.ok(like);
  project.finishV2("M1/finish", {
    ...like,
    bindingId: "mass",
    attempt: { attemptId: "M1", inputRevision: target, source, environment },
    sourceDigest: source,
    environmentDigest: environment,
    execution: { ...like.execution!, sourceDigest: source, environmentDigest: environment },
    reproducibility: { ...like.reproducibility, environmentDigest: environment },
  });
}

test("a withdrawal on one binding leaves the others", t => {
  const { project } = setup(t, seedTwoBindings);
  decide(project, "R1", "Accepted", "a1");
  const mass = decide(project, "M1", "Accepted", "m1", "mass");
  project.withdrawDecision(withdrawal(project, mass, "w1"));
  assert.equal(project.events.at(-1)?.data.bindingId, "mass");
  assert.deepEqual([project.bindings.get("mass")?.accepted, stateOf(project).accepted], [null, "R1"]);
  assert.deepEqual([project.accepted, project.summary().accepted], ["R1", "R1"]);
  assert.deepEqual([project.decisions.get("R1"), project.decisions.has("M1")], ["Accepted", false]);
  const { bindingAccepted, review, published } = attemptOf(project, "M1");
  assert.deepEqual([bindingAccepted, review, published], [null, "Withdrawn", false]);
  assert.equal(project.compare("M1", "M1").acceptedAttempt, null, "not the one of the default binding");
  assert.ok(waiting(project).includes("M1"));
});

/** The tables of the index that are made from the state. */
function tables(root: string) {
  const db = new DatabaseSync(path.join(root, ".adept", "index.sqlite"), { readOnly: true });
  try {
    return Object.fromEntries(
      ["graph_nodes ORDER BY id", "graph_edges ORDER BY id", "bindings ORDER BY binding_id"].map(of => [
        of,
        db.prepare("SELECT * FROM " + of).all(),
      ]),
    );
  } finally {
    db.close();
  }
}

test("a replay of the journal gives the state and the SQLite tables of the live project", t => {
  const { root, open, reopen } = setup(t, seedTwoBindings);
  const file = (name: string) => path.join(root, ".adept", name);
  const caches = ["snapshot-head.json", "index.sqlite"];
  // The caches from before the withdrawals.
  let project = reopen();
  project.close();
  for (const name of caches) fs.copyFileSync(file(name), file(name) + ".before");
  project = reopen();

  decide(project, "R1", "Accepted", "a1");
  const second = decide(project, "R2", "Accepted", "a2");
  project.withdrawDecision(withdrawal(project, second, "w2"));
  const again = decide(project, "R2", "Accepted", "a3");
  project.withdrawDecision(withdrawal(project, again, "w3", { reason: "Once more" }));
  decide(project, "R2", "Accepted", "a4");
  const mass = decide(project, "M1", "Accepted", "m1", "mass");
  project.withdrawDecision(withdrawal(project, mass, "w4"));
  // The last events publish nothing, so that no later one writes the row of the binding for them.
  const rejected = decide(project, "R3", "Rejected", "r3");
  project.withdrawDecision(withdrawal(project, rejected, "w5"));

  // As JSON: a field that is undefined in memory is left out of the checkpoint.
  const everything = (p: Project) =>
    JSON.parse(
      JSON.stringify({
        summary: p.summary(),
        graph: p.graphSnapshot(),
        stale: p.listStaleExplanations(),
        inbox: p.pendingInboxItems(),
        decisions: [...p.decisions],
        receipts: ["a2", "w2", "a3", "w3", "w4", "w5"].map(id => p.receipt(p.projectId, id)),
      }),
    );
  const live = everything(project);
  project.close();
  const liveTables = tables(root);
  const check = (how: string, method: string, replayed: number) => {
    project = open.project = new Project(root);
    assert.deepEqual([project.warmStartMethod, project.replayedIntoIndex], [method, replayed], how);
    assert.deepEqual(everything(project), live, how);
    project.close();
    assert.deepEqual(tables(root), liveTables, how);
  };
  check("checkpoint", "snapshot-delta", 0);
  for (const name of caches) fs.copyFileSync(file(name) + ".before", file(name));
  check("checkpoint from before", "snapshot-delta", 10);
  fs.rmSync(file("snapshot-head.json"));
  check("index only", "full-replay", 0);
  for (const name of caches) fs.rmSync(file(name));
  check("journal only", "full-replay", live.summary.sequence);
  const archive = path.join(root, "copy.json");
  project = open.project = new Project(root);
  project.archive(archive);
  const copy = new Project((Project.restore(archive, path.join(root, "copy")), path.join(root, "copy")));
  const { projectRoot: _, ...first } = copy.pendingInboxItems()[0];
  assert.equal(first.projectId, project.projectId);
  assert.deepEqual([copy.summary(), copy.graphSnapshot()], [live.summary, live.graph]);
  copy.close();
});
