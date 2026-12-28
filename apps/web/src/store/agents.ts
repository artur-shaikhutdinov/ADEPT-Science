import { create } from "zustand";
import type {
  HarnessDiagnosticRecord,
  HarnessModelsResult,
  HarnessProfile,
  HostConfig,
  HostConfigProblem,
  KeychainStatus,
} from "../../../../packages/contracts/src/index.ts";
import type { HarnessProbeSummary } from "../components/SettingsView.tsx";

type Agents = {
  harnesses: HarnessProfile[];
  probeMap: Record<string, HarnessProbeSummary>;
  modelsByProfile: Record<string, HarnessModelsResult>;
  diagnosticsByProfile: Record<string, HarnessDiagnosticRecord | null>;
  conformanceErrorByProfile: Record<string, string>;
  /** The agent whose models are being read. */
  loadingProfileId: string | null;
  /** The agent that is being checked. */
  runningDiagnosticId: string | null;
  hostDir: string | null;
  hostConfig: HostConfig | null;
  hostConfigProblem: HostConfigProblem | null;
  keychainStatus: KeychainStatus | null;
  reviewerHarness: string;
  reviewerModelPin: string;
  /** The user's own agent that the dialog changes, or null for a new one. */
  editingAcpProfile: HarnessProfile | null;
};

/** The agents, the settings and the keys of the host. */
export const useAgents = create<Agents>(() => ({
  harnesses: [],
  probeMap: {},
  modelsByProfile: {},
  diagnosticsByProfile: {},
  conformanceErrorByProfile: {},
  loadingProfileId: null,
  runningDiagnosticId: null,
  hostDir: null,
  hostConfig: null,
  hostConfigProblem: null,
  keychainStatus: null,
  reviewerHarness: "kimi",
  reviewerModelPin: "",
  editingAcpProfile: null,
}));

/** The name of an agent, or its ID if the list has not come yet. */
export const agentName = (profileId: string) =>
  useAgents.getState().harnesses.find(h => h.id === profileId)?.name ?? profileId;
