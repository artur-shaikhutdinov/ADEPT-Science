export type ProposedPlanStep = {
  id: string;
  description: string;
  targetFiles?: string[];
};

export type PlanApprovalScope = {
  projectId: string;
  threadId?: string;
  sessionId: string;
  taskId: string;
  planId: string;
  revision: number;
  planDigest: string;
  taskPromptDigest: string;
  approvedAt: string;
  approvedBy: string;
};

export type ProposedPlanRevision = {
  revision: number;
  title: string;
  summary: string;
  steps: ProposedPlanStep[];
  planDigest: string;
  createdAt: string;
};

export type ProposedPlan = {
  planId: string;
  projectId?: string;
  threadId?: string;
  sessionId: string;
  turnId: string;
  taskId?: string;
  taskPrompt?: string;
  revision?: number;
  planDigest?: string;
  taskPromptDigest?: string;
  title: string;
  summary: string;
  steps: ProposedPlanStep[];
  revisions?: ProposedPlanRevision[];
  status: "pending" | "approved" | "rejected" | "executing" | "completed" | "aborted";
  createdAt: string;
  decidedAt?: string;
  decidedBy?: string;
  reason?: string;
  approvalScope?: PlanApprovalScope;
  executionPromptDigest?: string;
};
