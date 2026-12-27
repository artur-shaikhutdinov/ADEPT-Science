import { z } from "zod";
import type {
  TerminalReplay,
  TerminalSessionInfo,
  WorkspaceDiffResult,
  WorkspaceFileContent,
  WorkspaceFileEntry,
  WorkspaceGitStatus,
} from "../browser.ts";
import { returns, optional, text, requiredText, numeric, projectId, unsubscribe } from "./shared.ts";

/** Any text: an unknown terminal has an answer of its own, also an empty one. */
const terminalId = z.string({ error: "terminalId is required" });
const outputStreamId = z.string({ error: "streamId is required" }).min(1, { error: "streamId is required" });
const maxChars = optional(z.number({ error: "maxChars must be a number" }));

/** The end of an output stream, which the host keeps outside the journal. `totalBytes` counts all of it. */
export type StreamTail = { streamId: string; data: string; totalBytes: number };

export const workspaceMethods = {
  /** At most 500 entries. The host refuses a path that leads out of the project, also through a link. */
  "workspace.files.list": returns<{ files: WorkspaceFileEntry[] }>()({
    params: z.object({
      projectId,
      /** Empty means the project folder. */
      dir: optional(text("dir")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "workspace.files.read": returns<WorkspaceFileContent>()({
    params: z.object({ projectId, path: requiredText("File path") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "workspace.git.status": returns<WorkspaceGitStatus>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "workspace.diff.turn": returns<WorkspaceDiffResult>()({
    params: z.object({
      projectId,
      /** Empty means all files. */
      path: optional(text("path")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Starts the shell of the user. */
  "terminal.open": returns<TerminalSessionInfo>()({
    params: z.object({
      projectId,
      /** An existing folder inside the project, also through a link. A relative path counts from there; empty means it. */
      cwd: optional(text("cwd")),
      cols: optional(z.number({ error: "cols must be a number" })),
      rows: optional(z.number({ error: "rows must be a number" })),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "terminal.list": returns<{ terminals: TerminalSessionInfo[] }>()({
    params: z.object({ projectId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** Called for every key. */
  "terminal.input": returns<{ accepted: boolean }>()({
    params: z.object({ projectId, terminalId, data: text("data") }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** The answer has the size that the terminal got: the host keeps it inside its limits. */
  "terminal.resize": returns<{ resized: boolean; cols: number; rows: number }>()({
    params: z.object({
      projectId,
      terminalId,
      cols: optional(numeric("cols")),
      rows: optional(numeric("rows")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "terminal.close": returns<{ closed: boolean }>()({
    params: z.object({ projectId, terminalId }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** The size and the generation are only there for one terminal. */
  "terminal.subscribe": returns<
    { streamId: string } & Pick<TerminalReplay, "buffer" | "seq"> & Partial<TerminalReplay>
  >()({
    params: z.object({
      projectId,
      /** Empty means all terminals of the project, from now on. */
      terminalId: optional(text("terminalId")),
    }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "terminal.unsubscribe": unsubscribe,
  /** An unknown stream is empty. */
  "stream.read": returns<StreamTail>()({
    params: z.object({ projectId, streamId: outputStreamId, maxChars }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  /** The events have the `subscriptionId` as their stream ID: `streamId` is the output stream. */
  "stream.subscribe": returns<StreamTail & { subscriptionId: string }>()({
    params: z.object({ projectId, streamId: outputStreamId, maxChars }),
    errors: ["PROJECT_NOT_OPEN"],
  }),
  "stream.unsubscribe": unsubscribe,
};
