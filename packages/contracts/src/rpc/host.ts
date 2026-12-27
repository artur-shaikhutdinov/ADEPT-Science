import { z } from "zod";
import type { HostProjectListItem } from "./projects.ts";
import { returns } from "./shared.ts";

export type HostInfo = {
  hostId: string;
  pid: number;
  hostDir: string;
  ipcEndpoint: string;
  wsUrl: string;
  httpUrl: string;
  /** The file that the host was started from. A host of an older version does not say it. */
  daemonEntry?: string;
  projects: HostProjectListItem[];
  inboxCount: number;
};

export const hostMethods = {
  // A client of another version asks a host who it is and stops it with these three (`ensureHost` in
  // `apps/server/src/client.ts`). So they need nothing, refuse no field, and are open to every client.
  "host.ping": returns<{ pid: number; hostId: string; rss: number }>()({ params: z.object({}), errors: [] }),
  "host.info": returns<HostInfo>()({ params: z.object({}), errors: [] }),
  /** Stops the host after the answer, unless a project has active work. */
  "host.shutdown": returns<{ stopping: true }>()({ params: z.object({}), errors: ["ATTEMPT_ACTIVE"] }),
};
