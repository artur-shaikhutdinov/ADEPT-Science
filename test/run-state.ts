// The state file of a script run as the supervisor writes it, for tests that leave one behind.
import * as fs from "node:fs";
import path from "node:path";
import { ownRunKey, runProof, type RunClaim } from "../packages/execution/src/run-proof.ts";
import type { Project } from "../packages/storage/src/index.ts";

type State = Record<string, unknown> & { attemptId: string; pid: number };

/** The proof that a host with this key gives to a run of the project. Without a key it is a supervisor of this process. */
export function proofFor(project: Project, state: State, key: Buffer = ownRunKey): string {
  const { attemptId, pid, process, scopeUnit } = state as RunClaim;
  const projectDir = fs.realpathSync.native(project.dir);
  return runProof(key, { projectDir, projectId: project.projectId, attemptId, pid, process, scopeUnit });
}

/** Leaves the state behind with its proof, so that only what it says can keep reconcile() from the process. */
export function leaveState(project: Project, state: State, key?: Buffer) {
  const folder = path.join(project.dir, "runtime", "attempts", state.attemptId);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, "state.json"), JSON.stringify({ ...state, proof: proofFor(project, state, key) }));
}
