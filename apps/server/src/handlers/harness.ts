// The sessions and turns of the agents in a project, and what the user decides about them: `harness.session.*`,
// `harness.turn.*`, `harness.lease.*`, `harness.approval.*`, `harness.plan.*`, `harness.events.subscribe` and
// `harness.wire.*`. The harness manager checks the permission mode; a handler only names the client that asks. Not here: the
// agents themselves and their models (profiles.ts), and the end of the two subscriptions (projects.ts).
import { inWorktree } from "../worktrees.ts";
import { resolveWorkspaceFolder } from "../workspace.ts";
import { ServiceError } from "../../../../packages/contracts/src/index.ts";
import type { StartSessionInput } from "../../../../packages/harness/src/manager.ts";
import type {
  ChatsSaving,
  NormalizedTurnEvent,
  RpcParamsOf,
  WireRecord,
} from "../../../../packages/contracts/src/index.ts";
import { subscribeAfterAnswer, type ProjectHost, type RpcHandlers } from "./shared.ts";

export type HarnessHost = ProjectHost<
  "project" | "root" | "trusted" | "harness" | "harnessEventSubs" | "harnessWireSubs" | "threads"
> & {
  /** Sends the inbox items of all open projects to its subscribers. */
  hostDir: string;
  broadcastInbox: () => void;
};

export function harnessHandlers(host: HarnessHost) {
  const cancelTurn = async ({ projectId, sessionId, turnId, timeoutMs }: RpcParamsOf<"harness.turn.cancel">) => {
    const rt = host.requireProject(projectId);
    return await rt.harness.cancelTurn(sessionId, turnId, timeoutMs ?? 4000);
  };

  return {
    mapped: {
      "harness.approval.list": ({ projectId, threadId, sessionId }) => ({
        approvals: host.requireProject(projectId).harness.listApprovals({
          ...(threadId ? { threadId } : {}),
          ...(sessionId ? { sessionId } : {}),
        }),
      }),
      "harness.approval.decide": ({ projectId, requestId, approvalId, decision, reason }) =>
        host.requireProject(projectId).harness.decideApproval({
          approvalId,
          decision,
          ...(requestId ? { requestId } : {}),
          ...(reason ? { reason } : {}),
        }),
      "harness.plan.list": ({ projectId, sessionId, threadId }) => ({
        plans: host.requireProject(projectId).harness.listPlans(sessionId ?? undefined, threadId ?? undefined),
      }),
      "harness.plan.approve": ({ projectId, planId, ...given }, { conn }) => {
        const { harness } = host.requireProject(projectId);
        const approved = harness.approvePlan(planId, {
          expectedRevision: given.expectedRevision ?? undefined,
          expectedDigest: given.expectedDigest ?? undefined,
          approvedBy: given.approvedBy ?? undefined,
          reason: given.reason ?? undefined,
          sessionId: given.sessionId || undefined,
        });
        if (approved.approvalScope) harness.acquireLease(approved.approvalScope.sessionId, conn.clientId);
        host.broadcastInbox();
        return approved;
      },
      "harness.plan.reject": ({ projectId, planId, reason }) => {
        const rejected = host.requireProject(projectId).harness.rejectPlan(planId, reason ?? undefined);
        host.broadcastInbox();
        return rejected;
      },
      "harness.plan.revise": ({ projectId, planId, steps, summary, title }) => {
        const { harness } = host.requireProject(projectId);
        const revised = harness.revisePlan(planId, steps, summary ?? undefined, title ?? undefined);
        host.broadcastInbox();
        return revised;
      },
      "harness.events.subscribe": ({ projectId, sessionId }, { conn }) => {
        const rt = host.requireProject(projectId);
        // In the same step as the subscription: its first event goes on where the text of these turns ends.
        const runningTurns = rt.harness.runningTurns(sessionId || undefined);
        const queuedTurns = rt.harness.queuedTurns(sessionId || undefined);
        const chatsNotSaved = rt.threads.notSaved;
        const streamId = subscribeAfterAnswer(conn, rt.harnessEventSubs, (ev: NormalizedTurnEvent | ChatsSaving) => {
          if ("notSaved" in ev) return { topic: "chats.saving", provisional: true, payload: ev };
          if (sessionId && ev.sessionId !== sessionId) return null;
          return { topic: "harness.event", provisional: true, payload: ev };
        });
        return { streamId, runningTurns, queuedTurns, chatsNotSaved };
      },
      "harness.session.start": async (p, { conn }) => {
        const rt = host.requireProject(p.projectId);
        const confinedCwd = !p.worktreeId && p.cwd ? resolveWorkspaceFolder(rt.root, p.cwd) : undefined;
        const launch = (worktree?: StartSessionInput["worktree"]) =>
          rt.harness.startSession({
            ...(worktree ? { worktree } : {}),
            sessionId: p.sessionId ?? undefined,
            requestId: p.requestId ?? undefined,
            ...(p.threadId ? { threadId: p.threadId } : {}),
            profileId: p.profileId,
            model: p.model ?? null,
            permissionMode: p.permissionMode ?? undefined,
            parentSessionId: p.parentSessionId ?? null,
            cwd: confinedCwd,
            ownerClientId: conn.clientId,
            allowUnverifiedAuth: p.allowUnverifiedAuth ?? false,
            ...(p.resumeThreadId ? { resumeThreadId: p.resumeThreadId } : {}),
          });
        if (!p.worktreeId) return launch();
        if (p.cwd || p.resumeThreadId || !p.threadId)
          throw new ServiceError(
            "INVALID_REQUEST",
            "A worktree requires a thread and controls its own directory and resume identity",
          );
        return inWorktree(
          {
            project: rt.project,
            root: rt.root,
            hostDir: host.hostDir,
            get trusted() {
              return rt.trusted;
            },
          },
          p.worktreeId,
          launch,
        );
      },
      "harness.session.list": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return { sessions: rt.harness.listSessions() };
      },
      "harness.session.close": ({ projectId, sessionId }) =>
        host.requireProject(projectId).harness.closeIdleSession(sessionId),
      "harness.turn.send": async (p, { conn }) => {
        const rt = host.requireProject(p.projectId);
        const { agentLang, manuscriptLang } = p;
        let languageDirective: string | undefined;
        if (agentLang) {
          const msNote =
            manuscriptLang === "en"
              ? " Write manuscript/LaTeX text in English (EN)."
              : manuscriptLang === "ru"
                ? " Пиши текст рукописи и LaTeX на русском языке (RU)."
                : "";
          languageDirective =
            agentLang === "en"
              ? `[ADEPT Language Policy: Reply to the user strictly in English (EN), regardless of the language of the user's message.${msNote}]`
              : `[ADEPT Language Policy: Отвечай пользователю строго на русском языке (RU), независимо от языка сообщения пользователя.${msNote}]`;
        }
        return await rt.harness.sendTurn({
          sessionId: p.sessionId,
          turnId: p.turnId ?? undefined,
          requestId: p.requestId ?? undefined,
          ...(p.threadId ? { threadId: p.threadId } : {}),
          ...(p.taskId ? { taskId: p.taskId } : {}),
          prompt: p.prompt,
          ...(languageDirective ? { languageDirective } : {}),
          ...(p.mode ? { mode: p.mode } : {}),
          ...(p.mutating ? { mutating: true } : {}),
          ...(p.approvedPlanId ? { approvedPlanId: p.approvedPlanId } : {}),
          ...(typeof p.approvedPlanRevision === "number" ? { approvedPlanRevision: p.approvedPlanRevision } : {}),
          ...(p.approvedPlanDigest ? { approvedPlanDigest: p.approvedPlanDigest } : {}),
          pinnedModel: p.pinnedModel,
          ownerClientId: conn.clientId,
          awaitCompletion: p.awaitCompletion ?? true,
        });
      },
      "harness.turn.queue": async (p, { conn }) => {
        const rt = host.requireProject(p.projectId);
        const { agentLang, manuscriptLang } = p;
        const languageDirective = agentLang
          ? agentLang === "en"
            ? `[ADEPT Language Policy: Reply to the user strictly in English (EN), regardless of the language of the user's message.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
            : `[ADEPT Language Policy: Отвечай пользователю строго на русском языке (RU), независимо от языка сообщения пользователя.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
          : undefined;
        return await rt.harness.queueTurn({
          sessionId: p.sessionId,
          turnId: p.turnId ?? undefined,
          requestId: p.requestId ?? undefined,
          ...(p.threadId ? { threadId: p.threadId } : {}),
          ...(p.taskId ? { taskId: p.taskId } : {}),
          prompt: p.prompt,
          ...(languageDirective ? { languageDirective } : {}),
          ...(p.mode ? { mode: p.mode } : {}),
          ...(p.mutating ? { mutating: true } : {}),
          ...(p.approvedPlanId ? { approvedPlanId: p.approvedPlanId } : {}),
          ...(typeof p.approvedPlanRevision === "number" ? { approvedPlanRevision: p.approvedPlanRevision } : {}),
          ...(p.approvedPlanDigest ? { approvedPlanDigest: p.approvedPlanDigest } : {}),
          pinnedModel: p.pinnedModel,
          ownerClientId: conn.clientId,
          awaitCompletion: p.awaitCompletion ?? false,
        });
      },
      "harness.turn.steer": async (p, { conn }) => {
        const rt = host.requireProject(p.projectId);
        const { agentLang, manuscriptLang } = p;
        const languageDirective = agentLang
          ? agentLang === "en"
            ? `[ADEPT Language Policy: Reply to the user strictly in English (EN), regardless of the language of the user's message.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
            : `[ADEPT Language Policy: Отвечай пользователю строго на русском языке (RU), независимо от языка сообщения пользователя.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
          : undefined;
        return await rt.harness.steerTurn({
          sessionId: p.sessionId,
          turnId: p.turnId ?? undefined,
          requestId: p.requestId ?? undefined,
          ...(p.threadId ? { threadId: p.threadId } : {}),
          ...(p.taskId ? { taskId: p.taskId } : {}),
          prompt: p.prompt,
          ...(languageDirective ? { languageDirective } : {}),
          ...(p.mode ? { mode: p.mode } : {}),
          ...(p.mutating ? { mutating: true } : {}),
          ...(p.approvedPlanId ? { approvedPlanId: p.approvedPlanId } : {}),
          ...(typeof p.approvedPlanRevision === "number" ? { approvedPlanRevision: p.approvedPlanRevision } : {}),
          ...(p.approvedPlanDigest ? { approvedPlanDigest: p.approvedPlanDigest } : {}),
          pinnedModel: p.pinnedModel,
          ownerClientId: conn.clientId,
          awaitCompletion: p.awaitCompletion ?? true,
        });
      },
      "harness.turn.unqueue": ({ projectId, sessionId, turnId }) =>
        host.requireProject(projectId).harness.unqueueTurn(sessionId, turnId),
      "harness.turn.interrupt": cancelTurn,
      "harness.turn.cancel": cancelTurn,
      "harness.lease.acquire": ({ projectId, sessionId }, { conn }) => {
        const rt = host.requireProject(projectId);
        return rt.harness.acquireLease(sessionId, conn.clientId);
      },
      "harness.lease.release": ({ projectId, sessionId }, { conn }) => {
        const rt = host.requireProject(projectId);
        return rt.harness.releaseLease(sessionId, conn.clientId);
      },
      "harness.wire.read": ({ projectId, sessionId, afterSeq, limit }) => {
        const rt = host.requireProject(projectId);
        return { records: rt.harness.readWire(sessionId, afterSeq ?? 0, limit ?? 200) };
      },
      "harness.wire.subscribe": ({ projectId, sessionId }, { conn }) => {
        const rt = host.requireProject(projectId);
        const streamId = subscribeAfterAnswer(conn, rt.harnessWireSubs, (rec: WireRecord) =>
          sessionId && rec.sessionId !== sessionId ? null : { topic: "harness.wire", provisional: true, payload: rec },
        );
        return { streamId };
      },
    } satisfies Partial<RpcHandlers>,
  };
}
