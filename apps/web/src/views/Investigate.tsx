import React from "react";
import { useShallow } from "zustand/react/shallow";
import type { InboxItem } from "../../../../packages/contracts/src/browser.ts";
import { CenterStage } from "../components/CenterStage.tsx";
import { SkillDialog } from "../components/SkillDialog.tsx";
import type { Composer } from "../hooks/useComposer.ts";
import { useExperiment } from "../store/experiment.ts";
import { useOpenProject } from "../hooks/useOpenProject.ts";
import type { Preferences } from "../hooks/usePreferences.ts";
import { threadApprovals } from "../lib/approvals.ts";
import { openCrossReview } from "../lib/crossReviewCommands.ts";
import { makeThreadKey } from "../lib/sessionRegistry.ts";
import { turnCommands } from "../lib/turnCommands.ts";
import type { WindowCommands } from "../lib/windowCommands.ts";
import { useAgents } from "../store/agents.ts";
import { setNotice } from "../store/banners.ts";
import { useDecidingApprovals } from "../store/decidingApprovals.ts";
import { createChat } from "../store/projectCommands.ts";
import { openData, shownResults, useProjectData } from "../store/projectData.ts";
import { useProjectList } from "../store/projectList.ts";
import { useTransferStore } from "../store/transfer.ts";
import { useAppStore } from "../store/useAppStore.ts";

const { setRightRailOpen, setThreadSearchOpen, setThreadSearchQuery } = useAppStore.getState();
const { setState: setAgents } = useAgents;

type Props = {
  commands: WindowCommands;
  preferences: Preferences;
  composer: Composer;
  connected: boolean;
  inbox: InboxItem[];
  openImport: () => void;
};

/** The canvas in the middle: the chat with its cards and approvals, the composer, and the first screen without a project. */
export function Investigate({ commands, preferences, composer, connected, inbox, openImport }: Props) {
  const { agents, dispatch, navigation, needsYou, t } = commands;
  const { locale, agentLang, manuscriptLang } = preferences;
  const { activeProjectId, slice, activeThreadId, activeThread } = useOpenProject();
  const experiment = useExperiment(activeProjectId, activeThreadId);
  const [skillProject, setSkillProject] = React.useState<string | null>(null);
  React.useEffect(() => setSkillProject(null), [activeProjectId]);
  const { projects, recent: recentProjects, sampleOpening } = useProjectList();
  const { files, unsavedCards, queue, approvals: approvalHistory } = useProjectData(openData);
  const { summary } = useProjectData(useShallow(shownResults));
  const wasInProject = useProjectData(s => s.before.summary !== null);
  const { harnesses, probeMap, modelsByProfile, loadingProfileId, hostConfig, reviewerHarness } = useAgents();
  const activeTurnsByThread = useAppStore(s => s.activeTurns);
  const followUp = useAppStore(s =>
    activeProjectId && activeThreadId ? s.followUps[makeThreadKey(activeProjectId, activeThreadId)] : undefined,
  );
  const busy = useAppStore(s => s.busy);
  const threadSearchOpen = useAppStore(s => s.threadSearchOpen);
  const threadSearchQuery = useAppStore(s => s.threadSearchQuery);
  const approvalBusy = useDecidingApprovals(s => s.keys);

  // UX-07: is the chosen agent installed? Asked again when the user comes back, perhaps after installing it.
  const { selectedHarness } = composer;
  const isUnknown = !probeMap[selectedHarness] && harnesses.some(h => h.id === selectedHarness);
  const cannotStart = probeMap[selectedHarness]?.canStart === false;
  React.useEffect(() => {
    if (connected && isUnknown) agents.probe();
  }, [agents, connected, isUnknown]);
  React.useEffect(() => {
    if (!cannotStart || !connected) return;
    window.addEventListener("focus", agents.probe);
    return () => window.removeEventListener("focus", agents.probe);
  }, [agents, cannotStart, connected]);

  const activeThreadApprovals = React.useMemo(() => {
    if (!activeProjectId || !activeThreadId) return [];
    const history = approvalHistory?.threadId === activeThreadId ? approvalHistory.items : [];
    return threadApprovals(history, inbox, activeProjectId, activeThreadId);
  }, [approvalHistory, inbox, activeProjectId, activeThreadId]);
  const waiting = React.useMemo(
    () => queue.filter(item => item.threadId !== null && item.threadId === activeThreadId),
    [queue, activeThreadId],
  );
  const activeApprovalBusy = React.useMemo(() => {
    const prefix = `${activeProjectId}::`;
    return new Set([...approvalBusy].filter(k => k.startsWith(prefix)).map(k => k.slice(prefix.length)));
  }, [approvalBusy, activeProjectId]);

  const turns = turnCommands(
    { ...commands, loadModels: agents.loadModels },
    {
      agent: {
        worktreeId: experiment.id,
        profileId: composer.selectedHarness,
        model: composer.modelPin,
        permissionMode: composer.permissionMode,
      },
      agentName: harnesses.find(h => h.id === composer.selectedHarness)?.name ?? composer.selectedHarness,
      models: modelsByProfile[composer.selectedHarness],
      prompt: composer.prompt,
      clearDraft: composer.clearDraft,
      mode: composer.mode,
      agreePlanFirst: composer.agreePlanFirst,
      agentLang,
      manuscriptLang,
    },
  );

  const verifyStore = () =>
    dispatch(async ({ projectId, send }) => {
      const res = await send("journal.verify");
      setNotice(t("notice.storeVerified", { objects: res.objectsVerified, seq: res.sequence }), projectId);
    });

  return (
    <>
      {skillProject && skillProject === activeProjectId && (
        <SkillDialog projectId={skillProject} locale={locale} dispatch={dispatch} close={() => setSkillProject(null)} />
      )}
      <CenterStage
        worktreeId={experiment.id}
        exitWorktree={() => experiment.select()}
        openSkills={() => setSkillProject(activeProjectId)}
        openImport={openImport}
        locale={locale}
        projects={projects}
        recentProjects={recentProjects}
        activeProjectId={activeProjectId}
        harnesses={harnesses}
        probeMap={probeMap}
        modelsByProfile={modelsByProfile}
        loadingProfileId={loadingProfileId}
        selectedHarness={composer.selectedHarness}
        reviewerHarness={reviewerHarness}
        modelPin={composer.modelPin}
        reasoning={composer.reasoning}
        speed={composer.speed}
        mode={composer.mode}
        permissionMode={composer.permissionMode}
        maxPermissionCeiling={composer.permissionCeiling}
        planGatePolicyEnabled={hostConfig?.requirePlanGateForMutating !== false}
        agreePlanFirst={composer.agreePlanFirst}
        onToggleAgreePlanFirst={composer.setAgreePlanFirst}
        prompt={composer.prompt}
        draftStash={slice?.draftStash ?? []}
        promptHistory={slice?.promptHistory ?? []}
        attempts={summary?.attempts ?? []}
        bindingId={summary?.bindingId ?? "oscillator.period"}
        workspaceFiles={files}
        searchOpen={threadSearchOpen}
        searchQuery={threadSearchQuery}
        sendingTurn={Boolean(
          activeProjectId && activeThreadId && activeTurnsByThread[makeThreadKey(activeProjectId, activeThreadId)],
        )}
        followUp={followUp}
        busy={busy}
        sampleOpening={sampleOpening}
        connected={connected}
        openModelPickerSeq={composer.modelPickerSeq}
        items={activeThread?.items ?? unsavedCards}
        waiting={waiting}
        loading={wasInProject && Boolean(activeProjectId) && !slice?.loaded}
        approvals={activeThreadApprovals}
        approvalBusy={activeApprovalBusy}
        onDecideApproval={(approvalId, decision) => {
          if (activeProjectId) void needsYou.decide(activeProjectId, approvalId, decision);
        }}
        onSelectProject={pid => void commands.projects.select(pid)}
        onOpenProject={() => void commands.projects.openFolder()}
        onImportArchive={() => useTransferStore.getState().openImport(null)}
        onExportArchive={() => useTransferStore.getState().openExport(activeProjectId)}
        onOpenRecent={entry => void commands.projects.openRecent(entry)}
        onCreateThread={() => void dispatch(command => createChat(command, t("threads.new")))}
        onOpenSampleProject={() => void commands.projects.openOscillator()}
        onLoadModels={agents.loadModels}
        onSelectModel={composer.selectModel}
        onSelectReviewerHarness={id => setAgents({ reviewerHarness: id })}
        onChangeReasoning={composer.changeReasoning}
        onChangeSpeed={composer.changeSpeed}
        onChangeMode={composer.setMode}
        onChangePermissionMode={composer.choosePermission}
        onChangePrompt={composer.setPrompt}
        onStashDraft={composer.stashDraft}
        onRestoreDraft={composer.restoreDraft}
        onChangeSearchQuery={setThreadSearchQuery}
        onCloseSearch={() => {
          setThreadSearchOpen(false);
          setThreadSearchQuery("");
        }}
        onSendTurn={() => void turns.send()}
        onQueueTurn={() => void turns.followUp("queue")}
        onSteerTurn={() => void turns.followUp("steer")}
        onCancelTurn={() => void turns.cancel()}
        onUnqueueTurn={item => void turns.unqueue(item)}
        onRetryTurn={ctx => void turns.retry(ctx)}
        onSwitchModel={composer.openModelPicker}
        onApprovePlan={planId => void turns.approvePlan(planId)}
        onRejectPlan={planId => void turns.rejectPlan(planId)}
        onRevisePlan={(planId, steps, summary) => void turns.revisePlan(planId, steps, summary)}
        onQuickOscillator={() => void commands.projects.openOscillator()}
        onQuickChecks={() => void commands.runQuickChecks()}
        onQuickCrossReview={() => void openCrossReview(dispatch, t)}
        onVerifyStore={() => void verifyStore()}
        onOpenEvidence={id => {
          setRightRailOpen(true);
          void navigation.loadEvidence(activeProjectId, id);
        }}
      />
    </>
  );
}
