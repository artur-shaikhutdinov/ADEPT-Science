import {
  bindingId as defaultBindingId,
  normalizeResultManifest,
  type DecisionHistoryEntry,
  type ProjectSummary,
} from "../../contracts/src/index.ts";
import type { ProjectState } from "./state.ts";

export function buildProjectSummary(state: ProjectState): ProjectSummary {
  const histories = new Map<string, DecisionHistoryEntry[]>();
  for (const { bindingId, decisionHistory } of state.bindings.values()) {
    for (const entry of decisionHistory) {
      const key = JSON.stringify([bindingId, entry.candidate]);
      const list = histories.get(key);
      if (list) list.push(entry);
      else histories.set(key, [entry]);
    }
  }
  return {
    projectId: state.projectId,
    bindingId: defaultBindingId,
    sequence: state.events.length,
    target: state.target,
    accepted: state.accepted,
    attempts: [...state.jobs].map(([id, j]) => {
      const r = state.results.get(id);
      const t = state.terminals.get(id);
      const binding = state.bindings.get(j.bindingId);
      const target = binding?.target ?? state.target;
      const accepted = binding?.accepted ?? state.accepted;
      const decision = binding?.decisions[id] ?? state.decisions.get(id);
      const decisionHistory = histories.get(JSON.stringify([j.bindingId, id]));
      const receipt = binding?.reviews[id] ?? state.reviews.get(id) ?? null;
      const execution = r ? "complete" : (t?.outcome ?? "incomplete");
      const extraVerifications = state.verifications.get(id);
      const norm = r ? normalizeResultManifest(r, j.bindingId) : null;
      const staleExplanation = state.staleReasons.get(`attempt:${id}`);
      const reproVerifs = state.reproducibilityVerifications.get(id);
      return {
        id,
        bindingId: j.bindingId,
        bindingTarget: target,
        bindingAccepted: binding?.accepted ?? null,
        execution,
        freshness: j.target === target && !staleExplanation ? "current" : "stale",
        review: decision ?? (r ? "pending" : null),
        receipt,
        ...(decisionHistory ? { decisionHistory } : {}),
        published: accepted === id,

        artifactDigest: norm?.primaryArtifactDigest,
        ...(norm
          ? {
              manifestSchema: norm.schema,
              primaryValue: norm.primaryValue,
              primaryUnit: norm.primaryUnit,
              primaryLabel: norm.primaryLabel,
              ...(norm.reproducibility ? { reproducibility: norm.reproducibility } : {}),
            }
          : {}),
        checks: r?.checks,
        ...(extraVerifications?.length ? { verifications: extraVerifications } : {}),
        ...(staleExplanation ? { staleExplanation } : {}),
        ...(reproVerifs?.length ? { reproducibilityVerifications: reproVerifs } : {}),
        ...(t ? { terminal: t } : {}),
        ...(j.snapshot ? { snapshot: j.snapshot } : {}),
        ...(j.sandbox ? { sandbox: j.sandbox } : {}),
      };
    }),
  };
}
