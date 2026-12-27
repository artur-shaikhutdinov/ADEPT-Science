import React from "react";
import type { PermissionMode } from "../../../../packages/contracts/src/browser.ts";
import { CustomAcpModal } from "../components/CustomAcpModal.tsx";
import { SettingsView } from "../components/SettingsView.tsx";
import type { Preferences } from "../hooks/usePreferences.ts";
import type { Locale } from "../i18n/index.ts";
import type { AgentCommands } from "../lib/agentCommands.ts";
import { useAgents } from "../store/agents.ts";
import { setAlert } from "../store/banners.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { ConnectionState } from "../transport/client.ts";

const { setState: setAgents } = useAgents;
const { setCustomAcpModalOpen, setSettingsTab, setViewMode } = useAppStore.getState();

type Props = {
  agents: AgentCommands;
  preferences: Preferences;
  connection: ConnectionState;
  isDesktop: boolean;
  permissionMode: PermissionMode;
  approvalNotices?: { on: boolean; onChange: (on: boolean) => void };
  onResetPanelSizes: () => void;
};

export function Settings({ agents, preferences, connection, ...props }: Props) {
  const settingsTab = useAppStore(s => s.settingsTab);
  const host = useAgents();

  // The approvals are shown as the host judges them, so it is asked again when an agent or an approval changes.
  const { harnesses } = host;
  const agentsWithKeys = harnesses.some(h => !h.builtin && h.envRefs.length > 0);
  const grants = host.hostConfig?.profileCredentialGrants;
  React.useEffect(() => {
    if (settingsTab === "credentials" && connection === "connected" && agentsWithKeys) {
      agents.probe();
    }
  }, [settingsTab, connection, agentsWithKeys, harnesses, grants, agents]);

  React.useEffect(() => {
    if (connection === "connected") {
      agents.refreshDiagnostics();
    }
  }, [connection, agents]);

  return (
    <SettingsView
      locale={preferences.locale}
      theme={preferences.theme}
      agentLang={preferences.agentLang}
      manuscriptLang={preferences.manuscriptLang}
      connection={connection}
      harnesses={harnesses}
      probeMap={host.probeMap}
      modelsByProfile={host.modelsByProfile}
      diagnosticsByProfile={host.diagnosticsByProfile}
      hostConfig={host.hostConfig}
      hostConfigProblem={host.hostConfigProblem}
      keychainStatus={host.keychainStatus}
      isDesktop={props.isDesktop}
      loadingProfileId={host.loadingProfileId}
      runningDiagnosticId={host.runningDiagnosticId}
      conformanceErrorByProfile={host.conformanceErrorByProfile}
      reviewerHarness={host.reviewerHarness}
      reviewerModelPin={host.reviewerModelPin}
      permissionMode={props.permissionMode}
      activeTab={settingsTab}
      onSelectTab={setSettingsTab}
      onBack={() => setViewMode("workspace")}
      onSetLocale={loc => {
        preferences.setLocale(loc);
        void agents.updateConfig({ languages: { ui: loc } }).catch(() => {});
      }}
      onSetAgentLang={loc => {
        preferences.setAgentLang(loc);
        void agents.updateConfig({ languages: { agent: loc } }).catch(() => {});
      }}
      onSetManuscriptLang={loc => {
        preferences.setManuscriptLang(loc);
        void agents.updateConfig({ languages: { manuscript: loc } }).catch(() => {});
      }}
      onToggleTheme={preferences.toggleTheme}
      approvalNotices={props.approvalNotices}
      onProbeHarnesses={agents.probe}
      onLoadModels={id => agents.loadModels(id, true)}
      onResetModelHealth={agents.resetModelHealth}
      onRunConformance={agents.runConformance}
      onRunLiveProbe={agents.runLiveProbe}
      onUpdateHostConfig={agents.updateConfig}
      onUpdateSecurityPolicy={agents.updateSecurityPolicy}
      onSetSecret={agents.setSecret}
      onDeleteSecret={agents.deleteSecret}
      onRefreshKeychain={agents.refreshKeychain}
      onOpenCustomAcpModal={() => {
        setAgents({ editingAcpProfile: null });
        setCustomAcpModalOpen(true);
      }}
      onEditCustomAcp={prof => {
        setAgents({ editingAcpProfile: prof });
        setCustomAcpModalOpen(true);
      }}
      onRevokeGrant={agents.revokeGrant}
      onRemoveCustomAcp={agents.removeCustom}
      onSelectReviewerHarness={id => {
        setAgents({ reviewerHarness: id });
        void agents.updateConfig({ reviewerHarness: id }).catch(err => setAlert((err as Error).message));
      }}
      onChangeReviewerModelPin={pin => {
        setAgents({ reviewerModelPin: pin });
        void agents.updateConfig({ reviewerModelPin: pin.trim() || null }).catch(() => {});
      }}
      onResetPanelSizes={props.onResetPanelSizes}
    />
  );
}

/** The dialog for an agent of the user's own. */
export function CustomAgent({ agents, locale }: { agents: AgentCommands; locale: Locale }) {
  const open = useAppStore(s => s.customAcpModalOpen);
  const editingProfile = useAgents(s => s.editingAcpProfile);
  return (
    <CustomAcpModal
      locale={locale}
      open={open}
      editingProfile={editingProfile}
      onClose={() => {
        setCustomAcpModalOpen(false);
        setAgents({ editingAcpProfile: null });
      }}
      onSubmit={agents.registerCustom}
    />
  );
}
