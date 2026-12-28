import React from "react";
import { BottomDrawer } from "../components/BottomDrawer.tsx";
import type { useLogJob } from "../hooks/useLogJob.ts";
import type { Preferences } from "../hooks/usePreferences.ts";
import type { useResizablePanels } from "../hooks/useResizablePanels.ts";
import type { useRunOutput } from "../hooks/useRunOutput.ts";
import { translate } from "../i18n/index.ts";
import { quiet, type Dispatcher } from "../lib/dispatcher.ts";
import { errorText } from "../lib/errorText.ts";
import { setAlert } from "../store/banners.ts";
import { openData, useProjectData } from "../store/projectData.ts";
import { closeTerminal, openTerminal, resizeTerminal, sendToTerminal } from "../store/projectQueries.ts";
import { useAppStore } from "../store/useAppStore.ts";

const { setDrawerOpen, setDrawerTab, setLeftRailOpen, setRightRailOpen } = useAppStore.getState();

type Props = {
  dispatch: Dispatcher["dispatch"];
  preferences: Preferences;
  panels: ReturnType<typeof useResizablePanels>;
  isShort: boolean;
  isNarrow: boolean;
  runOutputs: ReturnType<typeof useRunOutput>;
  logJob: ReturnType<typeof useLogJob>;
  probeMode: boolean;
};

/** The panel at the bottom: the terminal, what the agents have sent, and what the runs have printed. */
export function Drawer({ dispatch, preferences, panels, isShort, isNarrow, runOutputs, logJob, probeMode }: Props) {
  const { locale, theme } = preferences;
  const showError = (err: unknown) => setAlert(errorText((key, vars) => translate(locale, key, vars), err));
  const { logState, startLogJob, cancelLogJob } = logJob;
  const { wire, terminal } = useProjectData(openData);
  const { terminalId } = terminal;
  const drawerOpen = useAppStore(s => s.drawerOpen);
  const drawerTab = useAppStore(s => s.drawerTab);

  const handleOpenTerminal = () => dispatch(({ client, projectId }) => openTerminal(client, projectId));

  const handleCloseTerminal = () => dispatch(({ client, projectId }) => closeTerminal(client, projectId, terminalId));

  const handleSendTerminal = (data: string) =>
    dispatch(({ client, projectId }) => sendToTerminal(client, projectId, terminalId, data));

  const handleResizeTerminal = React.useCallback(
    (cols: number, rows: number) =>
      void dispatch(({ client, projectId }) => resizeTerminal(client, projectId, terminalId, { cols, rows }), quiet),
    [dispatch, terminalId],
  );

  return (
    <BottomDrawer
      locale={locale}
      theme={theme}
      open={drawerOpen}
      height={panels.sizes.bottom}
      isOverlay={isShort}
      resizing={panels.dragging === "bottom"}
      tab={drawerTab}
      onToggleOpen={() => {
        setDrawerOpen(v => {
          const next = !v;
          if (next && isNarrow) {
            setLeftRailOpen(false);
            setRightRailOpen(false);
          }
          return next;
        });
      }}
      onSelectTab={setDrawerTab}
      onStartResize={e => panels.startDrag("bottom", e)}
      onNudgeHeight={delta => panels.nudge("bottom", delta)}
      onResetHeight={() => panels.resetPanel("bottom")}
      terminalId={terminalId}
      terminalChunks={terminal.chunks}
      terminalOutput={terminal.output}
      onOpenTerminal={() => void handleOpenTerminal()}
      onCloseTerminal={() => void handleCloseTerminal()}
      onSendTerminal={cmd => void handleSendTerminal(cmd)}
      onResizeTerminal={handleResizeTerminal}
      wireRecords={wire}
      runOutputs={runOutputs}
      logState={logState}
      showBenchControls={probeMode}
      onRunLoad={() => void startLogJob().catch(showError)}
      onCancelLoad={() => void cancelLogJob().catch(showError)}
    />
  );
}
