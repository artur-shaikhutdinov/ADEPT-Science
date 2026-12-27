import type { RequestedPermission, ToolKind } from "../../contracts/src/browser.ts";
import type {
  AdversarialReview,
  ApprovalDecision,
  ApprovalNarrowing,
  AutomaticApproval,
  AttemptTerminalRecord,
  BindingState,
  DecisionStatus,
  EventRecord,
  FrozenSnapshot,
  GraphEdge,
  GraphNode,
  LogChunkRef,
  PermissionMode,
  ProposedPlan,
  Receipt,
  ReproducibilityVerification,
  ResultManifest,
  ReviewObjection,
  SandboxGrant,
  SandboxReport,
  SessionRecord,
  StaleExplanation,
  TokenUsage,
  TurnOutcome,
  VerificationCheck,
} from "../../contracts/src/index.ts";

export type { SessionRecord };

export type TurnRecord = {
  turnId: string;
  sessionId: string;
  promptDigest: string;
  pinnedModel: string | null;
  outcome?: TurnOutcome;
  responseDigest?: string;
  wireStreamId?: string;
  usage?: TokenUsage;
  error?: string;
};

export type ApprovalRecord = {
  approvalId: string;
  sessionId: string;
  turnId: string;
  toolName: string;
  /** As the agent gives it; absent in older journals and if the agent gives none. */
  toolKind?: ToolKind;
  summary: string;
  /** Only of a request for permissions. */
  permissions?: RequestedPermission[];
  /** As `requestedEnvironmentOf` reads it. */
  environment?: string | null;
  permissionMode: PermissionMode;
  /** Research thread of the turn that asked, when the client sent one (UX-02). */
  threadId?: string;
  requestedAt?: string;
  decision?: ApprovalDecision;
  /** Only if the host answered by itself. */
  automatic?: AutomaticApproval;
  /** Only of "allow-session". */
  narrowedBy?: ApprovalNarrowing;
  reason?: string;
  /** Journal actor and time of the ApprovalResolved event. */
  decidedBy?: string;
  decidedAt?: string;
};

export type JobRecord = {
  bindingId: string;
  target: string;
  source: string;
  environment: string;
  snapshot?: FrozenSnapshot;
  grant?: SandboxGrant;
  sandbox?: SandboxReport;
  runtime?: string;
};

export type ProjectState = {
  projectId: string;
  events: EventRecord[];
  target: string;
  accepted: string | null;
  jobs: Map<string, JobRecord>;
  results: Map<string, ResultManifest>;
  terminals: Map<string, AttemptTerminalRecord>;
  chunks: Map<string, LogChunkRef[]>;
  /** Of the default binding, like `target` and `accepted`. */
  decisions: Map<string, DecisionStatus>;
  reviews: Map<string, Receipt>;
  requests: Map<string, EventRecord>;
  sessions: Map<string, SessionRecord>;
  turns: Map<string, TurnRecord>;
  approvals: Map<string, ApprovalRecord>;
  // V-04 canonical research graph & multi-binding state
  bindings: Map<string, BindingState>;
  verifications: Map<string, VerificationCheck[]>;
  adversarialReviews: Map<string, AdversarialReview>;
  objections: Map<string, ReviewObjection>;
  nodes: Map<string, GraphNode>;
  edges: Map<string, GraphEdge>;
  resultMeta: Map<string, { ts?: string; seq: number }>;
  // V-06.1 epistemic stale explanations & reproducibility verifications
  staleReasons: Map<string, StaleExplanation>;
  reproducibilityVerifications: Map<string, ReproducibilityVerification[]>;
  // V-06.3 task-scoped Plan Gate state
  plans: Map<string, ProposedPlan>;
};
