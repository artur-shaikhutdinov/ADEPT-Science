export type InboxItem = {
  id: string;
  kind: "approval" | "review" | "objection" | "plan" | "manuscript" | "scope";
  projectId: string;
  projectRoot: string;
  summary: string;
  summaryKey?: string;
  summaryParams?: Record<string, string | number>;
  priority?: "critical" | "high" | "normal";
  createdAt?: string;
  consequenceKey?: string;
  consequenceParams?: Record<string, string | number>;
  targetTab?: "evidence" | "graph" | "manuscript";
  targetAttemptId?: string;
  targetThreadId?: string;
  targetObjectId?: string;
  sourceEventSeq?: number;
  payload: Record<string, unknown>;
};

/**
 * The inbox of all open projects: the answer of `host.inbox.list`, the payload of a `host.inbox` event, and with a
 * stream ID the answer of `host.inbox.subscribe`. The host raises `revision` when it finds other items than the last
 * time, so of two states the one with the lower revision is older. It starts again with each host.
 */
export type InboxState = { revision: number; items: InboxItem[] };
