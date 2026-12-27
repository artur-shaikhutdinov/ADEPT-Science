// The reviews of a result: the user's decision, a review made outside the host, and the blind review, where the host gives
// another agent a frozen packet of the evidence: `review.*`. The reviewer's session is always supervised.
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  bindingId as defaultBindingId,
  deduplicateScientificChecks,
  normalizeResultManifest,
  reviewObjectionInputSchema,
  ServiceError,
  type HarnessProfile,
  type ReviewDispatchResult,
  type RpcParamsOf,
  type RpcReqFrame,
  type ScientificCheckIdentity,
} from "../../../../packages/contracts/src/index.ts";
import {
  hideProjectPath,
  probeHarnessProfile,
  type HarnessManager,
  type ProbeEnv,
  type ProfileStore,
} from "../../../../packages/harness/src/index.ts";
import type { Project } from "../../../../packages/storage/src/index.ts";
import type { HostConfigStore } from "../config.ts";
import type { HandlerClient, ProjectHost, RpcHandlers } from "./shared.ts";

export type ReviewHost = ProjectHost<"projectId" | "project" | "harness"> & {
  /** Names the reviewer and its model when the request does not. */
  config: Pick<HostConfigStore, "get">;
  profiles: Pick<ProfileStore, "get">;
  probeEnv: ProbeEnv;
  /** The names of the stored keys; empty when the keychain cannot be read. */
  getKeychainRefsSafe: () => Set<string>;
  /** Only in tests. A directive is text of the client in the prompt of a reviewer that must be blind. */
  allowTestDirective: boolean;
};

const blindReviewResponseSchema = z.object({
  verdict: z.enum(["approve", "request-changes", "reject"]),
  summary: z.string().trim().min(1).max(8192),
  objections: z.array(reviewObjectionInputSchema).max(20).default([]),
});

/**
 * The objection IDs of one answer, made different: the first objection with an ID keeps it, the next get `-2`, `-3` and so
 * on. A new ID is not one that another objection has, in the answer or in the project.
 */
export function distinctObjectionIds(ids: string[], inProject: { has(id: string): boolean }): string[] {
  const given = new Set(ids);
  const used = new Set<string>();
  return ids.map(id => {
    let own = id;
    for (let n = 2; used.has(own) || inProject.has(own) || (own !== id && given.has(own)); n++) {
      // The journal takes up to 256 characters.
      own = id.slice(0, 256 - `-${n}`.length) + `-${n}`;
    }
    used.add(own);
    return own;
  });
}

function extractFirstJsonObject(raw: string): unknown | null {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
}

/** Without it a strict reviewer takes the packet for a forged one. Only for a packet in which the path was replaced. */
const HIDDEN_PATH_NOTE =
  "In `environment`, <PROJECT_ROOT> replaces the local path of the project; `environmentDigest` is the hash of the environment as recorded, without this replacement.";

function buildFrozenEvidencePacket(project: Project, attemptId: string, bindingId: string) {
  const ev = project.evidence(attemptId);
  const norm = normalizeResultManifest(ev.manifest, bindingId);
  const maxSourceChars = 16_000;
  const rawSource = String(ev.source || "");
  const sourceTruncated = rawSource.length > maxSourceChars;
  // Unified scientific check deduplication shared with Inspector & ComparisonPanel
  const dedupChecks = deduplicateScientificChecks<ScientificCheckIdentity>(
    ev.manifest.checks ?? [],
    ev.verifications ?? [],
  );
  const packet = {
    schema: norm.schema,
    attemptId,
    bindingId,
    artifactDigest: norm.primaryArtifactDigest,
    sourceDigest: norm.sourceDigest,
    inputRevision: ev.manifest.attempt.inputRevision,
    environmentDigest: norm.environmentDigest,

    primaryValue: norm.primaryValue,
    primaryUnit: norm.primaryUnit,
    primaryLabel: norm.primaryLabel,
    inputs: ev.input,
    // The reviewer must not learn where the project is, for example from the path of its Python. So `environmentDigest` is
    // the digest of the recorded environment, and not of this copy if it names the project. The source stays as it was
    // recorded: `sourceDigest` is the digest of its whole text.
    environment: hideProjectPath(ev.environment, project.root),
    checks: dedupChecks,
    sourceCode: rawSource.slice(0, maxSourceChars),
    conventions: { unitSystem: "SI" },
  };
  const digest = project.json(packet);
  return {
    packet,
    digest,
    /** Whether the reviewer gets another environment than the recorded one. */
    pathHidden: !isDeepStrictEqual(packet.environment, ev.environment),
    sourceLength: rawSource.length,
    sourceTruncated,
    maxSourceChars,
    includedSections: ["inputs", "source", "environment", "results", "checks"],
    excludedSections: ["authorChatHistory", "siblingReviews", "siblingObjections"],
  };
}

/** A review that can start: all checks have passed, and the reviewer's session is there. */
type StartedReview = {
  rt: ReturnType<ReviewHost["requireProject"]>;
  conn: HandlerClient;
  cmd: Omit<RpcParamsOf<"review.dispatch">, "reviewerProfileId">;
  prof: HarnessProfile;
  built: ReturnType<typeof buildFrozenEvidencePacket>;
  sess: Awaited<ReturnType<HarnessManager["startSession"]>>;
};

export function reviewHandlers(host: ReviewHost) {
  async function dispatchReview(
    params: RpcParamsOf<"review.dispatch">,
    conn: HandlerClient,
  ): Promise<ReviewDispatchResult> {
    const rt = host.requireProject(params.projectId);
    if (params.testDirective !== undefined && !host.allowTestDirective) {
      throw new ServiceError("INVALID_REQUEST", "testDirective is only for tests");
    }
    const cfg = host.config.get();
    const cmd = {
      ...params,
      reviewerProfileId: params.reviewerProfileId || cfg.reviewerHarness,
      // null asks for the reviewer's default model.
      reviewerModel: params.reviewerModel === undefined ? cfg.reviewerModelPin : params.reviewerModel,
    };
    const prof = host.profiles.get(cmd.reviewerProfileId);
    if (!prof) {
      throw new ServiceError("HARNESS_UNAVAILABLE", "Unknown reviewer profile: " + cmd.reviewerProfileId);
    }
    const probe = probeHarnessProfile(prof, {
      ...host.probeEnv,
      keychainRefs: host.getKeychainRefsSafe(),
      checkVersion: false,
    });
    if (probe.cliStatus === "missing") {
      throw new ServiceError(
        "HARNESS_UNAVAILABLE",
        `Reviewer harness '${prof.name}' CLI is not installed on this machine`,
      );
    }
    if (probe.authStatus === "needs-login") {
      throw new ServiceError(
        "HARNESS_UNAVAILABLE",
        `Reviewer harness '${prof.name}' requires authentication before dispatching a blind review (${probe.authHint})`,
      );
    }

    const built = buildFrozenEvidencePacket(rt.project, cmd.attempt, cmd.bindingId);
    if (cmd.expectedPacketDigest && cmd.expectedPacketDigest !== built.digest) {
      throw new ServiceError(
        "REVIEW_CONFLICT",
        "EvidencePacket changed since preview; please re-confirm before dispatching",
        { expectedPacketDigest: cmd.expectedPacketDigest, currentPacketDigest: built.digest },
      );
    }

    const sess = await rt.harness.startSession({
      profileId: prof.id,
      model: cmd.reviewerModel ?? null,
      permissionMode: "supervised",
      isBlindReview: true,
      ownerClientId: conn.clientId,
      allowUnverifiedAuth: !prof.builtin && probe.authStatus === "unknown",
    });
    try {
      return await runReview({ rt, conn, cmd, prof, built, sess });
    } finally {
      // By now the review is in the journal, whatever happens to the reviewer. At the time limit its turn still runs.
      await rt.harness.closeSession(sess.sessionId).catch((err: Error) => {
        console.error("Blind reviewer could not be closed: " + err.message);
      });
    }
  }

  /** One turn of the reviewer, and the review that it gives, in the journal. */
  async function runReview({ rt, conn, cmd, prof, built, sess }: StartedReview): Promise<ReviewDispatchResult> {
    const evidencePacket = built.packet;
    const evidencePacketDigest = built.digest;
    const blindPrompt = [
      "[ADEPT_BLIND_REVIEW]",
      ...(cmd.testDirective ? [cmd.testDirective] : []),
      "You are an independent blind scientific reviewer auditing a frozen evidence packet.",
      "Do NOT call any tools or modify files. Reply with ONLY a strict JSON object matching:",
      '{"verdict":"approve"|"request-changes"|"reject","summary":"<1-2 sentence audit>","objections":[{"objectionId":"<id>","severity":"blocking"|"major"|"minor"|"note","category":"units"|"math"|"numerical"|"provenance"|"methodology","summary":"<text>"}]}',
      ...(built.pathHidden ? [HIDDEN_PATH_NOTE] : []),
      "Frozen EvidencePacket:",
      JSON.stringify(evidencePacket),
    ].join("\n");

    const reviewId = `rev-${prof.id.replace(/[^a-z0-9_-]/gi, "-")}-${randomUUID().slice(0, 8)}`;
    let reviewerTurnId = `turn-failed-${randomUUID().slice(0, 8)}`;
    let verdict: "approve" | "request-changes" | "reject" | "inconclusive" | "invalid" = "invalid";
    let summary = "";
    let objections: Array<{
      objectionId: string;
      severity: "blocking" | "major" | "minor" | "note";
      category: "units" | "math" | "numerical" | "provenance" | "methodology";
      summary: string;
    }> = [];

    let turnTimer: NodeJS.Timeout | undefined;
    try {
      const turn = await Promise.race([
        rt.harness.sendTurn({
          sessionId: sess.sessionId,
          prompt: blindPrompt,
          ...(cmd.reviewerModel ? { pinnedModel: cmd.reviewerModel } : {}),
          ownerClientId: conn.clientId,
          awaitCompletion: true,
        }),
        new Promise<never>((_, rej) => {
          turnTimer = setTimeout(() => rej(new Error("Blind reviewer turn timed out (60s)")), 60_000);
        }),
      ]);
      reviewerTurnId = turn.turnId;
      const turnOutcome = "outcome" in turn ? turn.outcome : "failed";
      const turnError = "error" in turn ? turn.error : undefined;
      const turnText = "text" in turn ? turn.text : "";

      if (turnOutcome === "cancelled") {
        verdict = "inconclusive";
        summary = "Blind review turn was cancelled before producing a verdict.";
        objections = [
          {
            objectionId: `obj-cancelled-${randomUUID().slice(0, 8)}`,
            severity: "blocking",
            category: "provenance",
            summary,
          },
        ];
      } else if (turnOutcome === "failed" || turnOutcome === "stop_unconfirmed") {
        verdict = "invalid";
        summary = `Blind review turn failed: ${turnError || "unknown error"}`;
        objections = [
          {
            objectionId: `obj-failed-${randomUUID().slice(0, 8)}`,
            severity: "blocking",
            category: "provenance",
            summary,
          },
        ];
      } else {
        const rawObj = extractFirstJsonObject(String(turnText || ""));
        const validated = blindReviewResponseSchema.safeParse(rawObj);
        if (validated.success) {
          verdict = validated.data.verdict;
          summary = validated.data.summary;
          // The project keeps one objection for each ID, so one that blocks could be lost behind a note.
          const objectionIds = distinctObjectionIds(
            validated.data.objections.map((o, idx) => `${reviewId}-${o.objectionId || `obj-${idx + 1}`}`),
            rt.project.objections,
          );
          objections = validated.data.objections.map((o, idx) => ({ ...o, objectionId: objectionIds[idx] }));
        } else {
          // Fail closed: malformed or unknown verdict is NEVER coerced to approve.
          verdict = "invalid";
          summary = "Blind reviewer response failed structured schema validation (fail-closed).";
          objections = [
            {
              objectionId: `obj-invalid-${randomUUID().slice(0, 8)}`,
              severity: "blocking",
              category: "provenance",
              summary,
            },
          ];
        }
      }
    } catch (err) {
      verdict = "inconclusive";
      summary = `Blind review execution failed: ${(err as Error).message}`;
      objections = [
        {
          objectionId: `obj-err-${randomUUID().slice(0, 8)}`,
          severity: "blocking",
          category: "provenance",
          summary,
        },
      ];
    } finally {
      // Without this the process stays alive for a minute after a turn that finished in time.
      clearTimeout(turnTimer);
    }

    const reqId = cmd.requestId || `review-dispatch/${reviewId}`;
    rt.project.recordAdversarialReview(reqId, {
      reviewId,
      attempt: cmd.attempt,
      bindingId: cmd.bindingId,
      origin: "harness_dispatch",
      reviewerProfileId: prof.id,
      reviewerModel: sess.resolvedModel ?? cmd.reviewerModel ?? sess.model ?? null,
      requestedModel: sess.requestedModel ?? cmd.reviewerModel ?? null,
      resolvedModel: sess.resolvedModel ?? null,
      modelSelectionVerified: sess.modelSelectionVerified ?? false,
      reviewerSessionId: sess.sessionId,
      reviewerTurnId,
      evidencePacketDigest,
      verdict,
      summary,
      evidenceDigests: [evidencePacketDigest, built.packet.artifactDigest, built.packet.sourceDigest],
      objections,
    });

    return {
      reviewId,
      attempt: cmd.attempt,
      bindingId: cmd.bindingId,
      origin: "harness_dispatch",
      reviewerProfileId: prof.id,
      requestedModel: sess.requestedModel ?? cmd.reviewerModel ?? null,
      resolvedModel: sess.resolvedModel ?? null,
      modelSelectionVerified: sess.modelSelectionVerified ?? false,
      reviewerSessionId: sess.sessionId,
      reviewerTurnId,
      evidencePacketDigest,
      sourceTruncated: built.sourceTruncated,
      verdict,
      summary,
      objections,
    };
  }

  /**
   * A command names its project and request itself: here `params` win over `meta`, and another project in them is refused
   * instead of ignored.
   */
  const named = (projectId: string, requestId: string, req: Pick<RpcReqFrame, "params">) => {
    const own = req.params ?? {};
    return { projectId: own.projectId ?? projectId, requestId: own.requestId ?? requestId };
  };

  return {
    mapped: {
      "review.submit": ({ projectId, ...command }, { req }) => {
        const rt = host.requireProject(projectId);
        return rt.project.reviewBinding({ ...command, ...named(rt.projectId, command.requestId, req) });
      },
      "review.withdraw": ({ projectId, ...command }, { req }) => {
        const rt = host.requireProject(projectId);
        return rt.project.withdrawDecision({ ...command, ...named(rt.projectId, command.requestId, req) });
      },
      "review.record": ({ projectId, requestId, origin, ...review }) => {
        if (origin === "harness_dispatch") {
          throw new ServiceError(
            "INVALID_REQUEST",
            "Client RPC review.record cannot assert origin 'harness_dispatch'; use review.dispatch instead",
          );
        }
        return host
          .requireProject(projectId)
          .project.recordAdversarialReview(requestId || `review/${review.reviewId}`, {
            ...review,
            origin: "manual_import",
          });
      },
      "review.packet.preview": ({ projectId, attempt, bindingId }) => {
        const { project } = host.requireProject(projectId);
        const bId = bindingId?.trim() || defaultBindingId;
        const built = buildFrozenEvidencePacket(project, attempt, bId);
        return {
          attemptId: attempt,
          bindingId: bId,
          digest: built.digest,
          artifactDigest: built.packet.artifactDigest,
          sourceDigest: built.packet.sourceDigest,
          inputRevision: built.packet.inputRevision,
          sourceLength: built.sourceLength,
          sourceTruncated: built.sourceTruncated,
          maxSourceChars: built.maxSourceChars,
          checksCount: built.packet.checks.length,
          includedSections: built.includedSections,
          excludedSections: built.excludedSections,
        };
      },
      "review.dispatch": (params, { conn }) => dispatchReview(params, conn),
      "review.objection.decide": ({ projectId, requestId, resolvedByAttempt, ...decision }) =>
        host
          .requireProject(projectId)
          .project.decideObjection(requestId || `objection/${decision.objectionId}/${decision.status}`, {
            ...decision,
            ...(resolvedByAttempt ? { resolvedByAttempt } : {}),
          }),
    } satisfies Partial<RpcHandlers>,
  };
}
