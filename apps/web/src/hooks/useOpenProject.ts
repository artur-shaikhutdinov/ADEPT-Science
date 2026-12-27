import { useProjectData } from "../store/projectData.ts";
import { useAppStore } from "../store/useAppStore.ts";

/** The project on the screen with its chats. */
export function useOpenProject() {
  const activeProjectId = useProjectData(s => s.activeProjectId);
  const slice = useAppStore(s => (activeProjectId ? s.byProject[activeProjectId] : undefined));
  const threads = slice?.threads ?? [];
  const activeThreadId = slice?.activeThreadId ?? null;
  return {
    activeProjectId,
    slice,
    threads,
    activeThreadId,
    activeThread: threads.find(th => th.threadId === activeThreadId),
  };
}
