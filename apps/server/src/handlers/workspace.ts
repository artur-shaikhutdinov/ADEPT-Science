// The files, git state and terminals of an open project: `workspace.*`, `terminal.*`.
import { randomUUID } from "node:crypto";
import { confirmGit, previewGit } from "../worktree-git.ts";
import { checkpoints } from "../worktrees.ts";
import {
  removeWorktree,
  previewWorktree,
  createWorktree,
  worktrees,
  diffWorktree,
  applyWorktree,
  restoreCheckpoint,
} from "../worktrees.ts";
import { previewGitSkills, activateGitSkills, copyProjectSkill, skillCatalog, pinProjectSkill } from "../skills.ts";
import { currentSkillPolicies, currentSkillPins } from "../../../../packages/domain/src/skill-selection.ts";
import { ServiceError, type TerminalDataEvent } from "../../../../packages/contracts/src/index.ts";
import type { GitSandboxProbeResult } from "../../../../packages/execution/src/index.ts";
import { getGitStatus, getTurnDiff, listWorkspaceFiles, readWorkspaceFile } from "../workspace.ts";
import { unsubscribe, type ProjectHost, type RpcHandlers } from "./shared.ts";

export type WorkspaceHost = ProjectHost<"harness" | "root" | "trusted" | "terminals" | "terminalSubs" | "project"> & {
  gitSandboxProbe?: () => GitSandboxProbeResult;
  hostDir: string;
};

export function workspaceHandlers(host: WorkspaceHost) {
  const gitOptions = (trusted: boolean) => ({
    sandbox: trusted ? ("off" as const) : ("required" as const),
    ...(host.gitSandboxProbe ? { sandboxProbe: host.gitSandboxProbe } : {}),
  });
  return {
    mapped: {
      "worktree.git.preview": ({ projectId, worktreeId }) =>
        previewGit({ ...host.requireProject(projectId), hostDir: host.hostDir }, worktreeId),
      "worktree.git.confirm": ({ projectId, requestId, ...decision }) => {
        const rt = host.requireProject(projectId);
        if (rt.harness.usesWorktree(decision.worktreeId))
          throw new ServiceError("CONFIG_CONFLICT", "Close the experiment sessions first");
        return confirmGit({ ...rt, hostDir: host.hostDir }, decision, requestId);
      },
      "worktree.checkpoints": ({ projectId }) => checkpoints(host.requireProject(projectId).project),
      "worktree.apply": ({ projectId, requestId, ...selection }) =>
        applyWorktree({ ...host.requireProject(projectId), hostDir: host.hostDir }, selection, requestId),
      "worktree.restore": ({ projectId, requestId, checkpointId, preserveExternal }) =>
        restoreCheckpoint(
          { ...host.requireProject(projectId), hostDir: host.hostDir },
          checkpointId,
          requestId,
          preserveExternal,
        ),
      "worktree.diff": ({ projectId, worktreeId }) =>
        diffWorktree({ ...host.requireProject(projectId), hostDir: host.hostDir }, worktreeId),
      "worktree.preview": ({ projectId, includeNew, excludeTracked }) => {
        const { root, trusted } = host.requireProject(projectId);
        return previewWorktree(root, trusted, includeNew, excludeTracked);
      },
      "worktree.remove": ({ projectId, requestId, ...target }) => {
        const rt = host.requireProject(projectId);
        if (rt.harness.usesWorktree(target.worktreeId))
          throw new ServiceError("ATTEMPT_ACTIVE", "Close the worktree session first");
        return removeWorktree({ ...rt, hostDir: host.hostDir }, target, requestId);
      },
      "worktree.list": ({ projectId }) => Array.from(worktrees(host.requireProject(projectId).project).values()),
      "worktree.create": ({ projectId, requestId, ...selection }) => {
        const { root, trusted, project } = host.requireProject(projectId);
        return createWorktree(project, root, host.hostDir, trusted, requestId, selection);
      },
      "skill.library": async ({ projectId, command }) => {
        const rt = host.requireProject(projectId);
        if (!rt.trusted) throw new ServiceError("UNAUTHORIZED", "Trusted project required");
        try {
          if (command.kind === "activate") {
            const ref = await activateGitSkills(host.hostDir, rt.project.projectId, command.reviewDigest);
            return { kind: "activated" as const, commit: ref.commit };
          }
          const { reviewDigest, next, previous, changes, skills } = await previewGitSkills(
            host.hostDir,
            rt.project.projectId,
            command.id,
            command.remote,
            command.allowCopy,
          );
          return {
            kind: "preview" as const,
            reviewDigest,
            commit: next.commit,
            previousCommit: previous?.commit,
            previousCopy: previous?.allowCopy,
            changes,
            skills,
          };
        } catch {
          // Never return Git command lines, local paths or credential helper output.
          throw new ServiceError("CONFIG_CONFLICT", "Cannot verify library. Review the source and preview again.");
        }
      },
      "skill.list": ({ projectId }) => {
        const { root, project } = host.requireProject(projectId);
        return skillCatalog(root, { hostDir: host.hostDir, projectId: project.projectId });
      },
      "skill.policies": ({ projectId }) => currentSkillPolicies(host.requireProject(projectId).project.events),
      "skill.policy": ({ projectId, requestId, ...data }) => {
        const { project } = host.requireProject(projectId);
        project.commit({ type: "SkillPolicyChanged", requestId, data });
        return currentSkillPolicies(project.events);
      },
      "skill.copy": ({ projectId, requestId, ...change }) => {
        const { project, root, trusted } = host.requireProject(projectId);
        if (!trusted) throw new ServiceError("UNAUTHORIZED", "Only trusted projects may receive a method copy");
        return copyProjectSkill(project, root, host.hostDir, requestId, change);
      },
      "skill.pins": ({ projectId }) =>
        Array.from(currentSkillPins(host.requireProject(projectId).project.events).values()),
      "skill.pin": ({ projectId, requestId, ...change }) => {
        const { project, root } = host.requireProject(projectId);
        return pinProjectSkill(project, root, requestId, change, host.hostDir);
      },
      "workspace.files.list": ({ projectId, dir }) => {
        const rt = host.requireProject(projectId);
        return { files: listWorkspaceFiles(rt.root, dir ?? "") };
      },
      "workspace.files.read": ({ projectId, path }) => readWorkspaceFile(host.requireProject(projectId).root, path),
      "workspace.git.status": ({ projectId }) => {
        const rt = host.requireProject(projectId);
        return getGitStatus(rt.root, gitOptions(rt.trusted));
      },
      "workspace.diff.turn": ({ projectId, path }) => {
        const rt = host.requireProject(projectId);
        return getTurnDiff(rt.root, path ?? undefined, gitOptions(rt.trusted));
      },

      // --- Interactive Terminal (V-05) ---
      "terminal.open": ({ projectId, cwd, cols, rows }) =>
        host
          .requireProject(projectId)
          .terminals.open({ cwd: cwd ?? undefined, cols: cols ?? undefined, rows: rows ?? undefined }),
      "terminal.list": ({ projectId }) => ({ terminals: host.requireProject(projectId).terminals.list() }),
      "terminal.input": ({ projectId, terminalId, data }) =>
        host.requireProject(projectId).terminals.input(terminalId, data),
      "terminal.resize": ({ projectId, terminalId, cols, rows }) =>
        host.requireProject(projectId).terminals.resize(terminalId, cols ?? 80, rows ?? 24),
      "terminal.close": ({ projectId, terminalId }) => host.requireProject(projectId).terminals.close(terminalId),
      "terminal.subscribe": ({ projectId, terminalId }, { conn }) => {
        const rt = host.requireProject(projectId);
        // Before the subscription is added: an unknown terminal is refused, and that client could never end it.
        const initial = terminalId ? rt.terminals.getBuffer(terminalId) : { buffer: "", seq: 0 };
        const streamId = randomUUID();
        const fn = (ev: TerminalDataEvent) => {
          if (terminalId && ev.terminalId !== terminalId) return;
          conn.send({
            kind: "evt",
            streamId,
            topic: "terminal.data",
            seq: ev.seq,
            provisional: true,
            payload: ev,
          });
        };
        rt.terminalSubs.set(streamId, fn);
        conn.cleanups.set(streamId, () => rt.terminalSubs.delete(streamId));
        return { streamId, ...initial };
      },
      "terminal.unsubscribe": unsubscribe,
    } satisfies Partial<RpcHandlers>,
  };
}
