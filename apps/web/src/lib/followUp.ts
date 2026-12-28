import type { Locale } from "../i18n/index.ts";
import type { WsTransportClient } from "../transport/client.ts";

/** A message for a session whose turn still runs. The languages are those of the settings now, as for any other turn. */
export type FollowUp = {
  sessionId: string;
  prompt: string;
  mode: "plan" | "research" | "review";
  agentLang: Locale;
  manuscriptLang: Locale;
};

/** `queue`: after the running turn. `steer`: instead of it. The answer comes when the host has the message. */
export const sendFollowUp = (
  client: Pick<WsTransportClient, "request">,
  how: "queue" | "steer",
  projectId: string,
  message: FollowUp,
) => client.request(`harness.turn.${how}`, { ...message, awaitCompletion: false }, { projectId });
