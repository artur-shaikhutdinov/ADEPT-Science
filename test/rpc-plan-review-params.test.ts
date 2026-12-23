// The params of the plan gate and review methods (R2 step 2, #62): what the web client, its review outbox and the CLI
// send, and odd input. A row is one request and its outcome, "ok" or the failure code.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import type { ReviewObjection } from "../packages/contracts/src/index.ts";
import type { Project } from "../packages/storage/src/index.ts";
import { rpcHost, seedTurn, type Meta, type Row } from "./rpc-fixture.ts";

type TestContext = { after: (fn: () => unknown) => void };

const STEPS = [{ id: "step-1", description: "Change k" }];
const PLANS = 30;
const OBJECTIONS = 20;

/** Pending plans `p0`, `p1`, … of session `s1` in `thread-a`. */
function seedPlans(project: Project) {
  seedTurn(project);
  for (let i = 0; i < PLANS; i++) {
    project.commit({
      requestId: `plan/p${i}/rev-1`,
      type: "PlanProposed",
      data: {
        plan: {
          planId: `p${i}`,
          threadId: "thread-a",
          sessionId: "s1",
          turnId: "t1",
          taskId: "task-1",
          taskPrompt: "Change k",
          taskPromptDigest: "d".repeat(64),
          planDigest: "e".repeat(64),
          revision: 1,
          title: "Plan",
          summary: "Summary",
          steps: STEPS,
          status: "pending",
          createdAt: "2026-12-23T00:00:00.000Z",
        },
      },
    });
  }
}

/** Results `R0`, `R1`, … without a decision, and review `rev-0` of `R0` with open objections `o0`, `o1`, … */
function seedResults(project: Project) {
  const source = project.put(Buffer.from("dummy solver"));
  const target = project.json({ k: 4 });
  const environment = project.json({ runtime: "test" });
  project.commit({ requestId: "target", type: "TargetChanged", data: { target } });
  for (let i = 0; i < 6; i++) {
    const attempt = `R${i}`;
    project.commit({
      requestId: `${attempt}/run`,
      type: "RunRequested",
      data: { attempt, target, source, environment },
    });
    project.finishV2(`${attempt}/finish`, {
      schema: 2,
      attempt: { attemptId: attempt, inputRevision: target, source, environment },
      bindingId: "oscillator.period",
      sourceDigest: source,
      environmentDigest: environment,
      inputDigests: {},
      primaryArtifactId: "T",
      artifacts: [
        {
          artifactSchemaVersion: 2,
          artifactId: "T",
          kind: "quantity",
          label: "T",
          unit: "s",
          value: Math.PI,
          digest: project.put(Buffer.from("<svg/>")),
        },
      ],
      execution: {
        engineId: "adept.script.node",
        engineVersion: process.version,
        entrypoint: "fixture.mjs",
        sourceDigest: source,
        environmentDigest: environment,
      },
      reproducibility: {
        criterion: "numerical",
        atol: 1e-9,
        rtol: 1e-9,
        conditions: ["deterministic_local"],
        environmentDigest: environment,
        seeds: {},
        knownNondeterminism: [],
      },
      checks: [{ name: "reference", criterion: "absolute error", observed: 0, passed: true }],
    });
  }
  project.recordAdversarialReview("rev-0/record", {
    reviewId: "rev-0",
    attempt: "R0",
    reviewerProfileId: "human",
    verdict: "request-changes",
    summary: "Look again",
    objections: Array.from({ length: OBJECTIONS }, (_, i) => ({
      objectionId: `o${i}`,
      severity: "note" as const,
      category: "units" as const,
      summary: "Unit",
    })),
  });
}

const fileCount = (root: string) =>
  fs.readdirSync(path.join(root, ".adept", "objects"), { recursive: true, withFileTypes: true }).filter(e => e.isFile())
    .length;

const mockProfile = (id: string) => ({
  profile: {
    id,
    name: "Mock",
    executable: process.execPath,
    arguments: [MOCK_ACP_SCRIPT],
    envRefs: [],
    tier: "experimental",
  },
});

/** The project, wrong in the same ways for every method. */
const projectRows = (valid: Record<string, unknown>): Row[] => [
  ["no project", valid, undefined, "INVALID_REQUEST"],
  ["project of another type", { ...valid, projectId: 5 }, undefined, "INVALID_REQUEST"],
  ["unknown project", valid, { projectId: "nope" }, "PROJECT_NOT_OPEN"],
  ["unknown project, no params", undefined, { projectId: "nope" }, "PROJECT_NOT_OPEN"],
  ["unknown project, params that are not an object", "x", { projectId: "nope" }, "PROJECT_NOT_OPEN"],
];

test("harness.plan.list: the project and the optional filters", async t => {
  const { root, projectId, check, send } = await rpcHost(t, seedPlans);
  const meta = { projectId };
  await check("harness.plan.list", [
    ["as the web sends it", {}, meta, "ok"],
    ["no params", undefined, meta, "ok"],
    ["project in params", { projectId }, undefined, "ok"],
    ["project by root", { projectId: root }, undefined, "ok"],
    ["unknown fields", { later: 1, projectId: 5 }, meta, "ok"],
    ["sessionId of another type", { sessionId: 5 }, meta, "ok"],
    ["threadId of another type", { threadId: ["thread-a"] }, meta, "ok"],
    ["params that are not an object", "x", meta, "ok"],
    ...projectRows({}),
  ]);
  const count = async (params: unknown) => (await send("harness.plan.list", params, meta)).plans.length;
  assert.equal(await count({ sessionId: "s1", threadId: "thread-a" }), PLANS);
  assert.equal(await count({ threadId: "thread-b" }), 0);
  assert.equal(await count({ sessionId: "s2" }), 0);
  for (const empty of ["", null]) assert.equal(await count({ sessionId: empty, threadId: empty }), PLANS);
});

test("harness.plan.approve: plan, expected revision and digest, session, reason", async t => {
  const { projectId, check, send, journal } = await rpcHost(t, seedPlans);
  const meta = { projectId };
  await send("harness.profile.register", mockProfile("acp:mock"));
  const { sessionId } = await send(
    "harness.session.start",
    { profileId: "acp:mock", permissionMode: "supervised", allowUnverifiedAuth: true },
    meta,
  );
  const expected = { expectedRevision: 1, expectedDigest: "e".repeat(64) };
  await check("harness.plan.approve", [
    ["as the web sends it", { planId: "p0", sessionId, ...expected }, meta, "ok"],
    ["no expectations (older web)", { planId: "p1", sessionId }, meta, "ok"],
    ["null fields", { planId: "p2", sessionId, reason: null, approvedBy: null, expectedRevision: null }, meta, "ok"],
    ["null and empty digest", { planId: "p3", sessionId, expectedDigest: null }, meta, "ok"],
    ["empty strings", { planId: "p4", sessionId, expectedDigest: "", reason: "", approvedBy: "" }, meta, "ok"],
    ["unknown fields and request ID", { planId: "p5", sessionId, later: 1, requestId: 5 }, meta, "ok"],
    ["no live session of the plan", { planId: "p6" }, meta, "REVIEW_CONFLICT"],
    ["empty session means the plan's session", { planId: "p6", sessionId: "" }, meta, "REVIEW_CONFLICT"],
    ["another revision", { planId: "p6", sessionId, expectedRevision: 2 }, meta, "REVIEW_CONFLICT"],
    ["another digest", { planId: "p6", sessionId, expectedDigest: "x" }, meta, "REVIEW_CONFLICT"],
    ["approved before", { planId: "p0", sessionId }, meta, "REVIEW_CONFLICT"],
    ["approved before, wrong reason", { planId: "p0", sessionId, reason: 5 }, meta, "REVIEW_CONFLICT"],
    ["no plan", { sessionId }, meta, "INVALID_REQUEST"],
    ["unknown plan", { planId: "zz", sessionId }, meta, "INVALID_REQUEST"],
    ["plan of another type", { planId: 5, sessionId }, meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["plan in an array", { planId: ["p7"], sessionId }, meta, "ok"],
    ["revision as text, wrong", { planId: "p8", sessionId, expectedRevision: "2" }, meta, "ok"],
    ["digest of another type", { planId: "p9", sessionId, expectedDigest: ["x"] }, meta, "ok"],
    ["reason of another type", { planId: "p10", sessionId, reason: { x: 1 } }, meta, "ok"],
    ["approvedBy of another type", { planId: "p11", sessionId, approvedBy: 5 }, meta, "ok"],
    ["session of another type", { planId: "p12", sessionId: [sessionId] }, meta, "REVIEW_CONFLICT"],
    ...projectRows({ planId: "p12" }),
  ]);

  // The host computes the scope: what a client sends for it, or for the permissions, changes nothing.
  const forged = {
    taskPromptDigest: "f".repeat(64),
    planDigest: "f".repeat(64),
    revision: 9,
    taskId: "other",
    threadId: "thread-b",
    permissionMode: "full",
  };
  const approved = await send(
    "harness.plan.approve",
    {
      planId: "p13",
      sessionId,
      ...forged,
      approvalScope: { ...forged, sessionId: "s2" },
      approvedBy: "alice",
      reason: "go",
    },
    meta,
  );
  const { approvedAt, ...scope } = approved.approvalScope;
  assert.ok(Date.parse(approvedAt));
  assert.deepEqual(scope, {
    projectId,
    threadId: "thread-a",
    sessionId,
    taskId: "task-1",
    planId: "p13",
    revision: 1,
    planDigest: "e".repeat(64),
    taskPromptDigest: "d".repeat(64),
    approvedBy: "alice",
  });
  assert.equal(approved.reason, "go");
  const last = journal().at(-1);
  assert.deepEqual(last?.data.approvalScope, approved.approvalScope);
  assert.equal(last?.data.permissionMode, undefined);
});

test("harness.plan.reject: plan and reason", async t => {
  const { projectId, check, send, journal } = await rpcHost(t, seedPlans);
  const meta = { projectId };
  await check("harness.plan.reject", [
    ["as the web sends it", { planId: "p0" }, meta, "ok"],
    ["null reason, unknown fields", { planId: "p1", reason: null, later: 1, decidedBy: "x" }, meta, "ok"],
    ["no plan", {}, meta, "INVALID_REQUEST"],
    ["unknown plan", { planId: "zz" }, meta, "INVALID_REQUEST"],
    ["plan of another type", { planId: 5 }, meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["plan in an array", { planId: ["p2"] }, meta, "ok"],
    ["reason of another type", { planId: "p3", reason: 5 }, meta, "ok"],
    ...projectRows({ planId: "p4" }),
  ]);
  const rejected = await send("harness.plan.reject", { planId: "p5", reason: " no " }, meta);
  assert.equal(rejected.status, "rejected");
  assert.equal(journal().at(-1)?.data.reason, " no ");
});

test("harness.plan.revise: plan, steps, summary and title", async t => {
  const { projectId, check, send } = await rpcHost(t, seedPlans);
  const meta = { projectId };
  await check("harness.plan.revise", [
    ["as the web sends it", { planId: "p0", steps: STEPS }, meta, "ok"],
    ["with a summary", { planId: "p0", steps: STEPS, summary: "New" }, meta, "ok"],
    ["null and empty texts", { planId: "p0", steps: STEPS, summary: null, title: "" }, meta, "ok"],
    [
      "a step with files and unknown fields",
      { planId: "p1", steps: [{ ...STEPS[0], targetFiles: ["a.py"], x: 1 }] },
      meta,
      "ok",
    ],
    ["a step without an ID", { planId: "p1", steps: [{ description: "Change k" }] }, meta, "ok"],
    [
      "a step with null fields",
      { planId: "p1", steps: [{ id: null, description: "x", targetFiles: null }] },
      meta,
      "ok",
    ],
    ["a step without a description", { planId: "p1", steps: [{ id: "a" }] }, meta, "ok"],
    ["no plan", { steps: STEPS }, meta, "INVALID_REQUEST"],
    ["unknown plan", { planId: "zz", steps: STEPS }, meta, "INVALID_REQUEST"],
    ["no steps", { planId: "p2" }, meta, "INVALID_REQUEST"],
    ["empty steps", { planId: "p2", steps: [] }, meta, "INVALID_REQUEST"],
    ["steps of another type", { planId: "p2", steps: "Change k" }, meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["a null step", { planId: "p2", steps: [null] }, meta, "SERVICE_ERROR"],
    ["steps as texts", { planId: "p3", steps: ["Change k"] }, meta, "ok"],
    ["step ID of another type", { planId: "p4", steps: [{ id: 1, description: "x" }] }, meta, "ok"],
    ["description of another type", { planId: "p5", steps: [{ id: "a", description: 5 }] }, meta, "ok"],
    ["files of another type", { planId: "p6", steps: [{ ...STEPS[0], targetFiles: "a.py" }] }, meta, "ok"],
    ["summary of another type", { planId: "p7", steps: STEPS, summary: 5 }, meta, "ok"],
    ["title of another type", { planId: "p8", steps: STEPS, title: ["x"] }, meta, "ok"],
    ...projectRows({ planId: "p9", steps: STEPS }),
  ]);
  const revised = await send(
    "harness.plan.revise",
    {
      planId: "p10",
      steps: [{ description: " a " }, { id: "b", description: "b", targetFiles: ["a.py"], x: 1 }],
      title: " T ",
    },
    meta,
  );
  assert.equal(revised.revision, 2);
  assert.equal(revised.title, "T");
  assert.equal(revised.summary, "Summary");
  assert.deepEqual(revised.steps, [
    { id: "step-1", description: "a" },
    { id: "b", description: "b", targetFiles: ["a.py"] },
  ]);
  assert.equal(revised.taskPromptDigest, "d".repeat(64));
});

test("review.submit: the command names its project and request itself", async t => {
  const { root, projectId, check, send, outcome, journal } = await rpcHost(t, seedResults);
  const meta = { projectId };
  const { target } = await send("project.inspect", {}, meta);
  const command = (candidate: string, requestId: string, more = {}) => ({
    projectId,
    requestId,
    bindingId: "oscillator.period",
    candidate,
    decision: "Rejected",
    expectedAccepted: null,
    expectedTarget: target,
    reason: "NaN",
    ...more,
  });
  const without = (key: string) => ({ ...command("R5", "x"), [key]: undefined });
  await check("review.submit", [
    ["as the web sends it", command("R0", "q0"), { projectId, requestId: "q0" }, "ok"],
    ["the same again", command("R0", "q0"), { projectId, requestId: "q0" }, "ok"],
    ["all in params (tests, scripts)", command("R1", "q1"), undefined, "ok"],
    ["no binding", command("R2", "q2", { bindingId: undefined }), meta, "ok"],
    ["project only in meta", command("R3", "q3", { projectId: undefined }), meta, "ok"],
    ["project by root in meta", command("R4", "q4", { projectId: undefined }), { projectId: root }, "ok"],
    // An outbox entry from before reasons were required (FUN-02): the web clears it on this code.
    ["a legacy rejection without a reason", without("reason"), { projectId, requestId: "x" }, "INVALID_REQUEST"],
    ["a blank reason", command("R5", "x", { reason: " " }), meta, "INVALID_REQUEST"],
    ["a null reason", command("R5", "x", { reason: null }), meta, "INVALID_REQUEST"],
    ["a reason to accept", command("R5", "x", { decision: "Accepted" }), meta, "INVALID_REQUEST"],
    ["an unknown field", command("R5", "x", { later: 1 }), meta, "INVALID_REQUEST"],
    ["an unknown decision", command("R5", "x", { decision: "accept" }), meta, "INVALID_REQUEST"],
    ["no candidate", without("candidate"), meta, "INVALID_REQUEST"],
    ["no expected target", without("expectedTarget"), meta, "INVALID_REQUEST"],
    ["no expected accepted", without("expectedAccepted"), meta, "INVALID_REQUEST"],
    ["no request ID", without("requestId"), meta, "INVALID_REQUEST"],
    ["request ID only in meta", without("requestId"), { projectId, requestId: "x" }, "INVALID_REQUEST"],
    ["project of another type in params", command("R5", "x", { projectId: 5 }), meta, "INVALID_REQUEST"],
    ["another project in params", command("R5", "x", { projectId: "other" }), meta, "PROJECT_MISMATCH"],
    ["project by root in params", command("R5", "x", { projectId: root }), undefined, "PROJECT_MISMATCH"],
    ["another target", command("R5", "x", { expectedTarget: "other" }), meta, "REVIEW_CONFLICT"],
    ["decided before", command("R0", "x"), meta, "REVIEW_CONFLICT"],
    ["request ID used before", command("R5", "q0"), meta, "REQUEST_ID_REUSED"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["unknown project", command("R5", "x"), { projectId: "nope" }, "PROJECT_NOT_OPEN"],
  ]);
  // The request ID in params counts, and texts are trimmed.
  await send("review.submit", command(" R5 ", " q5 "), { projectId, requestId: "other" });
  assert.equal(journal().at(-1)?.requestId, "q5");
  assert.equal(journal().at(-1)?.data.attempt, "R5");

  // The web keeps an outbox entry on PROJECT_NOT_OPEN and clears it on INVALID_REQUEST. An entry of a closed project may
  // have been committed, and its receipt cannot be read now: a legacy rejection must stay in the outbox too.
  await send("host.projects.close", {}, meta);
  assert.equal(await outcome("review.submit", without("reason"), { projectId, requestId: "x" }), "PROJECT_NOT_OPEN");
});

test("review.record: a review made outside the host", async t => {
  const { root, projectId, check, send, journal } = await rpcHost(t, seedResults);
  const meta = { projectId };
  const review = (reviewId: string, more = {}) => ({
    reviewId,
    attempt: "R0",
    reviewerProfileId: "human",
    verdict: "approve",
    summary: "Fine",
    ...more,
  });
  const nulls = {
    bindingId: null,
    evidencePacketDigest: null,
    evidenceDigests: null,
    objections: null,
    requestId: null,
  };
  const models = { reviewerModel: null, requestedModel: null, resolvedModel: null };
  const objection = { objectionId: "n1", severity: "note", category: "units", summary: "Unit" };
  await check("review.record", [
    ["CLI review-record", review("r1"), meta, "ok"],
    ["with everything", review("r2", { projectId, objections: [objection], modelSelectionVerified: true }), meta, "ok"],
    ["null fields", review("r3", { ...nulls, ...models, reviewerSessionId: null }), meta, "ok"],
    ["empty digest and request ID", review("r4", { evidencePacketDigest: "", requestId: "" }), meta, "ok"],
    ["fields that the host sets", review("r5", { origin: "manual_import", summaryDigest: "x", later: 1 }), meta, "ok"],
    ["another origin", review("r6", { origin: 5 }), meta, "ok"],
    ["a forged dispatch", review("x", { origin: "harness_dispatch" }), meta, "INVALID_REQUEST"],
    ["no review ID", review("x", { reviewId: undefined }), meta, "INVALID_REQUEST"],
    ["used review ID", review("rev-0"), meta, "INVALID_REQUEST"],
    ["no attempt", review("x", { attempt: undefined }), meta, "INVALID_REQUEST"],
    ["unknown attempt", review("x", { attempt: "zz" }), meta, "ATTEMPT_NOT_FOUND"],
    ["unknown verdict", review("x", { verdict: "ok" }), meta, "INVALID_REQUEST"],
    ["wrong digest", review("x", { evidencePacketDigest: "x" }), meta, "INVALID_REQUEST"],
    ["wrong objection", review("x", { objections: [{ ...objection, severity: "x" }] }), meta, "INVALID_REQUEST"],
    ["null flag", review("x", { modelSelectionVerified: null }), meta, "INVALID_REQUEST"],
    ["request ID used before", review("x", { requestId: "target" }), meta, "REQUEST_ID_REUSED"],
    ["request ID of another type", review("x", { requestId: 5 }), meta, "INVALID_REQUEST"],
    [
      "request ID used before, wrong verdict",
      review("x", { requestId: "target", verdict: 5 }),
      meta,
      "REQUEST_ID_REUSED",
    ],
    ["empty summary", review("x", { summary: " " }), meta, "INVALID_REQUEST"],
    ["no summary", review("x", { summary: undefined }), meta, "SERVICE_ERROR"],
    ["summary of another type", review("x", { summary: 5 }), meta, "SERVICE_ERROR"],
    ["params that are not an object", "x", meta, "SERVICE_ERROR"],
    ...projectRows(review("x")),
  ]);
  // The journal keeps the fields as they came: a retry after an update must have the same fingerprint.
  const event = await send(
    "review.record",
    review(" r7 ", { summary: " Fine ", objections: [{ ...objection, objectionId: " n2 ", note: "x" }] }),
    { projectId, requestId: "rec-7" },
  );
  assert.equal(event.requestId, "rec-7");
  assert.equal(event.data.reviewId, " r7 ");
  assert.equal(event.data.summary, " Fine ");
  assert.equal(event.data.origin, "manual_import");
  assert.deepEqual(event.data.objections, [{ ...objection, objectionId: " n2 ", note: "x" }]);
  assert.deepEqual(journal().at(-1), event);
  // The summary is stored before the review is checked.
  const files = fileCount(root);
  await check("review.record", [
    ["wrong", review("x", { verdict: "ok", summary: "Not stored" }), meta, "INVALID_REQUEST"],
  ]);
  assert.equal(fileCount(root), files + 1);
});

test("review.packet.preview: attempt and binding", async t => {
  const { projectId, check, send } = await rpcHost(t, seedResults);
  const meta = { projectId };
  await check("review.packet.preview", [
    ["as the web sends it", { attempt: "R0", bindingId: "oscillator.period" }, meta, "ok"],
    ["no binding", { attempt: "R0" }, meta, "ok"],
    ["null and unknown fields", { attempt: "R0", bindingId: null, later: 1, requestId: 5 }, meta, "ok"],
    ["blank binding", { attempt: "R0", bindingId: " " }, meta, "ok"],
    ["no attempt", {}, meta, "INVALID_REQUEST"],
    ["empty attempt", { attempt: "" }, meta, "INVALID_REQUEST"],
    ["unknown attempt", { attempt: "zz" }, meta, "SERVICE_ERROR"],
    ["blank attempt", { attempt: " " }, meta, "SERVICE_ERROR"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["attempt in an array", { attempt: ["R0"] }, meta, "ok"],
    ["attempt of another type", { attempt: 5 }, meta, "SERVICE_ERROR"],
    ["binding of another type", { attempt: "R0", bindingId: 5 }, meta, "ok"],
    ...projectRows({ attempt: "R0" }),
  ]);
  const preview = await send("review.packet.preview", { attempt: "R0", bindingId: " oscillator.period " }, meta);
  assert.equal(preview.bindingId, "oscillator.period");
  assert.equal(preview.digest, (await send("review.packet.preview", { attempt: "R0" }, meta)).digest);
});

test("review.dispatch: attempt, reviewer and the previewed packet", async t => {
  const { projectId, check, send, journal } = await rpcHost(t, seedResults);
  const meta = { projectId };
  await send("harness.profile.register", mockProfile("acp:reviewer"));
  const { digest } = await send("review.packet.preview", { attempt: "R0" }, meta);
  const dispatch = (more = {}) => ({ attempt: "R0", reviewerProfileId: "acp:reviewer", ...more });
  const events = journal().length;
  await check("review.dispatch", [
    ["no attempt", dispatch({ attempt: undefined }), meta, "INVALID_REQUEST"],
    ["attempt of another type", dispatch({ attempt: 5 }), meta, "INVALID_REQUEST"],
    ["unknown attempt", dispatch({ attempt: "zz" }), meta, "SERVICE_ERROR"],
    ["wrong binding", dispatch({ bindingId: "A B" }), meta, "INVALID_REQUEST"],
    ["null binding", dispatch({ bindingId: null }), meta, "INVALID_REQUEST"],
    ["unknown reviewer", dispatch({ reviewerProfileId: "zz" }), meta, "HARNESS_UNAVAILABLE"],
    ["reviewer name too long", dispatch({ reviewerProfileId: "z".repeat(129) }), meta, "INVALID_REQUEST"],
    ["model of another type", dispatch({ reviewerModel: 5 }), meta, "INVALID_REQUEST"],
    ["another packet", dispatch({ expectedPacketDigest: "0".repeat(64) }), meta, "REVIEW_CONFLICT"],
    ["wrong packet digest", dispatch({ expectedPacketDigest: "x" }), meta, "INVALID_REQUEST"],
    ["null packet digest", dispatch({ expectedPacketDigest: null }), meta, "INVALID_REQUEST"],
    ["directive of another type", dispatch({ testDirective: 5 }), meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ...projectRows(dispatch()),
  ]);
  assert.equal(journal().length, events, "no session and no review for a refused request");

  const sent = dispatch({ bindingId: "oscillator.period", expectedPacketDigest: digest, permissionMode: "full" });
  const first = await send("review.dispatch", { ...sent, reviewerModel: null, origin: "manual_import" }, meta);
  assert.equal(first.origin, "harness_dispatch");
  assert.equal(first.evidencePacketDigest, digest);
  const session = journal().find(e => e.type === "SessionStarted" && e.data.sessionId === first.reviewerSessionId);
  assert.equal(session?.data.permissionMode, "supervised", "a client cannot widen the reviewer's permissions");

  // Without a reviewer the one in the host settings is used, and none is an error.
  const configured = async (label: string, params: unknown, reviewer: string) => {
    const result = await send("review.dispatch", params, meta);
    assert.equal(result.reviewerProfileId, reviewer, label);
  };
  await send("host.config.update", { patch: { reviewerHarness: "acp:reviewer" } });
  await configured("no reviewer", { attempt: "R0" }, "acp:reviewer");
  await configured("blank reviewer", dispatch({ reviewerProfileId: " " }), "acp:reviewer");
  await configured("null reviewer", dispatch({ reviewerProfileId: null }), "acp:reviewer");
  await configured("reviewer of another type", dispatch({ reviewerProfileId: 5 }), "acp:reviewer");
  await send("review.dispatch", dispatch(), { projectId, requestId: "dispatch-1" });
  assert.equal(journal().at(-1)?.requestId, "dispatch-1");
});

test("review.dispatch checks its request ID only after the reviewer ran", async t => {
  const { projectId, check, send, journal } = await rpcHost(t, seedResults);
  await send("harness.profile.register", mockProfile("acp:reviewer"));
  const params = { attempt: "R0", reviewerProfileId: "acp:reviewer", requestId: 5 };
  await check("review.dispatch", [["request ID of another type", params, { projectId }, "INVALID_REQUEST"]]);
  assert.equal(journal().filter(e => e.type === "TurnStarted").length, 1);
});

test("review.objection.decide: objection, status, reason and the attempt that resolves it", async t => {
  const { projectId, check, send, journal } = await rpcHost(t, seedResults);
  const meta: Meta = { projectId };
  const decide = (objectionId: unknown, more = {}) => ({
    reviewId: "rev-0",
    objectionId,
    status: "waived",
    reason: "Known",
    ...more,
  });
  await check("review.objection.decide", [
    ["as the web sends it", decide("o0"), meta, "ok"],
    ["with an attempt", decide("o1", { status: "addressed", resolvedByAttempt: "R1" }), meta, "ok"],
    ["null fields, unknown fields", decide("o2", { resolvedByAttempt: null, requestId: null, later: 1 }), meta, "ok"],
    ["empty attempt and request ID", decide("o3", { resolvedByAttempt: "", requestId: "" }), meta, "ok"],
    ["unknown attempt", decide("o4", { resolvedByAttempt: "zz" }), meta, "ATTEMPT_NOT_FOUND"],
    ["blank attempt", decide("o4", { resolvedByAttempt: " " }), meta, "INVALID_REQUEST"],
    ["decided before", decide("o0"), { projectId, requestId: "again" }, "REVIEW_CONFLICT"],
    ["the same again", decide("o0"), meta, "ok"],
    ["request ID used before", decide("o4"), { projectId, requestId: "target" }, "REQUEST_ID_REUSED"],
    [
      "request ID used, wrong status",
      decide("o4", { status: 5 }),
      { projectId, requestId: "target" },
      "REQUEST_ID_REUSED",
    ],
    ["no objection", decide(undefined), meta, "INVALID_REQUEST"],
    ["unknown objection", decide("zz"), meta, "INVALID_REQUEST"],
    ["another review", decide("o4", { reviewId: "zz" }), meta, "INVALID_REQUEST"],
    ["unknown status", decide("o4", { status: "open" }), meta, "INVALID_REQUEST"],
    ["no reason", decide("o4", { reason: undefined }), meta, "INVALID_REQUEST"],
    ["blank reason", decide("o4", { reason: " " }), meta, "INVALID_REQUEST"],
    ["request ID of another type", decide("o4", { requestId: 5 }), meta, "INVALID_REQUEST"],
    ["params that are not an object", "x", meta, "INVALID_REQUEST"],
    ["objection in an array", decide(["o5"]), meta, "ok"],
    ["reason of another type", decide("o6", { reason: 5 }), meta, "ok"],
    ["attempt in an array", decide("o7", { resolvedByAttempt: ["R1"] }), meta, "ok"],
    ...projectRows(decide("o8")),
  ]);
  // The journal keeps the fields as they came.
  const event = await send("review.objection.decide", decide(" o9 ", { reason: " Known " }), meta);
  assert.equal(event.requestId, "objection/ o9 /waived");
  assert.deepEqual(event.data, { objectionId: " o9 ", reviewId: "rev-0", status: "waived", reason: " Known " });
  assert.deepEqual(journal().at(-1), event);
  const { nodes } = await send("graph.snapshot", {}, meta);
  const data = (id: string): ReviewObjection => nodes.find((n: { id: string }) => n.id === `objection:${id}`).data;
  assert.equal(data("o9").status, "waived");
  assert.equal(data("o4").status, "open", "a refused decision leaves the objection open");
});
