import type { HostConfig, InboxItem } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { agentName } from "../store/agents.ts";
import { setAlert } from "../store/banners.ts";
import { createChats } from "../store/chats.ts";
import { openProjectId } from "../store/projectData.ts";
import { loadProjectList } from "../store/projectList.ts";
import { readApprovals, readResults, readWorkspace } from "../store/projectQueries.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { WsTransportClient } from "../transport/client.ts";
import { createAgentCommands } from "./agentCommands.ts";
import { createDecisionCommands } from "./decisionCommands.ts";
import { createDispatcher, quiet } from "./dispatcher.ts";
import { HostStateOrder } from "./hostState.ts";
import type { layoutOf } from "./layout.ts";
import { errorText } from "./errorText.ts";
import { isConnectionLost, logError } from "./logError.ts";
import { createNavigationCommands, type NavigationPage } from "./navigationCommands.ts";
import { createNeedsYouCommands } from "./needsYouCommands.ts";
import { createProjectCommands } from "./projectOpening.ts";
import { runQuickChecks } from "./quickChecks.ts";
import { ThreadSessionRegistry } from "./sessionRegistry.ts";

export type WindowCommands = ReturnType<typeof createWindowCommands>;

/**
 * Everything that the user can do in the window and that does not depend on what the composer shows. It is made once and
 * reads the stores when a command begins, so no view can hold a command from an earlier state of the window.
 */
export function createWindowCommands(to: {
  client: () => WsTransportClient | null;
  t: Translate;
  page: NavigationPage & {
    layout: () => ReturnType<typeof layoutOf>;
    pickFolder: () => Promise<string | null>;
    revealApproval: () => void;
    decisionFailed: () => void;
  };
  showInbox: (items: InboxItem[]) => void;
  configChanged: (config: HostConfig) => void;
}) {
  const { client, t, page } = to;
  const dispatcher = createDispatcher({ client, openProject: openProjectId, t, showError: setAlert });
  const { dispatch } = dispatcher;
  const hostOrder = new HostStateOrder();
  const registry = new ThreadSessionRegistry();

  const showTurns = () => useAppStore.setState({ activeTurns: registry.snapshotActiveTurns() });
  const refreshResults = async (projectId: string) => {
    const connected = client();
    if (connected) await readResults(connected, projectId, () => loadProjectList(connected));
  };
  /** The same where no command waits for it. A user who still sees the old results learns that. */
  const updateResults = (projectId: string) =>
    refreshResults(projectId).catch(err => {
      if (openProjectId() !== projectId || isConnectionLost(err)) return logError("The results were not read", err);
      setAlert(t("center.resultsNotRead", { message: errorText(t, err) }), projectId);
    });
  const refreshWorkspace = () => dispatch(({ client, projectId }) => readWorkspace(client, projectId), quiet);
  const refreshInbox = async () => {
    const connected = client();
    if (!connected) return;
    const { connection } = hostOrder;
    try {
      const now = await connected.request("host.inbox.list");
      if (hostOrder.takesInbox(now, connection)) to.showInbox(now.items);
    } catch (err) {
      logError("Needs You was not read", err);
    }
  };
  const refreshApprovals = async (projectId: string) => {
    const connected = client();
    if (connected) await readApprovals(connected, projectId);
  };

  const chats = createChats({ dispatch, t, registry, agentName, showTurns });
  const agents = createAgentCommands({ ...dispatcher, client, t, hostOrder, configChanged: to.configChanged });
  const decisions = createDecisionCommands({ dispatch, client, t, refreshResults, refreshInbox });
  const projects = createProjectCommands({
    ...dispatcher,
    client,
    t,
    registry,
    chats,
    decisions,
    refreshResults,
    refreshInbox,
    pickFolder: page.pickFolder,
  });
  const navigation = createNavigationCommands({ dispatch, openProject: projects.open, page });
  const needsYou = createNeedsYouCommands({
    dispatch,
    client,
    t,
    navigation,
    openProject: projects.open,
    selectProject: projects.select,
    refreshInbox,
    refreshApprovals,
    layout: page.layout,
    revealApproval: page.revealApproval,
    decisionFailed: page.decisionFailed,
  });

  return {
    ...dispatcher,
    t,
    runQuickChecks: () => dispatch(command => runQuickChecks(command, chats, t)),
    hostOrder,
    registry,
    showTurns,
    refreshResults,
    updateResults,
    refreshWorkspace,
    refreshInbox,
    refreshApprovals,
    chats,
    agents,
    decisions,
    projects,
    navigation,
    needsYou,
  };
}
