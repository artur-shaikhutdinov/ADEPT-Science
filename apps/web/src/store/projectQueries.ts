import type { GraphSnapshot, ProjectSummary } from "../../../../packages/contracts/src/index.ts";
import { stripAnsi } from "../lib/terminalText.ts";
import type { WsTransportClient } from "../transport/client.ts";
import { NO_TERMINAL, useProjectData } from "./projectData.ts";

// Requests about one project. Each answer goes to that project in the store, also if another one is open by then.

type Client = Pick<WsTransportClient, "request">;

const data = () => useProjectData.getState();

/** Reads the summary and the graph again. `readList` reads the list of projects, which belongs to the same refresh. */
export async function readResults(
  client: Client,
  projectId: string,
  readList: () => Promise<unknown>,
): Promise<{ summary: ProjectSummary; graph: GraphSnapshot }> {
  const [summary, graph] = await Promise.all([
    client.request("project.inspect", {}, { projectId }),
    client.request("graph.snapshot", {}, { projectId }),
    readList(),
  ]);
  data().change(projectId, { summary, graph, syncedAt: new Date().toISOString(), sequence: summary.sequence });
  return { summary, graph };
}

export async function readWorkspace(client: Client, projectId: string): Promise<void> {
  const asked = data().ask();
  const [{ files }, gitStatus, diff] = await Promise.all([
    client.request("workspace.files.list", {}, { projectId }),
    client.request("workspace.git.status", {}, { projectId }),
    client.request("workspace.diff.turn", {}, { projectId }),
  ]);
  data().answer(projectId, "workspace", asked, { files, gitStatus, diff });
}

/** Shows a file of the project, unless the user has chosen another one meanwhile. */
export async function readFile(client: Client, projectId: string, path: string): Promise<void> {
  const asked = data().ask();
  const selectedFile = await client.request("workspace.files.read", { path }, { projectId });
  data().answer(projectId, "file", asked, { selectedFile });
}

/** Ends the stream of a terminal. Its shell goes on. */
export async function endTerminalStream(client: Client, projectId: string, streamId: string): Promise<void> {
  await client.request("terminal.unsubscribe", { streamId }, { projectId }).catch(() => {});
}

export async function openTerminal(client: Client, projectId: string): Promise<void> {
  const { streamId: earlier } = data().of(projectId).terminal;
  if (earlier) {
    await endTerminalStream(client, projectId, earlier);
    data().change(projectId, ({ terminal }) => ({ terminal: { ...terminal, streamId: null } }));
  }
  const { terminalId, ptyGeneration } = await client.request("terminal.open", { cols: 100, rows: 24 }, { projectId });
  // A window forgets the terminals of a project that it leaves, so it does not show one that comes later either.
  if (data().activeProjectId !== projectId) return;
  data().change(projectId, {
    terminal: { ...NO_TERMINAL, terminalId, last: { generation: ptyGeneration, seq: 0 } },
  });
  const sub = await client.request("terminal.subscribe", { terminalId }, { projectId }).catch(() => null);
  if (!sub) return;
  if (data().of(projectId).terminal.terminalId !== terminalId) {
    // The project was left, or another terminal was opened.
    if (sub.streamId) await endTerminalStream(client, projectId, sub.streamId);
    return;
  }
  const { buffer, seq, ptyGeneration: generation = ptyGeneration } = sub;
  data().change(projectId, ({ terminal }) => ({
    terminal: {
      ...terminal,
      streamId: sub.streamId,
      ...(buffer
        ? {
            last: { generation, seq },
            chunks: [{ seq, data: buffer, ptyGeneration: generation, isReplay: true }],
            output: stripAnsi(buffer).slice(-128000),
          }
        : {}),
    },
  }));
}

/** Whether what the user types into this terminal goes to it. */
export function terminalTakesInput(projectId: string, terminalId: string | null): terminalId is string {
  const { terminal } = data().of(projectId);
  return terminalId !== null && terminal.terminalId === terminalId && !terminal.closing;
}

export async function closeTerminal(client: Client, projectId: string, terminalId: string | null): Promise<void> {
  if (!terminalTakesInput(projectId, terminalId)) return;
  const { streamId } = data().of(projectId).terminal;
  // From now on nothing goes to this terminal, although it is shown until the host has ended the shell. xterm also sends
  // input by itself, for example when it loses the focus.
  data().change(projectId, ({ terminal }) => ({ terminal: { ...terminal, closing: true, streamId: null } }));
  if (streamId) await endTerminalStream(client, projectId, streamId);
  await client.request("terminal.close", { terminalId }, { projectId }).catch(() => {});
  data().change(projectId, ({ terminal }) =>
    // The last text stays on the screen, without a terminal.
    terminal.terminalId === terminalId ? { terminal: { ...NO_TERMINAL, output: terminal.output } } : {},
  );
}
