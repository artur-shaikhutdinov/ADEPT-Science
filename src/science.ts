import { Project } from "./storage.ts";
import { runOscillatorWorkflow } from "../packages/science/src/worker.ts";
export function oscillator(p: Project, id: string, stiffness: number, seedError = false) {
  return runOscillatorWorkflow(p, { attemptId: id, stiffnessNm: stiffness, seedUnitError: seedError });
}
export async function demo(p: Project) {
  await oscillator(p, "R1", 4);
  p.commit({
    requestId: "publish-R1",
    type: "Accepted",
    data: { attempt: "R1", expectedTarget: p.results.get("R1")!.attempt.inputRevision, expectedAccepted: null },
  });
  await oscillator(p, "unit-error", 4, true);
  await oscillator(p, "R2", 9);
  return p.summary();
}
