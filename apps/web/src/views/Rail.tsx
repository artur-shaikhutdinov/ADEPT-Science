import type { InboxItem } from "../../../../packages/contracts/src/browser.ts";
import { LeftRail } from "../components/LeftRail.tsx";
import { useOpenProject } from "../hooks/useOpenProject.ts";
import type { Preferences } from "../hooks/usePreferences.ts";
import type { WindowCommands } from "../lib/windowCommands.ts";
import { useDecidingApprovals } from "../store/decidingApprovals.ts";
import { createChat } from "../store/projectCommands.ts";
import { openData, openProjectId, shownResults, useProjectData } from "../store/projectData.ts";
import { useProjectList } from "../store/projectList.ts";
import { useTransferStore } from "../store/transfer.ts";
import { useAppStore } from "../store/useAppStore.ts";

const { setLeftRailOpen, setViewMode } = useAppStore.getState();

type Props = {
  commands: WindowCommands;
  preferences: Preferences;
  connected: boolean;
  inbox: InboxItem[];
  width: number;
  leftIsOverlay: boolean;
  isNarrow: boolean;
};

/** The left panel: projects, chats, and what waits for the user in all projects. */
export function Rail({ commands, preferences, connected, inbox, width, leftIsOverlay, isNarrow }: Props) {
  const { chats, decisions, dispatch, needsYou, t } = commands;
  const { locale, setLocale, theme, toggleTheme } = preferences;
  const { activeProjectId, slice, threads, activeThreadId } = useOpenProject();
  const projects = useProjectList(s => s.projects);
  const outbox = useProjectData(s => openData(s).outbox);
  const syncedAt = useProjectData(s => shownResults(s).syncedAt);
  const approvalBusy = useDecidingApprovals(s => s.keys);
  const undoArchived = slice?.undoArchived ?? null;

  return (
    <LeftRail
      locale={locale}
      theme={theme}
      width={width}
      isOverlay={leftIsOverlay}
      isFullscreen={isNarrow}
      projects={projects}
      activeProjectId={activeProjectId}
      threads={threads}
      activeThreadId={activeThreadId}
      undoArchived={undoArchived}
      inbox={inbox}
      outbox={outbox}
      connected={connected}
      lastSyncedAt={syncedAt}
      onRetryOutbox={decisions.retry}
      onSelectProject={pid => {
        void commands.projects.select(pid);
        if (leftIsOverlay) setLeftRailOpen(false);
      }}
      onOpenProject={() => void commands.projects.openFolder()}
      onImportArchive={() => {
        useTransferStore.getState().openImport(null);
        if (leftIsOverlay) setLeftRailOpen(false);
      }}
      onExportArchive={pid => {
        useTransferStore.getState().openExport(pid);
        if (leftIsOverlay) setLeftRailOpen(false);
      }}
      onCloseProject={pid => void commands.projects.close(pid)}
      onSelectThread={tid => {
        const pid = openProjectId();
        if (!pid) return;
        useAppStore.getState().setActiveThreadId(pid, tid);
        if (leftIsOverlay) setLeftRailOpen(false);
      }}
      onCreateThread={() => void dispatch(command => createChat(command, t("threads.new")))}
      onSetThreadTriage={(tid, triage) => void dispatch(command => chats.move(command, tid, triage))}
      onArchiveThread={tid => {
        const chat = threads.find(x => x.threadId === tid);
        if (chat) void dispatch(command => chats.archive(command, chat));
      }}
      onUndoArchive={() => {
        const pid = openProjectId();
        if (pid && undoArchived) void chats.restore(pid, undoArchived);
      }}
      approvalBusy={approvalBusy}
      onDecideApproval={needsYou.decide}
      onInspectInboxItem={item => {
        void needsYou.inspect(item);
        if (leftIsOverlay) setLeftRailOpen(false);
      }}
      onOpenSettings={() => setViewMode("settings")}
      onSetLocale={setLocale}
      onToggleTheme={toggleTheme}
      onCloseOverlay={() => setLeftRailOpen(false)}
    />
  );
}
