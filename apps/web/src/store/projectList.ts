import { create } from "zustand";
import type { HostProjectsListResult } from "../../../../packages/contracts/src/index.ts";
import { AnswerOrder } from "../lib/hostState.ts";
import { readSaved } from "../lib/readSaved.ts";
import type { SampleOpening } from "../lib/sampleProgress.ts";
import type { WsTransportClient } from "../transport/client.ts";

/** The restore report (`restore.at`) whose notice the user dismissed (FUN-03). */
const RESTORE_NOTICE_DISMISSED_KEY = "adept.restoreNoticeDismissedAt";

type ProjectList = {
  projects: HostProjectsListResult["projects"];
  // FUN-03: host recents, the startup restore report and registry problems.
  recent: HostProjectsListResult["recent"];
  restore: HostProjectsListResult["restore"] | null;
  dismissedRestoreAt: string | null;
  registryError: string | null;
  // UX-01 (#80): the tutorial sample being opened. Separate from `busy`, so it blocks only the tutorial Open buttons.
  sampleOpening: SampleOpening | null;
};

/** The projects of the host, as it told them last. */
export const useProjectList = create<ProjectList>(() => ({
  projects: [],
  recent: [],
  restore: null,
  dismissedRestoreAt: readSaved(RESTORE_NOTICE_DISMISSED_KEY, null),
  registryError: null,
  sampleOpening: null,
}));

const answers = new AnswerOrder();

export async function loadProjectList(client: Pick<WsTransportClient, "request">): Promise<HostProjectsListResult> {
  const asked = answers.ask();
  const list = await client.request("host.projects.list");
  if (!answers.takes("projects", asked)) return list;
  useProjectList.setState({
    projects: list.projects ?? [],
    recent: list.recent ?? [],
    restore: list.restore ?? null,
    registryError: list.registryError ?? null,
  });
  return list;
}

export function dismissRestoreNotice(at: string) {
  useProjectList.setState({ dismissedRestoreAt: at });
  try {
    window.localStorage.setItem(RESTORE_NOTICE_DISMISSED_KEY, at);
  } catch {
    // Without storage the notice stays dismissed until the window reloads.
  }
}

export const isOpenInHost = (projectId: string) =>
  useProjectList.getState().projects.some(p => p.projectId === projectId);
