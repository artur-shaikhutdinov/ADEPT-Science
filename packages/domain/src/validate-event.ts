import { scopeConflicts, scopeRecord } from "../../contracts/src/graph.ts";
import { gitIntent, worktreeGitCompletedSchema, worktreeRemovalSchema } from "../../contracts/src/worktrees.ts";
import { leanCheckSchema } from "../../contracts/src/lean.ts";
import {
  adversarialReviewSchema,
  bindingId as defaultBindingId,
  bindingIdSchema,
  epistemicNodeRecordSchema,
  GRAPH_EDGE_KINDS,
  GRAPH_NODE_KINDS,
  identifier,
  isDecided,
  isRejectionReason,
  objectionDecisionSchema,
  PERMISSION_RANK,
  reproducibilityVerificationSchema,
  resultManifestV2Schema,
  ServiceError,
  canonical,
  digest,
  skillCopyEventSchema,
  skillPolicyChangeSchema,
  batchSchema,
  kernelExitSchema,
  notebookVersionSchema,
  skillPinChangeSchema,
  unitSkillRunSchema,
  worktreeIntentSchema,
  applyCheckpointSchema,
  applyDecisionSchema,
  worktreeCompletionSchema,
  validatePermissionMode,
  verificationCheckSchema,
  type Command,
  type EventRecord,
  type EventSchema,
  type ProposedPlan,
  type ResultManifest,
} from "../../contracts/src/index.ts";
import { enforcePermissionCeiling } from "./permissions.ts";
import { recordedSkillPin, sameRevision } from "./skill-selection.ts";
import { evaluateCandidateEligibility } from "./review.ts";
import type { ProjectState } from "./state.ts";

const VALID_NODE_KINDS: ReadonlySet<string> = new Set(GRAPH_NODE_KINDS);
const VALID_EDGE_KINDS: ReadonlySet<string> = new Set(GRAPH_EDGE_KINDS);

const VALID_OUTCOMES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled", "unknown"]);
const VALID_TURN_OUTCOMES: ReadonlySet<string> = new Set(["completed", "cancelled", "failed", "stop_unconfirmed"]);
const VALID_APPROVAL_DECISIONS: ReadonlySet<string> = new Set(["allow-once", "allow-session", "deny", "revoked"]);

/** An event that this build does not know. In a journal with valid checksums it comes from a newer build. */
export class UnknownEventError extends Error {}

/** The schema that the record of an event has, given the state before it. */
export function eventSchemaOf(state: ProjectState, { type, data }: Pick<Command, "type" | "data">): EventSchema {
  if (type !== "Accepted") return 2;
  const attempt = String(data.attempt);
  const binding = state.bindings.get(String(data.bindingId || defaultBindingId));
  return (binding ? binding.decisions[attempt] : state.decisions.get(attempt)) === "Accepted" ? 3 : 2;
}

export function validateDomainEvent(state: ProjectState, e: EventRecord, resolvedManifest?: ResultManifest): void {
  const d = e.data;
  switch (e.type) {
    case "WorktreeGitIntent": {
      const intent = gitIntent.safeParse(d);
      const lifecycle = state.events.findLast(
        ev => ["WorktreeSettled", "WorktreeRemoved"].includes(ev.type) && ev.data.worktreeId === d.worktreeId,
      );
      const unsettledGit = state.events.some(
        ev =>
          ev.type === "WorktreeGitIntent" &&
          ev.data.worktreeId === d.worktreeId &&
          !state.events.some(done => done.type === "WorktreeGitCompleted" && done.data.intentId === ev.eventId),
      );
      if (
        !intent.success ||
        lifecycle?.type !== "WorktreeSettled" ||
        lifecycle.data.status !== "created" ||
        unsettledGit
      )
        throw new ServiceError("INVALID_REQUEST", "Invalid Git operation");
      break;
    }
    case "WorktreeGitCompleted": {
      const parsed = worktreeGitCompletedSchema.safeParse(d);
      if (
        !parsed.success ||
        !state.events.some(e => e.type === "WorktreeGitIntent" && e.eventId === d.intentId) ||
        state.events.some(e => e.type === "WorktreeGitCompleted" && e.data.intentId === d.intentId)
      )
        throw new ServiceError("INVALID_REQUEST", "Unknown Git operation");
      break;
    }
    case "WorktreeApplyRequested": {
      const parsed = applyCheckpointSchema.safeParse(d);
      const lifecycle = state.events.findLast(
        ev => ["WorktreeSettled", "WorktreeRemoved"].includes(ev.type) && ev.data.worktreeId === d.worktreeId,
      );
      if (!parsed.success || lifecycle?.type !== "WorktreeSettled" || lifecycle.data.status !== "created")
        throw new ServiceError("INVALID_REQUEST", "Invalid worktree checkpoint");
      break;
    }
    case "WorktreeApplyDecided": {
      const parsed = applyDecisionSchema.safeParse(d);
      const prior = state.events.findLast(
        event =>
          event.eventId === d.checkpointId ||
          (event.type === "WorktreeApplyDecided" && event.data.checkpointId === d.checkpointId),
      );
      if (
        !parsed.success ||
        !(
          prior?.type === "WorktreeApplyRequested" ||
          (prior?.type === "WorktreeApplyDecided" && prior.data.status === "applied" && d.status === "restored")
        )
      )
        throw new ServiceError("INVALID_REQUEST", "Invalid worktree decision");
      break;
    }
    case "WorktreeRemoved": {
      const prior = state.events.findLast(
        event => ["WorktreeSettled", "WorktreeRemoved"].includes(event.type) && event.data.worktreeId === d.worktreeId,
      );
      if (
        !worktreeRemovalSchema.safeParse(d).success ||
        prior?.type !== "WorktreeSettled" ||
        prior.data.status !== "created" ||
        !state.events.some(
          event =>
            event.type === "WorktreeRequested" &&
            event.data.worktreeId === d.worktreeId &&
            event.data.snapshot === d.snapshot,
        )
      )
        throw new ServiceError("CONFIG_CONFLICT", "No matching managed worktree");
      break;
    }
    case "WorktreeRequested": {
      const parsed = worktreeIntentSchema.safeParse(d);
      if (
        !parsed.success ||
        state.events.some(event => event.type === "WorktreeRequested" && event.data.worktreeId === d.worktreeId)
      )
        throw new ServiceError("INVALID_REQUEST", "Invalid or duplicate worktree intent");
      break;
    }
    case "WorktreeSettled": {
      const prior = state.events.findLast(
        event =>
          ["WorktreeRequested", "WorktreeSettled"].includes(event.type) && event.data.worktreeId === d.worktreeId,
      );
      if (!worktreeCompletionSchema.safeParse(d).success || prior?.type !== "WorktreeRequested")
        throw new ServiceError("INVALID_REQUEST", "No pending worktree creation");
      break;
    }
    case "LeanFileChecked": {
      const parsed = leanCheckSchema.safeParse(d);
      if (!parsed.success) throw new ServiceError("INVALID_REQUEST", "Invalid Lean receipt");
      const receipt = parsed.data;
      const proof = state.results.get(receipt.attemptId)?.artifacts.find(a => a.artifactId === receipt.artifactId);
      if (proof?.kind !== "proof" || proof.theorem !== receipt.theorem || proof.sourceDigest !== receipt.sourceDigest)
        throw new ServiceError("CONFIG_CONFLICT", "Lean proof changed");
      break;
    }
    case "UnitSkillChecked": {
      const run = unitSkillRunSchema.safeParse(d);
      if (!run.success) throw new ServiceError("INVALID_REQUEST", "Invalid unit check");
      const prior = state.events.findLast(
        event => event.type === "SkillPinned" && recordedSkillPin(event).pin.skillId === "dimensional-analysis",
      );
      if (!prior || prior.eventId !== run.data.pinEventId || recordedSkillPin(prior).pin.sourceId !== "builtin")
        throw new ServiceError("CONFIG_CONFLICT", "The reviewed method has changed.");
      break;
    }
    case "NotebookBatchStarted": {
      const batch = batchSchema.safeParse(d);
      const version = state.events.find(e => e.type === "NotebookSaved" && e.eventId === d.versionId);
      const afterId = batch.success ? batch.data.live?.after : undefined;
      if (
        !batch.success ||
        !version ||
        batch.data.positions.some(i => i >= Number(version.data.cells)) ||
        (afterId && !state.events.some(ev => ev.type === "NotebookBatchStarted" && ev.eventId === afterId))
      )
        throw new ServiceError("INVALID_REQUEST", "Invalid notebook selection");
      break;
    }
    case "NotebookBatchEnded": {
      const prior = state.events.findLast(
        e =>
          (e.type === "NotebookBatchStarted" && e.eventId === d.runId) ||
          (e.type === "NotebookBatchEnded" && e.data.runId === d.runId),
      );
      if (!kernelExitSchema.safeParse(d).success || prior?.type !== "NotebookBatchStarted")
        throw new ServiceError("INVALID_REQUEST", "Unknown or completed notebook run");
      break;
    }
    case "NotebookSaved": {
      const parsed = notebookVersionSchema.safeParse(d);
      if (!parsed.success) throw new ServiceError("INVALID_REQUEST", "Invalid notebook revision");
      const origin = parsed.data.parameterOrigin;
      if (origin) {
        const source = state.events.find(e => e.type === "NotebookBatchStarted" && e.eventId === origin.runId);
        const run = batchSchema.safeParse(source?.data);
        if (
          parsed.data.previous ||
          parsed.data.capturedRunId ||
          !parsed.data.snapshotName ||
          !run.success ||
          run.data.live ||
          (run.data.engine ?? "python") !== "python" ||
          run.data.profileDigest !== origin.profileDigest ||
          !run.data.positions.includes(origin.position) ||
          !state.events.some(
            e =>
              e.type === "NotebookBatchEnded" &&
              e.data.runId === origin.runId &&
              e.data.outcome === "completed" &&
              e.data.reportDigest,
          )
        )
          throw new ServiceError("INVALID_REQUEST", "Invalid parameter snapshot source");
      }
      if (
        parsed.data.capturedRunId &&
        (parsed.data.previous ||
          !state.events.some(
            e =>
              e.type === "NotebookBatchEnded" &&
              e.data.runId === parsed.data.capturedRunId &&
              e.data.reportDigest &&
              ["completed", "failed"].includes(String(e.data.outcome)),
          ))
      )
        throw new ServiceError("INVALID_REQUEST", "Unknown source report");
      const last = state.events.findLast(
        e => e.type === "NotebookSaved" && e.data.notebookId === parsed.data.notebookId,
      );
      if (
        (last?.eventId ?? null) !== parsed.data.previous ||
        Number(last?.data.revision ?? 0) + 1 !== parsed.data.revision
      )
        throw new ServiceError("CONFIG_CONFLICT", "Notebook revision changed");
      break;
    }
    case "SkillPolicyChanged": {
      const change = skillPolicyChangeSchema.safeParse(d);
      if (!change.success) throw new ServiceError("INVALID_REQUEST", "Invalid method policy");
      const { skillId, expectedEventId, mandatoryPinEventId } = change.data;
      const prior = state.events.findLast(
        event => event.type === "SkillPolicyChanged" && event.data.skillId === skillId,
      );
      const pinned = state.events.findLast(
        event => event.type === "SkillPinned" && recordedSkillPin(event).pin.skillId === skillId,
      );
      if (
        (prior?.eventId ?? null) !== expectedEventId ||
        (mandatoryPinEventId && pinned?.eventId !== mandatoryPinEventId)
      )
        throw new ServiceError("CONFIG_CONFLICT", "Review the current method policy");
      break;
    }
    case "SkillCopied": {
      const copy = skillCopyEventSchema.safeParse(d);
      if (!copy.success) throw new ServiceError("INVALID_REQUEST", "Invalid method copy");
      const { consent, pinEventId, policyEventId, files } = copy.data;
      const policy = state.events.findLast(e => e.type === "SkillPolicyChanged" && e.data.skillId === consent.skillId);
      const pinned = state.events.findLast(
        e => e.type === "SkillPinned" && recordedSkillPin(e).pin.skillId === consent.skillId,
      );
      if (
        policy?.eventId !== policyEventId ||
        !policy.data.allowCopy ||
        pinned?.eventId !== pinEventId ||
        !sameRevision(recordedSkillPin(pinned).pin, consent) ||
        digest(canonical(files)) !== consent.digest ||
        state.events.some(e => e.type === "SkillCopied" && e.data.pinEventId === pinEventId)
      )
        throw new ServiceError("CONFIG_CONFLICT", "Copy request no longer matches the selected method");
      break;
    }
    case "SkillPinned": {
      const change = skillPinChangeSchema.safeParse(d);
      if (!change.success) throw new ServiceError("INVALID_REQUEST", "Invalid skill pin");
      const { pin, expectedEventId } = change.data;
      const policy = state.events.findLast(e => e.type === "SkillPolicyChanged" && e.data.skillId === pin.skillId);
      if (policy?.data.mandatoryPinEventId)
        throw new ServiceError("CONFIG_CONFLICT", "The current method is mandatory");
      const prior = state.events.findLast(
        event => event.type === "SkillPinned" && recordedSkillPin(event).pin.skillId === pin.skillId,
      );
      if ((prior?.eventId ?? null) !== expectedEventId)
        throw new ServiceError("CONFIG_CONFLICT", "Skill pin changed. Review the current selection.");
      if (prior && sameRevision(recordedSkillPin(prior).pin, pin))
        throw new ServiceError("CONFIG_CONFLICT", "This skill revision is already pinned.");
      break;
    }
    case "TargetChanged":
      break;
    case "BindingTargetChanged": {
      const parsed = bindingIdSchema.safeParse(d.bindingId);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid bindingId in BindingTargetChanged");
      }
      if (typeof d.target !== "string" || !d.target) {
        throw new ServiceError("INVALID_REQUEST", "Missing target digest in BindingTargetChanged");
      }
      break;
    }
    case "RunRequested": {
      const attempt = String(d.attempt);
      if (d.bindingId !== undefined && !bindingIdSchema.safeParse(d.bindingId).success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid bindingId in RunRequested");
      }
      if (state.jobs.has(attempt)) {
        const terminal = state.terminals.get(attempt);
        if (terminal?.outcome === "unknown") {
          throw new ServiceError(
            "ATTEMPT_UNCERTAIN",
            "Attempt already exists with unknown outcome; choose a new attempt ID",
          );
        }
        throw new ServiceError("ATTEMPT_ACTIVE", "Attempt already exists");
      }
      break;
    }
    case "AttemptChunkCommitted": {
      const attempt = String(d.attempt);
      if (!state.jobs.has(attempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt for log chunk: " + attempt);
      }
      if (state.terminals.has(attempt)) {
        throw new ServiceError("INVALID_REQUEST", "Cannot append chunks after terminal event");
      }
      const stream = d.stream;
      const chunkIndex = d.chunkIndex;
      const byteOffset = d.byteOffset;
      const byteLength = d.byteLength;
      if (
        (stream !== "stdout" && stream !== "stderr") ||
        typeof chunkIndex !== "number" ||
        !Number.isInteger(chunkIndex) ||
        chunkIndex < 0 ||
        typeof byteOffset !== "number" ||
        !Number.isSafeInteger(byteOffset) ||
        byteOffset < 0 ||
        typeof byteLength !== "number" ||
        !Number.isSafeInteger(byteLength) ||
        byteLength < 0
      ) {
        throw new ServiceError("INVALID_REQUEST", "Invalid log chunk metadata");
      }
      const existing = (state.chunks.get(attempt) ?? []).filter(c => c.stream === stream);
      const expectedIndex = existing.length;
      const expectedOffset = existing.reduce((sum, c) => sum + c.byteLength, 0);
      if (chunkIndex !== expectedIndex || byteOffset !== expectedOffset) {
        throw new ServiceError("INVALID_REQUEST", "Non-contiguous log chunk sequence");
      }
      break;
    }
    case "AttemptTerminal": {
      const attempt = String(d.attempt);
      if (!state.jobs.has(attempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt for terminal event: " + attempt);
      }
      if (state.terminals.has(attempt)) {
        throw new ServiceError("INVALID_REQUEST", "Attempt already has a terminal outcome");
      }
      if (typeof d.outcome !== "string" || !VALID_OUTCOMES.has(d.outcome)) {
        throw new ServiceError("INVALID_REQUEST", "Invalid attempt outcome");
      }
      break;
    }
    case "ResultCommitted": {
      const m = resolvedManifest;
      if (!m) throw Error("Missing resolved manifest");
      const job = state.jobs.get(m.attempt.attemptId);
      if (
        !job ||
        state.results.has(m.attempt.attemptId) ||
        m.schema !== 2 ||
        job.target !== m.attempt.inputRevision ||
        job.source !== m.attempt.source ||
        job.environment !== m.attempt.environment
      ) {
        throw Error("Manifest disagrees with attempt");
      }
      {
        const parsed = resultManifestV2Schema.safeParse(m);
        if (!parsed.success) {
          throw new ServiceError("INVALID_REQUEST", "Invalid ResultManifest v2", parsed.error.issues);
        }
        const v2 = parsed.data;
        if (
          v2.bindingId !== (job.bindingId ?? defaultBindingId) ||
          v2.sourceDigest !== job.source ||
          (v2.execution && v2.execution.sourceDigest !== job.source) ||
          v2.environmentDigest !== job.environment ||
          v2.reproducibility.environmentDigest !== job.environment ||
          (v2.execution && v2.execution.environmentDigest !== job.environment)
        ) {
          throw new ServiceError("INVALID_REQUEST", "ResultManifest v2 provenance disagrees with RunRequested event");
        }
      }
      break;
    }
    case "DatasetRegistered":
    case "DatasetRevisionAdded":
    case "ManuscriptCreated":
    case "ManuscriptRevisionCommitted":
    case "ManuscriptArchived":
    case "ManuscriptRestored":
    case "ManuscriptUpdateProposed":
    case "ManuscriptUpdateDecided":
    case "CitationRevisionRecorded":
    case "CitationReadingConfirmed":
    case "ComparisonSnapshotCreated":
    case "PublicationExported":
    case "ResearchBranchCreated":
    case "LibraryAttachmentRegistered":
    case "EpistemicNodeRecorded": {
      const parsed = epistemicNodeRecordSchema.safeParse(d);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid EpistemicNodeRecorded payload", parsed.error.issues);
      }
      break;
    }
    case "ReproducibilityVerified": {
      const parsed = reproducibilityVerificationSchema.safeParse(d);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid ReproducibilityVerified payload", parsed.error.issues);
      }
      if (!state.results.has(parsed.data.attemptId)) {
        throw new ServiceError(
          "ATTEMPT_NOT_FOUND",
          "Cannot verify reproducibility for attempt without committed result: " + parsed.data.attemptId,
        );
      }
      break;
    }
    case "VerificationRecorded": {
      const parsed = verificationCheckSchema.safeParse(d.check);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid VerificationCheck payload", parsed.error.issues);
      }
      const check = parsed.data;
      if (!state.jobs.has(check.targetAttempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown attempt for verification: " + check.targetAttempt);
      }
      const existing = state.verifications.get(check.targetAttempt) ?? [];
      if (existing.some(v => v.checkId === check.checkId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate verification checkId: " + check.checkId);
      }
      break;
    }
    case "AdversarialReviewRecorded": {
      const parsed = adversarialReviewSchema.safeParse(d);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid AdversarialReview payload", parsed.error.issues);
      }
      const rev = parsed.data;
      if (!state.results.has(rev.attempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Cannot review attempt without committed result: " + rev.attempt);
      }
      if (state.adversarialReviews.has(rev.reviewId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate reviewId: " + rev.reviewId);
      }
      if (rev.origin === "harness_dispatch") {
        if (!rev.reviewerSessionId || !rev.reviewerTurnId || !rev.evidencePacketDigest) {
          throw new ServiceError(
            "INVALID_REQUEST",
            "harness_dispatch review requires reviewerSessionId, reviewerTurnId, and evidencePacketDigest",
          );
        }
      }
      const inReview = new Set<string>();
      for (const { objectionId } of rev.objections) {
        if (state.objections.has(objectionId)) {
          throw new ServiceError("INVALID_REQUEST", "Duplicate objectionId: " + objectionId);
        }
        // The project would keep only the last of them.
        if (inReview.has(objectionId)) {
          throw new ServiceError(
            "INVALID_REQUEST",
            "Two objections of one review have the same objectionId: " + objectionId,
          );
        }
        inReview.add(objectionId);
      }
      break;
    }
    case "ObjectionDecided": {
      const parsed = objectionDecisionSchema.safeParse(d);
      if (!parsed.success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid ObjectionDecided payload", parsed.error.issues);
      }
      const dec = parsed.data;
      const existing = state.objections.get(dec.objectionId);
      if (!existing || existing.reviewId !== dec.reviewId) {
        throw new ServiceError("INVALID_REQUEST", "Unknown objectionId or reviewId mismatch: " + dec.objectionId);
      }
      if (existing.status !== "open") {
        throw new ServiceError("REVIEW_CONFLICT", "Objection already decided: " + dec.objectionId, {
          objectionId: dec.objectionId,
          status: existing.status,
          dispositionReason: existing.dispositionReason,
        });
      }
      if (dec.status === "waived" && !dec.reason.trim()) {
        throw new ServiceError("INVALID_REQUEST", "Waiving an objection requires a non-empty reason");
      }
      if (dec.resolvedByAttempt && !state.results.has(dec.resolvedByAttempt)) {
        throw new ServiceError("ATTEMPT_NOT_FOUND", "Unknown resolvedByAttempt: " + dec.resolvedByAttempt);
      }
      break;
    }
    case "GraphNodeUpserted": {
      const id = String(d.id || "");
      const kind = String(d.kind || "");
      const label = String(d.label || "");
      if (!id || !label || !VALID_NODE_KINDS.has(kind)) {
        throw new ServiceError("INVALID_REQUEST", "Invalid GraphNodeUpserted fields");
      }
      break;
    }
    case "GraphScopeChanged": {
      const parsed = scopeRecord.safeParse(d);
      if (!parsed.success) throw new ServiceError("INVALID_REQUEST", "Invalid scope record");
      if (parsed.data.expectedSequence !== state.events.length)
        throw new ServiceError("CONFIG_CONFLICT", "Graph changed");
      const c = parsed.data.change;
      if (c.action === "add") {
        if (c.from === c.to || !state.nodes.has(c.from) || !state.nodes.has(c.to))
          throw new ServiceError("INVALID_REQUEST", "Invalid scope endpoints");
        for (const edge of state.edges.values()) {
          if (
            !edge.withdrawnAt &&
            edge.kind === c.kind &&
            edge.from === c.from &&
            edge.to === c.to &&
            edge.scope?.parameter === c.scope.parameter &&
            edge.scope.lower === c.scope.lower &&
            edge.scope.upper === c.scope.upper
          )
            throw new ServiceError("CONFIG_CONFLICT", "Duplicate scope");
        }
      } else if (
        !scopeConflicts(state.edges.values()).some(pair => pair.left.id === c.left && pair.right.id === c.right)
      )
        throw new ServiceError("CONFIG_CONFLICT", "Unknown scope conflict");
      break;
    }
    case "GraphEdgeAdded": {
      if (d.kind === "refines" || d.kind === "exception")
        throw new ServiceError("INVALID_REQUEST", "Scoped edge requires a range");
      const kind = String(d.kind || "");
      const from = String(d.from || "");
      const to = String(d.to || "");
      if (!VALID_EDGE_KINDS.has(kind) || !from || !to) {
        throw new ServiceError("INVALID_REQUEST", "Invalid GraphEdgeAdded fields");
      }
      if (!state.nodes.has(from) || !state.nodes.has(to)) {
        throw new ServiceError("INVALID_REQUEST", `Graph edge endpoints must exist (${from} -> ${to})`);
      }
      break;
    }
    case "Accepted":
    case "Rejected":
    case "BindingDecisionWithdrawn": {
      const attempt = String(d.attempt);
      const bId = typeof d.bindingId === "string" && d.bindingId ? d.bindingId : defaultBindingId;
      if (!bindingIdSchema.safeParse(bId).success) {
        throw new ServiceError("INVALID_REQUEST", "Invalid bindingId: " + bId);
      }
      const result = state.results.get(attempt);
      const binding = state.bindings.get(bId);
      const currentAccepted = binding ? binding.accepted : bId === defaultBindingId ? state.accepted : null;
      const currentTarget = binding ? binding.target : bId === defaultBindingId ? state.target : "";
      const status = binding ? binding.decisions[attempt] : state.decisions.get(attempt);
      // The receipt of the decision in force. That of a withdrawn one is gone, so the candidate counts as not decided.
      const receipt = binding?.reviews[attempt] ?? state.reviews.get(attempt);
      // Accepted before, but not the published one any more: it can be published again, by a new acceptance.
      const reaccepted =
        e.type === "Accepted" && e.schema === 3 && status === "Accepted" && currentAccepted !== attempt;
      // An acceptance that a later one replaced is not in force: to withdraw it must not unbind its successor.
      const allowed =
        e.type === "BindingDecisionWithdrawn"
          ? isDecided(status) &&
            receipt?.eventId === d.withdrawnEventId &&
            (status === "Rejected" || currentAccepted === attempt)
          : !isDecided(status) || reaccepted;

      if (!result || d.expectedAccepted !== currentAccepted || d.expectedTarget !== currentTarget || !allowed) {
        throw new ServiceError("REVIEW_CONFLICT", "Review conflict", {
          projectId: state.projectId,
          bindingId: bId,
          target: currentTarget,
          accepted: currentAccepted,
          sequence: state.events.length,
          candidate: attempt,
          review: receipt ?? (result ? "pending" : null),
        });
      }
      if (e.type === "BindingDecisionWithdrawn") {
        if (d.withdrawnSeq !== receipt?.seq || d.previousDecision !== status || !isRejectionReason(d.reason)) {
          throw new ServiceError("INVALID_REQUEST", "Invalid BindingDecisionWithdrawn fields");
        }
      } else if (e.type === "Accepted") {
        const elig = evaluateCandidateEligibility(state, attempt, bId);
        if (!elig.eligible) {
          throw new ServiceError(
            "CANDIDATE_INELIGIBLE",
            "Candidate blocked from normal acceptance: " + elig.reasons.join(", "),
            {
              bindingId: bId,
              candidate: attempt,
              reasons: elig.reasons,
              failedChecks: elig.failedChecks,
              openObjections: elig.openObjections.map(o => ({
                objectionId: o.objectionId,
                category: o.category,
                summary: o.summary,
              })),
            },
          );
        }
      }
      break;
    }
    case "SessionStarted": {
      const sessionId = String(d.sessionId || "");
      if (!sessionId || state.sessions.has(sessionId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate or missing sessionId");
      }
      const mode = validatePermissionMode(d.permissionMode);
      const parentId = typeof d.parentSessionId === "string" ? d.parentSessionId : null;
      if (parentId) {
        const parent = state.sessions.get(parentId);
        if (!parent) throw new ServiceError("INVALID_REQUEST", "Unknown parent session: " + parentId);
        enforcePermissionCeiling(parent.permissionMode, mode);
      }
      break;
    }
    case "SessionPermissionLowered": {
      const session = state.sessions.get(String(d.sessionId || ""));
      if (!session) throw new ServiceError("INVALID_REQUEST", "Unknown session: " + String(d.sessionId));
      // validatePermissionMode reads a missing mode as the default one.
      if (typeof d.mode !== "string") throw new ServiceError("INVALID_REQUEST", "Missing permission mode");
      const mode = validatePermissionMode(d.mode);
      if (PERMISSION_RANK[mode] >= PERMISSION_RANK[session.permissionMode]) {
        throw new ServiceError(
          "INVALID_REQUEST",
          `Permission mode '${mode}' is not lower than '${session.permissionMode}' of session ${session.sessionId}`,
        );
      }
      if (!identifier(d.reason)) throw new ServiceError("INVALID_REQUEST", "Missing reason for the lower mode");
      break;
    }
    case "TurnStarted": {
      const sessionId = String(d.sessionId || "");
      const turnId = String(d.turnId || "");
      const session = state.sessions.get(sessionId);
      if (!session) throw new ServiceError("INVALID_REQUEST", "Unknown session: " + sessionId);
      if (!turnId || state.turns.has(turnId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate or missing turnId");
      }
      const pinnedModel = typeof d.pinnedModel === "string" ? d.pinnedModel : null;
      if (session.model && pinnedModel && pinnedModel !== session.model) {
        throw new ServiceError(
          "MODEL_PIN_VIOLATION",
          `Session model is pinned to '${session.model}'; cannot switch silently to '${pinnedModel}'`,
          { sessionId, pinnedModel: session.model, requestedModel: pinnedModel },
        );
      }
      break;
    }
    case "ApprovalRequested": {
      const sessionId = String(d.sessionId || "");
      const turnId = String(d.turnId || "");
      const approvalId = String(d.approvalId || "");
      if (!state.sessions.has(sessionId) || !state.turns.has(turnId)) {
        throw new ServiceError("INVALID_REQUEST", "Unknown session or turn for approval");
      }
      if (!approvalId || state.approvals.has(approvalId)) {
        throw new ServiceError("INVALID_REQUEST", "Duplicate or missing approvalId");
      }
      break;
    }
    case "ApprovalResolved": {
      const approvalId = String(d.approvalId || "");
      const existing = state.approvals.get(approvalId);
      if (!existing) throw new ServiceError("INVALID_REQUEST", "Unknown approvalId: " + approvalId);
      if (existing.decision) {
        throw new ServiceError("REVIEW_CONFLICT", "Approval already resolved: " + approvalId, {
          approvalId,
          decision: existing.decision,
        });
      }
      if (typeof d.decision !== "string" || !VALID_APPROVAL_DECISIONS.has(d.decision)) {
        throw new ServiceError("INVALID_REQUEST", "Invalid approval decision");
      }
      break;
    }
    case "TurnCompleted": {
      const turnId = String(d.turnId || "");
      const existing = state.turns.get(turnId);
      if (!existing) throw new ServiceError("INVALID_REQUEST", "Unknown turnId: " + turnId);
      if (existing.outcome) throw new ServiceError("INVALID_REQUEST", "Turn already completed");
      if (typeof d.outcome !== "string" || !VALID_TURN_OUTCOMES.has(d.outcome)) {
        throw new ServiceError("INVALID_REQUEST", "Invalid turn outcome");
      }
      break;
    }
    case "PlanProposed": {
      const plan = d.plan as Partial<ProposedPlan> | undefined;
      if (!plan || typeof plan !== "object" || typeof plan.planId !== "string" || !plan.planId.trim()) {
        throw new ServiceError("INVALID_REQUEST", "Missing or invalid planId in PlanProposed");
      }
      if (typeof plan.sessionId !== "string" || !plan.sessionId.trim()) {
        throw new ServiceError("INVALID_REQUEST", "Missing sessionId in PlanProposed");
      }
      if (!Array.isArray(plan.steps)) {
        throw new ServiceError("INVALID_REQUEST", "PlanProposed requires steps array");
      }
      break;
    }
    case "PlanDecided": {
      const planId = String(d.planId || "");
      const existing = state.plans.get(planId);
      if (!existing) throw new ServiceError("INVALID_REQUEST", "Unknown planId: " + planId);
      const decision = String(d.decision || "");
      if (
        decision !== "approved" &&
        decision !== "rejected" &&
        decision !== "executing" &&
        decision !== "completed" &&
        decision !== "aborted"
      ) {
        throw new ServiceError("INVALID_REQUEST", "Invalid plan decision: " + decision);
      }
      break;
    }
    default:
      throw new UnknownEventError("unknown event type " + e.type);
  }
}
