import type {
  ClientOutboxEntry,
  EvidencePacketPreview,
  Receipt,
  RpcParamsOf,
} from "../../../../packages/contracts/src/index.ts";
import { comparablePair, readCompared, type ComparedPair } from "../lib/comparedResults.ts";
import type { ScientificSelectionManager } from "../lib/scientificSelection.ts";
import { logError } from "../lib/logError.ts";
import { stripAnsi } from "../lib/terminalText.ts";
import { ClientRpcError, type WsTransportClient } from "../transport/client.ts";
import { clearOutboxEntry, listOutboxEntries } from "./outbox.ts";
import { NO_TERMINAL, openProjectId, ownResults, useProjectData } from "./projectData.ts";
import { useAppStore } from "./useAppStore.ts";

// Requests about one project. Each answer goes to that project in the store, also if another one is open by then.

type Client = Pick<WsTransportClient, "request">;

const data = () => useProjectData.getState();

/**
 * Reads the summary and the graph again, and chooses what is compared. `readList` reads the list of projects, which
 * belongs to the same refresh.
 */
export async function readResults(client: Client, projectId: string, readList: () => Promise<unknown>): Promise<void> {
  const [summary, graph] = await Promise.all([
    client.request("project.inspect", {}, { projectId }),
    client.request("graph.snapshot", {}, { projectId }),
    readList(),
  ]);
  const syncedAt = new Date().toISOString();
  data().change(projectId, ({ compared }) => {
    const change = comparablePair(summary, compared) ?? { comparison: null, left: null, right: null };
    return { summary, graph, syncedAt, sequence: summary.sequence, compared: { ...compared, ...change } };
  });
}

/**
 * Shows an attempt of this project, unless the user has chosen another one meanwhile, or another project: `selection`
 * knows. Returns whether it is shown.
 */
export async function readEvidence(
  client: Client,
  selection: ScientificSelectionManager,
  projectId: string,
  attemptId: string,
): Promise<boolean> {
  if (openProjectId() !== projectId) return false;
  const token = selection.beginRequest(projectId, attemptId);
  const wanted = () => selection.isCurrentRequest(token, projectId, attemptId);
  try {
    const evidence = await client.request("graph.evidence.get", { attemptId }, { projectId });
    if (!wanted()) return false;
    data().change(projectId, { evidence });
    return true;
  } catch (err) {
    if (wanted()) throw err;
    return false;
  }
}

/** The user chooses what is compared. Returns false while the list is still that of the project before. */
export function chooseCompared(pair: Partial<ComparedPair>): boolean {
  const projectId = ownResults(data());
  if (projectId) data().change(projectId, ({ compared }) => ({ compared: { ...compared, ...pair } }));
  return projectId !== null;
}

/** Reads the two results that are compared, unless others are chosen by then. */
export async function readComparison(
  client: Client,
  projectId: string,
  readPlot: Parameters<typeof readCompared>[3],
): Promise<void> {
  const { leftId, rightId } = data().of(projectId).compared;
  if (!leftId || !rightId || leftId === rightId) return;
  const asked = data().ask();
  const results = await readCompared(client, projectId, { leftId, rightId }, readPlot);
  data().answer(projectId, "compared", asked, ({ compared }) =>
    compared.leftId === leftId && compared.rightId === rightId ? { compared: { ...compared, ...results } } : {},
  );
}

/** Opens the dialog for the review of an attempt, and reads what would be sent. */
export async function openPacket(client: Client, projectId: string, attempt: string, bindingId: string): Promise<void> {
  if (openProjectId() !== projectId) return;
  const asked = data().ask();
  // The dialog may have been closed, or opened for another attempt.
  const show = (packet: { asked: number; preview: EvidencePacketPreview } | null) =>
    data().change(projectId, ({ packet: shown }) => (shown?.asked === asked ? { packet } : {}));
  data().change(projectId, { packet: { asked, preview: null } });
  try {
    const preview = await client.request("review.packet.preview", { attempt, bindingId }, { projectId });
    show({ asked, preview });
  } catch (err) {
    show(null);
    throw err;
  }
}

/** Decides an objection of this project. Returns false, and sends nothing, if another project is open by now. */
export async function decideObjection(
  client: Client,
  projectId: string,
  decision: Omit<RpcParamsOf<"review.objection.decide">, "projectId" | "requestId">,
): Promise<boolean> {
  if (openProjectId() !== projectId) return false;
  await client.request("review.objection.decide", decision, { projectId });
  return true;
}

/** Asks the host for the receipt of each decision that is still in the outbox. Those with one are done. */
export async function reconcileOutbox(
  client: Client,
  projectId: string,
  done: (receipt: Receipt) => void,
): Promise<void> {
  const outbox: ClientOutboxEntry[] = [];
  for (const entry of await listOutboxEntries(projectId)) {
    const { requestId } = entry;
    try {
      const receipt = await client.request("journal.receipt", { requestId }, { projectId });
      if (receipt) {
        await clearOutboxEntry(projectId, requestId);
        done(receipt);
      } else outbox.push(entry);
    } catch {
      outbox.push(entry);
    }
  }
  data().change(projectId, { outbox });
}

/** Reads the approvals of the chat that is open in the project. Without an answer the last ones stay. */
export async function readApprovals(client: Client, projectId: string): Promise<void> {
  const openThread = () => useAppStore.getState().getSlice(projectId).activeThreadId;
  const threadId = openThread();
  if (!threadId) return;
  const asked = data().ask();
  const answer = await client.request("harness.approval.list", { threadId }, { projectId }).catch(error => {
    logError("The approvals of the chat were not read", error);
    return null;
  });
  if (!answer || openThread() !== threadId) return;
  data().answer(projectId, "approvals", asked, { approvals: { threadId, items: answer.approvals ?? [] } });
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

/** Ends the stream of a terminal. Its shell goes on. If that fails, the window leaves out what still comes. */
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
  await subscribeToTerminal(client, projectId, terminalId);
}

/** Shows the text of a terminal that is open here: all that the host has of it, and what comes. */
async function subscribeToTerminal(client: Client, projectId: string, terminalId: string): Promise<void> {
  // The project was left, or another terminal was opened.
  const gone = () => data().of(projectId).terminal.terminalId !== terminalId;
  const sub = await client.request("terminal.subscribe", { terminalId }, { projectId }).catch(error => {
    // Without its stream a terminal shows nothing, whatever the user types.
    if (gone()) return null;
    throw error;
  });
  if (!sub) return;
  if (gone() || data().of(projectId).terminal.streamId) {
    if (sub.streamId) await endTerminalStream(client, projectId, sub.streamId);
    return;
  }
  const { buffer, seq } = sub;
  data().change(projectId, ({ terminal }) => {
    const { ptyGeneration: generation = terminal.last.generation } = sub;
    return {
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
    };
  });
}

/** The project was opened again, for example after a lost connection: its terminal has no stream any more. */
export async function followTerminal(client: Client, projectId: string): Promise<void> {
  const { terminalId, closing } = data().of(projectId).terminal;
  if (!terminalId || closing) return;
  try {
    await subscribeToTerminal(client, projectId, terminalId);
  } catch (error) {
    const code = error instanceof ClientRpcError ? error.failure.code : null;
    // The next connection does it again.
    if (code === "TRANSPORT_ERROR") return;
    // The host does not have it any more. Its last text stays on the screen.
    if (code === "INVALID_REQUEST")
      data().change(projectId, ({ terminal }) =>
        terminal.terminalId === terminalId ? { terminal: { ...NO_TERMINAL, output: terminal.output } } : {},
      );
    throw error;
  }
}

/** Whether what the user types into this terminal goes to it. */
export function terminalTakesInput(projectId: string, terminalId: string | null): terminalId is string {
  const { terminal } = data().of(projectId);
  return terminalId !== null && terminal.terminalId === terminalId && !terminal.closing;
}

// A pane that is being removed still has the ID of its own terminal, which may be of the project before.
export async function sendToTerminal(client: Client, projectId: string, terminalId: string | null, data: string) {
  if (terminalTakesInput(projectId, terminalId))
    await client.request("terminal.input", { terminalId, data }, { projectId });
}

export async function resizeTerminal(
  client: Client,
  projectId: string,
  terminalId: string | null,
  size: { cols: number; rows: number },
) {
  if (terminalTakesInput(projectId, terminalId))
    await client.request("terminal.resize", { terminalId, ...size }, { projectId });
}

export async function closeTerminal(client: Client, projectId: string, terminalId: string | null): Promise<void> {
  if (!terminalTakesInput(projectId, terminalId)) return;
  const { streamId } = data().of(projectId).terminal;
  // From now on nothing goes to this terminal, although it is shown until the host has ended the shell. xterm also sends
  // input by itself, for example when it loses the focus.
  data().change(projectId, ({ terminal }) => ({ terminal: { ...terminal, closing: true, streamId: null } }));
  if (streamId) await endTerminalStream(client, projectId, streamId);
  try {
    await client.request("terminal.close", { terminalId }, { projectId });
  } catch (error) {
    // Its shell may still run, so the user can try again.
    data().change(projectId, ({ terminal }) =>
      terminal.terminalId === terminalId ? { terminal: { ...terminal, closing: false } } : {},
    );
    throw error;
  }
  data().change(projectId, ({ terminal }) =>
    // The last text stays on the screen, without a terminal.
    terminal.terminalId === terminalId ? { terminal: { ...NO_TERMINAL, output: terminal.output } } : {},
  );
}
