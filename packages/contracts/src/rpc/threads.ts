import { z } from "zod";
import type { ResearchThread, ThreadMessageItem, ThreadTriageBucket } from "../browser.ts";
import { returns, optional, text, projectId } from "./shared.ts";

/** A chat. An unknown one, also an empty one, has an answer of its own. */
const threadId = z.string({ error: "threadId is required" });
const triageBuckets = ["pinned", "active", "working", "settled", "archived"] as const satisfies ThreadTriageBucket[];
/** Where the window shows a chat. An unknown bucket counts as none. */
const triage = z.enum(triageBuckets).nullish().catch(undefined);
const notItemIds = "changed must be an array of item IDs";

export const threadsMethods = {
  "thread.list": returns<{ threads: ResearchThread[] }>()({
    params: z.object({
      projectId,
      includeArchived: optional(z.boolean({ error: "includeArchived must be a boolean" })),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "thread.history": returns<ResearchThread>()({
    params: z.object({ projectId, threadId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "thread.create": returns<ResearchThread>()({
    params: z.object({ projectId, title: optional(text("title")), triage }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "thread.update": returns<ResearchThread>()({
    params: z.object({
      projectId,
      threadId,
      /** Blank keeps the current one. */
      title: optional(text("title")),
      triage,
      /** Kept as they came. */
      items: optional(z.array(z.custom<ThreadMessageItem>(), { error: "items must be a list" })),
      /**
       * The IDs of the items that are new or different: only these are taken from `items`. Left out, as by older clients,
       * `items` replaces all. So null is refused: this client did not ask for that.
       */
      changed: z.array(z.string({ error: notItemIds }), { error: notItemIds }).optional(),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "thread.archive": returns<ResearchThread>()({
    params: z.object({ projectId, threadId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Without a bucket, and with "archived", the chat becomes active. */
  "thread.restore": returns<ResearchThread>()({
    params: z.object({ projectId, threadId, triage }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
};
