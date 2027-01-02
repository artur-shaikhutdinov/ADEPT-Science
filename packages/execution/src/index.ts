export { endsWithin } from "./ends-within.ts";
export { isInside } from "./inside.ts";
export {
  assertFullPath,
  captureFrozenSnapshot,
  cleanupDirectory,
  isFullPath,
  materializeSnapshot,
} from "./snapshot.ts";
export {
  createAsyncGitRunner,
  createGitRunner,
  getGitDriverCacheStats,
  GIT_UNAVAILABLE,
  gitVersionProblem,
  MIN_GIT_VERSION,
  parseGitVersion,
  resetGitDriverCache,
  runGit,
  runGitAsync,
  type AsyncGitRunner,
  type GitAsyncRunResult,
  type GitDriverCacheStats,
  type GitRunner,
  type GitRunnerOptions,
  type GitRunOptions,
} from "./git.ts";
export {
  buildLinuxGitSandboxSpec,
  buildMacosGitSandboxProfile,
  buildMacosGitSandboxSpec,
  buildWindowsGitSandboxSpec,
  isWinGitRoPathGranted,
  prepareGitSandboxSpawn,
  probeGitSandbox,
  resetGitSandboxCache,
  resolveGitMountDirs,
  type GitSandboxDriver,
  type GitSandboxMode,
  type GitSandboxProbeResult,
  type GitSandboxSpawnSpec,
} from "./git-sandbox.ts";
export {
  assertRequiredControls,
  buildScrubbedEnv,
  prepareSandboxSpawn,
  probeSandbox,
  resolveRuntime,
  THREAD_POOL_ENV,
  threadPoolSize,
  type SandboxSpawnSpec,
} from "./sandbox.ts";
export { dataFileProof, loadRunKey, ownRunKey, realProjectDir } from "./run-proof.ts";
export { resetLinuxProbeCache } from "./sandbox-linux.ts";
export { resetWinSandboxCache } from "./sandbox-win.ts";
export {
  runSandboxedScriptOnce,
  sandboxedRunError,
  type SandboxedScriptRunOptions,
  type SandboxedScriptRunResult,
} from "./sandbox-runner.ts";
export { isProcessAlive, ScriptSupervisor } from "./supervisor.ts";
export { reconcileApply, type ApplyIntent, type ApplyRecovery, type WorktreeObservation } from "./worktree-recovery.ts";
