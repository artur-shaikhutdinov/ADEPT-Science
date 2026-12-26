// The sessions and turns of the agents in a project, and what the user decides about them: `harness.session.*`,
// `harness.turn.*`, `harness.lease.*`, `harness.approval.*`, `harness.plan.*`, `harness.events.subscribe` and
// `harness.wire.*`. The harness manager checks the permission mode; a handler only names the client that asks. Not here: the
// agents themselves and their models (profiles.ts), and the end of the two subscriptions (projects.ts).
import type { NormalizedTurnEvent } from "../../../../packages/contracts/src/index.ts";
import type { WireRecord } from "../../../../packages/harness/src/index.ts";
import {
  subscribeAfterAnswer,
  type ProjectHost,
  type RpcHandlers,
  type UnmappedCall,
  type UnmappedHandlers,
} from "./shared.ts";

export type HarnessHost = ProjectHost<"harness" | "harnessEventSubs" | "harnessWireSubs"> & {
  /** Sends the inbox items of all open projects to its subscribers. */
  broadcastInbox: () => void;
};

export function harnessHandlers(host: HarnessHost) {
  const cancelTurn = async ({ p, projectId }: UnmappedCall) => {
    const rt = host.requireProject(projectId);
    return await rt.harness.cancelTurn(
      String(p.sessionId || ""),
      p.turnId,
      typeof p.timeoutMs === "number" ? p.timeoutMs : 4000,
    );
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
        const streamId = subscribeAfterAnswer(conn, rt.harnessEventSubs, (ev: NormalizedTurnEvent) =>
          sessionId && ev.sessionId !== sessionId ? null : { topic: "harness.event", provisional: true, payload: ev },
        );
        return { streamId, runningTurns };
      },
    } satisfies Partial<RpcHandlers>,
    unmapped: {
      "harness.session.start": async ({ conn, p, projectId, requestId }) => {
        const rt = host.requireProject(projectId);
        return await rt.harness.startSession({
          sessionId: p.sessionId,
          requestId,
          profileId: String(p.profileId || ""),
          model: p.model ?? null,
          permissionMode: p.permissionMode,
          parentSessionId: p.parentSessionId ?? null,
          cwd: p.cwd,
          ownerClientId: conn.clientId,
          allowUnverifiedAuth: Boolean(p.allowUnverifiedAuth),
          ...(typeof p.resumeThreadId === "string" && p.resumeThreadId ? { resumeThreadId: p.resumeThreadId } : {}),
        });
      },
      "harness.session.list": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return { sessions: rt.harness.listSessions() };
      },
      "harness.turn.send": async ({ conn, p, projectId, requestId }) => {
        const rt = host.requireProject(projectId);
        const rawPrompt = String(p.prompt || "");
        const agentLang = p.agentLang === "en" || p.agentLang === "ru" ? p.agentLang : null;
        const manuscriptLang = p.manuscriptLang === "en" || p.manuscriptLang === "ru" ? p.manuscriptLang : null;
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
          sessionId: String(p.sessionId || ""),
          turnId: p.turnId,
          requestId,
          ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
          ...(typeof p.taskId === "string" && p.taskId ? { taskId: p.taskId } : {}),
          prompt: rawPrompt,
          ...(languageDirective ? { languageDirective } : {}),
          ...(p.mode === "plan" || p.mode === "research" || p.mode === "review" ? { mode: p.mode } : {}),
          ...(p.mutating === true ? { mutating: true } : {}),
          ...(typeof p.approvedPlanId === "string" && p.approvedPlanId ? { approvedPlanId: p.approvedPlanId } : {}),
          ...(typeof p.approvedPlanRevision === "number" ? { approvedPlanRevision: p.approvedPlanRevision } : {}),
          ...(typeof p.approvedPlanDigest === "string" && p.approvedPlanDigest
            ? { approvedPlanDigest: p.approvedPlanDigest }
            : {}),
          pinnedModel: p.pinnedModel,
          ownerClientId: conn.clientId,
          awaitCompletion: p.awaitCompletion !== false,
        });
      },
      "harness.turn.queue": async ({ conn, p, projectId, requestId }) => {
        const rt = host.requireProject(projectId);
        const rawPrompt = String(p.prompt || "");
        const agentLang = p.agentLang === "en" || p.agentLang === "ru" ? p.agentLang : null;
        const manuscriptLang = p.manuscriptLang === "en" || p.manuscriptLang === "ru" ? p.manuscriptLang : null;
        const languageDirective = agentLang
          ? agentLang === "en"
            ? `[ADEPT Language Policy: Reply to the user strictly in English (EN), regardless of the language of the user's message.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
            : `[ADEPT Language Policy: Отвечай пользователю строго на русском языке (RU), независимо от языка сообщения пользователя.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
          : undefined;
        return await rt.harness.queueTurn({
          sessionId: String(p.sessionId || ""),
          turnId: p.turnId,
          requestId,
          ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
          ...(typeof p.taskId === "string" && p.taskId ? { taskId: p.taskId } : {}),
          prompt: rawPrompt,
          ...(languageDirective ? { languageDirective } : {}),
          ...(p.mode === "plan" || p.mode === "research" || p.mode === "review" ? { mode: p.mode } : {}),
          ...(p.mutating === true ? { mutating: true } : {}),
          ...(typeof p.approvedPlanId === "string" && p.approvedPlanId ? { approvedPlanId: p.approvedPlanId } : {}),
          ...(typeof p.approvedPlanRevision === "number" ? { approvedPlanRevision: p.approvedPlanRevision } : {}),
          ...(typeof p.approvedPlanDigest === "string" && p.approvedPlanDigest
            ? { approvedPlanDigest: p.approvedPlanDigest }
            : {}),
          pinnedModel: p.pinnedModel,
          ownerClientId: conn.clientId,
          awaitCompletion: Boolean(p.awaitCompletion),
        });
      },
      "harness.turn.steer": async ({ conn, p, projectId, requestId }) => {
        const rt = host.requireProject(projectId);
        const rawPrompt = String(p.prompt || "");
        const agentLang = p.agentLang === "en" || p.agentLang === "ru" ? p.agentLang : null;
        const manuscriptLang = p.manuscriptLang === "en" || p.manuscriptLang === "ru" ? p.manuscriptLang : null;
        const languageDirective = agentLang
          ? agentLang === "en"
            ? `[ADEPT Language Policy: Reply to the user strictly in English (EN), regardless of the language of the user's message.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
            : `[ADEPT Language Policy: Отвечай пользователю строго на русском языке (RU), независимо от языка сообщения пользователя.${manuscriptLang === "en" ? " Write manuscript/LaTeX text in English (EN)." : manuscriptLang === "ru" ? " Пиши текст рукописи и LaTeX на русском языке (RU)." : ""}]`
          : undefined;
        return await rt.harness.steerTurn({
          sessionId: String(p.sessionId || ""),
          turnId: p.turnId,
          requestId,
          ...(typeof p.threadId === "string" && p.threadId ? { threadId: p.threadId } : {}),
          ...(typeof p.taskId === "string" && p.taskId ? { taskId: p.taskId } : {}),
          prompt: rawPrompt,
          ...(languageDirective ? { languageDirective } : {}),
          ...(p.mode === "plan" || p.mode === "research" || p.mode === "review" ? { mode: p.mode } : {}),
          ...(p.mutating === true ? { mutating: true } : {}),
          ...(typeof p.approvedPlanId === "string" && p.approvedPlanId ? { approvedPlanId: p.approvedPlanId } : {}),
          ...(typeof p.approvedPlanRevision === "number" ? { approvedPlanRevision: p.approvedPlanRevision } : {}),
          ...(typeof p.approvedPlanDigest === "string" && p.approvedPlanDigest
            ? { approvedPlanDigest: p.approvedPlanDigest }
            : {}),
          pinnedModel: p.pinnedModel,
          ownerClientId: conn.clientId,
          awaitCompletion: p.awaitCompletion !== false,
        });
      },
      "harness.turn.interrupt": cancelTurn,
      "harness.turn.cancel": cancelTurn,
      "harness.lease.acquire": ({ conn, p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.harness.acquireLease(String(p.sessionId || ""), conn.clientId);
      },
      "harness.lease.release": ({ conn, p, projectId }) => {
        const rt = host.requireProject(projectId);
        return rt.harness.releaseLease(String(p.sessionId || ""), conn.clientId);
      },
      "harness.wire.read": ({ p, projectId }) => {
        const rt = host.requireProject(projectId);
        return {
          records: rt.harness.readWire(String(p.sessionId || ""), Number(p.afterSeq ?? 0), Number(p.limit ?? 200)),
        };
      },
      "harness.wire.subscribe": ({ conn, p, projectId }) => {
        const rt = host.requireProject(projectId);
        const filterSession = typeof p.sessionId === "string" ? p.sessionId : null;
        const streamId = subscribeAfterAnswer(conn, rt.harnessWireSubs, (rec: WireRecord) =>
          filterSession && rec.sessionId !== filterSession
            ? null
            : { topic: "harness.wire", provisional: true, payload: rec },
        );
        return { streamId };
      },
    } satisfies UnmappedHandlers,
  };
}
