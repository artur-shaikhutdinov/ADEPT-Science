import type { Command } from "../lib/dispatcher.ts";
import { useAppStore } from "./useAppStore.ts";

// Commands of the user about one project, as `dispatch` runs them.

/** Creates a chat at the top of the list and shows it. Returns its ID. */
export async function createChat({ projectId, send }: Command, title: string): Promise<string> {
  const created = await send("thread.create", { title });
  const { getSlice, setProjectThreads } = useAppStore.getState();
  setProjectThreads(projectId, [created, ...getSlice(projectId).threads], created.threadId);
  return created.threadId;
}
