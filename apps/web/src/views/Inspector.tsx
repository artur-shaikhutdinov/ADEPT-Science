import type React from "react";
import { useShallow } from "zustand/react/shallow";
import { RightInspector } from "../components/RightInspector.tsx";
import { WorktreePanel } from "../components/WorktreePanel.tsx";
import type { Locale } from "../i18n/index.ts";
import { openCrossReview } from "../lib/crossReviewCommands.ts";
import type { WindowCommands } from "../lib/windowCommands.ts";
import { setReason, setWithdrawReason, useDecisions } from "../store/decisions.ts";
import { selection, useNavigation } from "../store/navigation.ts";
import { openData, openProjectId, ownResults, shownResults, useProjectData } from "../store/projectData.ts";
import { useProjectList } from "../store/projectList.ts";
import { readFile } from "../store/projectQueries.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { WsTransportClient } from "../transport/client.ts";

const { change: changeProject } = useProjectData.getState();
const { setRightRailOpen } = useAppStore.getState();
const NO_REASONS = {};

type Props = {
  commands: WindowCommands;
  client: WsTransportClient | null;
  locale: Locale;
  connected: boolean;
  importSignal: number;
  width: number;
  rightIsOverlay: boolean;
  isNarrow: boolean;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  /** Adds a line to what the user is writing to the agent. */
  quote: (snippet: string) => void;
};

/** The right panel: evidence, comparison, graph, review decisions and the files of the project. */
export function Inspector({ commands, client, locale, connected, importSignal, quote, ...panel }: Props) {
  const { width, rightIsOverlay, isNarrow, scrollRef } = panel;
  const { decisions, dispatch, navigation, t } = commands;
  const activeProjectId = useProjectData(s => s.activeProjectId);
  const { outbox, reviewConflict, files, gitStatus, diff, selectedFile, selectedAttemptId, evidence, compared } =
    useProjectData(openData);
  const trusted = useProjectList(s => s.projects.find(p => p.projectId === activeProjectId)?.trusted);
  const { summary, graph } = useProjectData(useShallow(shownResults));
  const resultsAreOwn = useProjectData(ownResults) !== null;
  const { reasons, withdrawReasons, held: heldDecision } = useDecisions();
  const view = useNavigation();
  const inspectorTab = useAppStore(s => s.inspectorTab);
  const busy = useAppStore(s => s.busy);
  // The reasons belong to the results on the screen, which may still be those of the project before.
  const resultsOf = summary?.projectId ?? "";

  return (
    <RightInspector
      worktrees={
        activeProjectId && connected ? (
          <WorktreePanel
            key={activeProjectId}
            project={activeProjectId}
            dispatch={dispatch}
            locale={locale}
            refresh={() => void commands.refreshWorkspace()}
          />
        ) : null
      }
      scienceEpoch={view.scienceEpoch}
      dataClient={client}
      importSignal={importSignal}
      dataProject={activeProjectId}
      locale={locale}
      width={width}
      isOverlay={rightIsOverlay}
      isFullscreen={isNarrow}
      onCloseOverlay={() => setRightRailOpen(false)}
      tab={inspectorTab}
      onSelectTab={navigation.selectTab}
      canNavBack={selection.canBack()}
      canNavForward={selection.canForward()}
      onNavBack={navigation.back}
      onNavForward={navigation.forward}
      scrollRef={scrollRef}
      onScrollInspector={scrollTop => {
        selection.updateCurrent({ scrollPosition: scrollTop });
      }}
      selectedAttemptId={selectedAttemptId}
      compareLeftId={compared.leftId}
      compareRightId={compared.rightId}
      compareMode={view.compareMode}
      leftEvidence={compared.left}
      rightEvidence={compared.right}
      resultsAreOwn={resultsAreOwn}
      onChangeCompareLeft={leftId => navigation.compare({ leftId })}
      onChangeCompareRight={rightId => navigation.compare({ rightId })}
      onChangeCompareMode={navigation.setCompareMode}
      graphViewport={
        activeProjectId ? selection.getGraphViewport(activeProjectId, selectedAttemptId || "root") : undefined
      }
      onGraphViewportChange={vp => {
        if (activeProjectId) {
          selection.setGraphViewport(activeProjectId, selectedAttemptId || "root", vp);
        }
      }}
      graphView={view.graphView}
      onGraphView={navigation.showGraphView}
      graphDepth={view.graphDepth}
      onChangeGraphDepth={graphDepth => navigation.adjust({ graphDepth })}
      graphFullscreen={view.graphFullscreen}
      onChangeGraphFullscreen={graphFullscreen => navigation.adjust({ graphFullscreen })}
      graphFocusedNodeId={view.focusedNodeId}
      onChangeGraphFocusedNodeId={focusedNodeId => navigation.adjust({ focusedNodeId })}
      onSelectAttemptFromGraph={navigation.selectAttemptFromGraph}
      onOpenReviewModal={attemptId => {
        if (!summary || summary.projectId !== openProjectId()) return;
        changeProject(summary.projectId, { selectedAttemptId: attemptId });
        void openCrossReview(dispatch, t, attemptId);
      }}
      reviewConflict={reviewConflict}
      onDismissConflict={() => activeProjectId && changeProject(activeProjectId, { reviewConflict: null })}
      onRefreshState={() => {
        const projectId = openProjectId();
        if (projectId) void commands.updateResults(projectId);
      }}
      summary={summary}
      graph={graph}
      comparison={compared.comparison}
      evidence={evidence}
      filter={view.filter}
      onChangeFilter={filter => navigation.adjust({ filter })}
      reasons={reasons[resultsOf] ?? NO_REASONS}
      onChangeReason={(candidate, reason) => setReason(resultsOf, candidate, reason)}
      withdrawReasons={withdrawReasons[resultsOf] ?? NO_REASONS}
      onChangeWithdrawReason={(candidate, reason) => setWithdrawReason(resultsOf, candidate, reason)}
      busy={busy}
      connected={connected}
      outbox={outbox}
      onDecideReview={decisions.decide}
      onWithdrawDecision={decisions.withdraw}
      heldDecision={heldDecision}
      onRetryOutbox={decisions.retry}
      onLoadEvidence={id => void navigation.loadEvidence(summary?.projectId, id)}
      onDecideObjection={(revId, objId, status, reason, resolvedByAttempt) =>
        graph && void decisions.decideObjection(graph.projectId, revId, objId, status, reason, resolvedByAttempt)
      }
      workspaceFiles={files}
      selectedFile={selectedFile}
      onReadFile={rel => void dispatch(({ client, projectId }) => readFile(client, projectId, rel))}
      gitStatus={gitStatus}
      diffResult={diff}
      projectTrusted={trusted}
      onSetProjectTrust={async trusted => {
        await commands.projects.setTrust(trusted);
      }}
      onRefreshWorkspace={() => void commands.refreshWorkspace()}
      onInsertDiffComment={(filePath, lineNum, lineText, meta) => {
        const tag = meta ? ` (${meta.revision}, ${meta.side} L${lineNum})` : ` L${lineNum}`;
        quote(`<file path="${filePath}"/>${tag}: \`${lineText.trim().slice(0, 80)}\`\n`);
      }}
    />
  );
}
