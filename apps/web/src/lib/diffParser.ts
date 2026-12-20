import type { WorkspaceDiffResult, WorkspaceGitStatus } from "../../../../packages/contracts/src/browser.ts";

export type ParsedDiffLine = {
  filePath: string;
  side: "old" | "new" | "context" | "meta";
  revision: "HEAD" | "working-tree";
  oldLine: number | null;
  newLine: number | null;
  text: string;
};

export type GitSurfaceState = {
  repoState: "git" | "not-git" | "unknown";
  headState: "branch" | "detached" | "unknown";
  branchName: string | null;
  worktreeState: "clean" | "dirty" | "not-applicable";
  changedFilesCount: number;
};

/**
 * Separates repository presence, HEAD state (branch vs detached), and worktree dirtiness
 * so "Not a Git repository" and "Working tree is clean" are never displayed simultaneously,
 * and detached HEAD + dirty worktree can be represented accurately together.
 */
export function deriveGitSurfaceState(
  gitStatus: WorkspaceGitStatus | null,
  diffResult: WorkspaceDiffResult | null,
): GitSurfaceState {
  if (!gitStatus) {
    return {
      repoState: "unknown",
      headState: "unknown",
      branchName: null,
      worktreeState: "not-applicable",
      changedFilesCount: 0,
    };
  }
  if (!gitStatus.isGitRepo) {
    return {
      repoState: "not-git",
      headState: "unknown",
      branchName: null,
      worktreeState: "not-applicable",
      changedFilesCount: 0,
    };
  }
  const branch = gitStatus.branch?.trim() || null;
  const isDetached = !branch || branch === "HEAD" || branch.startsWith("(");
  const entriesCount = gitStatus.entries?.length ?? 0;
  const hasDiffText = Boolean(diffResult?.diff?.trim());
  const untrackedCount = diffResult?.untracked?.length ?? 0;
  const dirty = entriesCount > 0 || hasDiffText || untrackedCount > 0;
  return {
    repoState: "git",
    headState: isDetached ? "detached" : "branch",
    branchName: isDetached ? null : branch,
    worktreeState: dirty ? "dirty" : "clean",
    changedFilesCount: Math.max(entriesCount, untrackedCount),
  };
}

/**
 * Parses unified diff output into structured lines anchored to the exact file path,
 * hunk side ("old" | "new"), revision ("HEAD" | "working-tree"), and real line number.
 */
export function parseUnifiedDiff(diffText: string): ParsedDiffLine[] {
  if (!diffText || !diffText.trim()) return [];
  const lines = diffText.split("\n");
  const out: ParsedDiffLine[] = [];
  let currentFile = "diff";
  let oldLine = 0;
  let newLine = 0;

  for (const raw of lines) {
    if (raw.startsWith("diff --git ")) {
      const m = raw.match(/^diff --git a\/(.+?) b\/(.+)$/);
      if (m) currentFile = m[2];
      out.push({
        filePath: currentFile,
        side: "meta",
        revision: "working-tree",
        oldLine: null,
        newLine: null,
        text: raw,
      });
      continue;
    }
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4).trim();
      if (p && p !== "/dev/null") {
        currentFile = p.startsWith("b/") ? p.slice(2) : p;
      }
      out.push({
        filePath: currentFile,
        side: "meta",
        revision: "working-tree",
        oldLine: null,
        newLine: null,
        text: raw,
      });
      continue;
    }
    if (raw.startsWith("--- ")) {
      out.push({ filePath: currentFile, side: "meta", revision: "HEAD", oldLine: null, newLine: null, text: raw });
      continue;
    }
    if (raw.startsWith("@@")) {
      const m = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (m) {
        oldLine = Number(m[1]);
        newLine = Number(m[2]);
      }
      out.push({
        filePath: currentFile,
        side: "meta",
        revision: "working-tree",
        oldLine: null,
        newLine: null,
        text: raw,
      });
      continue;
    }
    if (raw.startsWith("+")) {
      out.push({
        filePath: currentFile,
        side: "new",
        revision: "working-tree",
        oldLine: null,
        newLine,
        text: raw,
      });
      newLine++;
    } else if (raw.startsWith("-")) {
      out.push({
        filePath: currentFile,
        side: "old",
        revision: "HEAD",
        oldLine,
        newLine: null,
        text: raw,
      });
      oldLine++;
    } else {
      out.push({
        filePath: currentFile,
        side: "context",
        revision: "working-tree",
        oldLine: oldLine > 0 ? oldLine : null,
        newLine: newLine > 0 ? newLine : null,
        text: raw,
      });
      if (oldLine > 0) oldLine++;
      if (newLine > 0) newLine++;
    }
  }
  return out;
}
