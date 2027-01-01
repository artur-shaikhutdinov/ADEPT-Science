import { Papers } from "./Papers.tsx";

import { BookOpenText } from "lucide-react";
import { Compact, Context, ContextInspector } from "./ScientificWorkspace.tsx";
import { Catalog, EvidenceData } from "./DataTableViewer/Workbench.tsx";
import React from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Eye,
  FileCode2,
  FileDiff,
  GitBranch,
  MessageSquarePlus,
  Network,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  X,
} from "lucide-react";
import type {
  AdversarialReview,
  ClientOutboxEntry,
  ComparisonReport,
  Decision,
  DecisionStatus,
  GraphSnapshot,
  Receipt,
  ReviewObjection,
  WorkspaceDiffResult,
  WorkspaceFileEntry,
  WorkspaceGitStatus,
} from "../../../../packages/contracts/src/browser.ts";
import type { ProjectSummary, RpcResultOf } from "../../../../packages/contracts/src/index.ts";
import { translate, type Locale } from "../i18n/index.ts";
import type { ComparedEvidence } from "../lib/comparedResults.ts";
import { decisionLine, outboxText, receiptText, retryText } from "../lib/decisionText.ts";
import { deriveGitSurfaceState, parseUnifiedDiff } from "../lib/diffParser.ts";
import { localizeCheckCriterion, localizeCheckName } from "../lib/localizeCheck.ts";
import { requestsOf } from "../lib/dispatcher.ts";
import type { GraphViewportState } from "../lib/scientificSelection.ts";
import {
  deriveScientificStatuses,
  type AttemptSummaryLike,
  type DerivedScientificStatuses,
} from "../lib/scientificStatus.ts";
import type { WsTransportClient } from "../transport/client.ts";
import { ComparisonPanel } from "./ComparisonPanel.tsx";
import { DecisionConfirm, focusDecisionControl } from "./DecisionConfirm.tsx";
import { openDecisions, type HeldDecision } from "../lib/reviewDecision.ts";
import { ProvenanceGraph, type GraphDepth } from "./ProvenanceGraph.tsx";

export type InspectorTab = "evidence" | "manuscript" | "diff" | "graph" | "notebook";

export type ReviewConflictBanner = {
  candidate: string;
  attemptedDecision: DecisionStatus;
  winningReceipt?: Receipt | null;
  message: string;
};

type Props = {
  scienceEpoch: number;
  dataProject: string | null;
  dataClient: WsTransportClient | null;
  importSignal: number;
  locale: Locale;
  width: number;
  isOverlay: boolean;
  isFullscreen?: boolean;
  onCloseOverlay?: () => void;
  tab: InspectorTab;
  onSelectTab: (tab: InspectorTab) => void;
  canNavBack: boolean;
  canNavForward: boolean;
  onNavBack: () => void;
  onNavForward: () => void;
  scrollRef?: React.RefObject<HTMLDivElement | null>;
  onScrollInspector?: (scrollTop: number) => void;
  selectedAttemptId: string | null;
  compareLeftId: string;
  compareRightId: string;
  compareMode: "overlay" | "side-by-side";
  leftEvidence: ComparedEvidence | null;
  rightEvidence: ComparedEvidence | null;
  onChangeCompareLeft: (id: string) => void;
  onChangeCompareRight: (id: string) => void;
  onChangeCompareMode: (mode: "overlay" | "side-by-side") => void;
  graphViewport?: GraphViewportState;
  onGraphViewportChange?: (vp: GraphViewportState) => void;
  graphView?: import("../lib/graphScope.ts").GraphView;
  onGraphView?: (view: import("../lib/graphScope.ts").GraphView) => void;
  graphDepth?: GraphDepth;
  onChangeGraphDepth?: (d: GraphDepth) => void;
  graphFullscreen?: boolean;
  onChangeGraphFullscreen?: (fs: boolean) => void;
  graphFocusedNodeId?: string | null;
  onChangeGraphFocusedNodeId?: (id: string | null) => void;
  onSelectAttemptFromGraph?: (attemptId: string) => void;
  onOpenReviewModal?: (attemptId: string) => void;
  reviewConflict: ReviewConflictBanner | null;
  onDismissConflict: () => void;
  onRefreshState: () => void;
  summary: ProjectSummary | null;
  graph: GraphSnapshot | null;
  /** False while results of the project before are still shown. Nothing acts on them. */
  resultsAreOwn: boolean;
  comparison: ComparisonReport | null;
  evidence: RpcResultOf<"graph.evidence.get"> | null;
  filter: string;
  onChangeFilter: (v: string) => void;
  reasons: Record<string, string>;
  onChangeReason: (attemptId: string, reason: string) => void;
  /** Why a decision is withdrawn (#110). */
  withdrawReasons: Record<string, string>;
  onChangeWithdrawReason: (attemptId: string, reason: string) => void;
  busy: boolean;
  connected: boolean;
  outbox: ClientOutboxEntry[];
  /**
   * FUN-02: called when the user confirms a decision; returns false if it was not taken (nothing is held).
   * `returnFocusTo` is the data-testid of the button that opened the confirm step, for focus after the hold.
   */
  onDecideReview: (candidate: string, decision: Decision, returnFocusTo: string) => boolean;
  /** Called when the user confirms the withdrawal of a decision (#110); returns false if it was not taken. */
  onWithdrawDecision: (candidate: string) => boolean;
  /** FUN-02: the confirmed decision in its 10 s hold (its Undo bar is rendered by App, outside this rail). */
  heldDecision: HeldDecision | null;
  onRetryOutbox: (entry: ClientOutboxEntry) => void;
  onLoadEvidence: (attemptId: string) => void;
  onDecideObjection: (
    reviewId: string,
    objectionId: string,
    status: "addressed" | "waived" | "rejected",
    reason: string,
    resolvedByAttempt?: string,
  ) => void;
  workspaceFiles: WorkspaceFileEntry[];
  selectedFile: { path: string; content: string; digest: string } | null;
  onReadFile: (relPath: string) => void;
  gitStatus: WorkspaceGitStatus | null;
  diffResult: WorkspaceDiffResult | null;
  projectTrusted?: boolean;
  onSetProjectTrust?: (trusted: boolean) => Promise<void> | void;
  onRefreshWorkspace: () => void;
  worktrees?: React.ReactNode;
  onInsertDiffComment: (
    filePath: string,
    lineNum: number,
    lineText: string,
    meta?: { side: string; revision: string },
  ) => void;
};

function localizeReviewStatus(locale: Locale, value?: string | null): string {
  const v = (value ?? "").toLowerCase();
  if (v === "accepted") return translate(locale, "inspector.statusAccepted");
  if (v === "rejected") return translate(locale, "inspector.statusRejected");
  if (v === "pending") return translate(locale, "inspector.statusPending");
  if (v === "complete") return translate(locale, "inspector.statusComplete");
  if (v === "incomplete") return translate(locale, "inspector.statusIncomplete");
  if (v === "failed") return translate(locale, "inspector.statusFailed");
  return value || "";
}

function localizeFreshness(locale: Locale, value?: string | null): string {
  const v = (value ?? "").toLowerCase();
  if (v === "current") return translate(locale, "inspector.freshnessCurrent");
  if (v === "stale") return translate(locale, "inspector.freshnessStale");
  return translate(locale, "inspector.freshnessUnknown");
}

function localizeBlocker(locale: Locale, reason: string): string {
  const r = reason.toLowerCase();
  if (r === "stale") return translate(locale, "inspector.reasonStale");
  if (r === "open_blocking_objections") return translate(locale, "inspector.reasonOpenBlockingObjections");
  if (r === "failed_checks" || r === "checks_failed") return translate(locale, "inspector.reasonFailedChecks");
  if (r === "incomplete_execution") return translate(locale, "inspector.reasonIncompleteExec");
  if (r === "unknown_freshness") return translate(locale, "inspector.reasonUnknownFreshness");
  if (r === "checks_incomplete") return translate(locale, "inspector.reasonChecksIncomplete");
  if (r === "already_decided") return translate(locale, "inspector.reasonAlreadyDecided");
  return reason;
}

function localizeVerdict(locale: Locale, verdict: string): string {
  const v = verdict.toLowerCase();
  if (v === "approve") return translate(locale, "inspector.verdictApprove");
  if (v === "request-changes") return translate(locale, "inspector.verdictRequestChanges");
  if (v === "reject") return translate(locale, "inspector.verdictReject");
  if (v === "inconclusive") return translate(locale, "inspector.verdictInconclusive");
  if (v === "invalid") return translate(locale, "inspector.verdictInvalid");
  return verdict;
}

type ConfirmTarget = { candidate: string; decision: DecisionStatus; place: "card" | "sticky" };

const VERBS = { Accepted: "accept", Rejected: "reject", Withdrawn: "withdraw" } as const;

function triggerTestId(t: ConfirmTarget): string {
  const verb = VERBS[t.decision];
  return t.place === "card" ? `review-${verb}-${t.candidate}` : `selected-${verb}-${t.candidate}`;
}

function StatusBadges4({ locale, st }: { locale: Locale; st: DerivedScientificStatuses }) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(locale, k, v);

  const verText =
    st.verification.status === "passed"
      ? t("inspector.checksRatio", {
          passed: st.verification.passedCount,
          total: st.verification.totalCount,
        })
      : st.verification.status === "failed"
        ? t("inspector.checksFailedNames", { names: st.verification.failedNames.join(", ") })
        : st.verification.status === "incomplete"
          ? t("inspector.incomplete")
          : t("inspector.checksNoData");

  return (
    <div className="status-grid-4" data-testid={`status-grid-${st.attemptId}`}>
      <span
        className={`pill ${st.freshness === "current" ? "ok" : st.freshness === "stale" ? "warn" : ""}`}
        title={t("inspector.dimFreshness")}
      >
        {t("inspector.dimFreshness")}: {localizeFreshness(locale, st.freshness)}
      </span>
      <span
        className={`pill ${
          st.verification.status === "passed" ? "ok" : st.verification.status === "failed" ? "danger" : "warn"
        }`}
        title={t("inspector.dimChecks")}
      >
        {verText}
      </span>
      <span
        className={`pill ${
          st.decision.status === "accepted" ? "ok" : st.decision.status === "rejected" ? "danger" : "accent"
        }`}
        title={t("inspector.dimDecision")}
      >
        {t("inspector.dimDecision")}: {localizeReviewStatus(locale, st.decision.status)}
      </span>
      {st.decision.withdrawn && (
        <span className="pill warn" title={t("inspector.withdrawnHint")} data-testid={`withdrawn-${st.attemptId}`}>
          {t("inspector.statusWithdrawn")}
        </span>
      )}
      <span
        className={`pill ${st.publication.status === "published" ? "ok" : ""}`}
        title={t("inspector.dimPublication")}
      >
        {st.publication.status === "published"
          ? t("inspector.publishedBinding", { bindingId: st.publication.bindingId ?? "" })
          : t("inspector.unbound")}
      </span>
    </div>
  );
}

export function RightInspector(props: Props) {
  const desk = React.useContext(Context);
  const inspectedTab =
    desk?.current && !["notebook", "manuscript"].includes(desk.current.left.kind) ? desk.current : undefined;
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);

  const [sourceExpanded, setSourceExpanded] = React.useState(false);
  const [objReasons, setObjReasons] = React.useState<Record<string, string>>({});
  const [objAttempts, setObjAttempts] = React.useState<Record<string, string>>({});
  const [confirmTrust, setConfirmTrust] = React.useState(false);
  const [trustBusy, setTrustBusy] = React.useState(false);
  React.useEffect(() => {
    setConfirmTrust(false);
  }, [props.dataProject, props.projectTrusted]);
  const handleTrustChange = async (trusted: boolean) => {
    if (!props.onSetProjectTrust || trustBusy) return;
    setTrustBusy(true);
    try {
      await props.onSetProjectTrust(trusted);
      setConfirmTrust(false);
    } finally {
      setTrustBusy(false);
    }
  };
  // FUN-02: the open confirm step (one at a time, for the card or the sticky bar).
  const [confirming, setConfirming] = React.useState<ConfirmTarget | null>(null);
  const summaryProjectId = props.summary?.projectId;
  React.useEffect(() => {
    setConfirming(null);
  }, [summaryProjectId]);

  React.useEffect(() => {
    setSourceExpanded(false);
  }, [props.evidence?.manifest?.attempt?.attemptId]);

  const bindingId = props.summary?.bindingId ?? "oscillator.period";
  const attempts: AttemptSummaryLike[] = props.summary?.attempts ?? [];
  const trimmedFilter = props.filter.trim().toLowerCase();
  const matches = trimmedFilter ? attempts.filter(a => a.id.toLowerCase().includes(trimmedFilter)) : attempts;
  const reviews: AdversarialReview[] = (props.graph?.nodes ?? [])
    .filter(n => n.kind === "review" && n.data)
    .map(n => n.data as unknown as AdversarialReview);
  const objections: ReviewObjection[] = (props.graph?.nodes ?? [])
    .filter(n => n.kind === "objection" && n.data)
    .map(n => n.data as unknown as ReviewObjection);
  const bindingState = (props.graph?.bindings ?? []).find(b => b.bindingId === bindingId);

  const evidenceAttemptId = props.evidence?.manifest?.attempt?.attemptId ?? null;
  const evidenceMatchesFilter =
    Boolean(evidenceAttemptId) && (!trimmedFilter || matches.some(m => m.id === evidenceAttemptId));
  const selectedAttemptSummary = evidenceAttemptId ? (attempts.find(a => a.id === evidenceAttemptId) ?? null) : null;
  const selectedDerived = selectedAttemptSummary
    ? deriveScientificStatuses(selectedAttemptSummary, objections, bindingId)
    : null;

  const canDecide =
    props.connected && !props.busy && props.outbox.length === 0 && !props.heldDecision && props.resultsAreOwn;
  const confirmingAttempt = confirming ? attempts.find(a => a.id === confirming.candidate) : undefined;
  const confirmOpen = Boolean(
    confirming && confirmingAttempt && openDecisions(confirmingAttempt).includes(confirming.decision),
  );
  const isConfirming = (candidate: string, decision: DecisionStatus, place: ConfirmTarget["place"]) =>
    confirmOpen &&
    confirming?.candidate === candidate &&
    confirming.decision === decision &&
    confirming.place === place;
  const openConfirm = (candidate: string, decision: DecisionStatus, place: ConfirmTarget["place"]) =>
    setConfirming(prev =>
      prev && prev.candidate === candidate && prev.decision === decision && prev.place === place
        ? null
        : { candidate, decision, place },
    );
  const renderConfirm = (place: ConfirmTarget["place"], candidate: string) =>
    confirmOpen && props.summary && confirming && confirming.place === place && confirming.candidate === candidate ? (
      <DecisionConfirm
        locale={props.locale}
        summary={props.summary}
        graph={props.graph}
        candidate={candidate}
        decision={confirming.decision}
        reason={(confirming.decision === "Withdrawn" ? props.withdrawReasons : props.reasons)[candidate] ?? ""}
        onChangeReason={value =>
          (confirming.decision === "Withdrawn" ? props.onChangeWithdrawReason : props.onChangeReason)(candidate, value)
        }
        canConfirm={canDecide}
        onConfirm={() => {
          const { decision } = confirming;
          const trigger = triggerTestId(confirming);
          if (decision !== "Withdrawn") {
            if (props.onDecideReview(candidate, decision, trigger)) setConfirming(null);
          } else if (props.onWithdrawDecision(candidate)) {
            setConfirming(null);
            // Its button goes away with the decision, so this is the card.
            focusDecisionControl(null, candidate);
          }
        }}
        onCancel={() => {
          const trigger = triggerTestId(confirming);
          setConfirming(null);
          focusDecisionControl(trigger, candidate);
        }}
      />
    ) : null;

  const gitSurface = React.useMemo(
    () => deriveGitSurfaceState(props.gitStatus, props.diffResult),
    [props.gitStatus, props.diffResult],
  );
  const parsedDiff = React.useMemo(() => parseUnifiedDiff(props.diffResult?.diff ?? ""), [props.diffResult?.diff]);

  return (
    <aside
      className={`pane right-pane ${props.isFullscreen ? "pane-fullscreen-right" : props.isOverlay ? "pane-overlay-right" : ""}`}
      style={props.isOverlay || props.isFullscreen ? undefined : { width: props.width }}
      data-testid="right-inspector"
    >
      <nav className="tabs">
        {(props.isOverlay || props.isFullscreen) && props.onCloseOverlay && (
          <button
            type="button"
            className={props.isFullscreen ? "ghost" : "ghost icon-only"}
            onClick={props.onCloseOverlay}
            aria-label={t("overlay.back")}
            data-testid="overlay-back-btn"
          >
            {props.isFullscreen ? (
              <>
                <ArrowLeft size={13} />
                <span>{t("overlay.back")}</span>
              </>
            ) : (
              <X size={13} />
            )}
          </button>
        )}
        <div className="row-nowrap" style={{ gap: 2, marginRight: 2 }}>
          <button
            type="button"
            className="ghost icon-only"
            disabled={!props.canNavBack}
            onClick={props.onNavBack}
            title={t("inspector.navBack")}
            aria-label={t("inspector.navBack")}
            data-testid="inspector-nav-back"
          >
            <ArrowLeft size={12} />
          </button>
          <button
            type="button"
            className="ghost icon-only"
            disabled={!props.canNavForward}
            onClick={props.onNavForward}
            title={t("inspector.navForward")}
            aria-label={t("inspector.navForward")}
            data-testid="inspector-nav-forward"
          >
            <ArrowRight size={12} />
          </button>
        </div>
        <button
          aria-current={props.tab === "evidence"}
          onClick={() => props.onSelectTab("evidence")}
          title={t("inspector.tabEvidence")}
          data-testid="tab-evidence"
        >
          <Eye size={13} />
          <span className="tab-label">{t("inspector.tabEvidence")}</span>
          <span className="tab-label tab-compact">{t("inspector.tabEvidenceShort")}</span>
        </button>
        <button
          aria-current={props.tab === "manuscript"}
          title={t("paper.tab")}
          data-testid="tab-manuscript"
          onClick={() => props.onSelectTab("manuscript")}
        >
          <BookOpenText size={13} />
          <span className="tab-label">{t("paper.tab")}</span>
        </button>
        <button
          aria-current={props.tab === "diff"}
          onClick={() => {
            props.onSelectTab("diff");
            props.onRefreshWorkspace();
          }}
          title={t("inspector.tabDiff")}
          data-testid="tab-diff"
        >
          <FileDiff size={13} />
          <span className="tab-label">{t("inspector.tabDiff")}</span>
          <span className="tab-label tab-compact">{t("inspector.tabDiffShort")}</span>
        </button>
        <button
          aria-current={props.tab === "graph"}
          onClick={() => props.onSelectTab("graph")}
          title={t("inspector.tabGraph")}
          data-testid="tab-graph"
        >
          <Network size={13} />
          <span className="tab-label">{t("inspector.tabGraph")}</span>
          <span className="tab-label tab-compact">{t("inspector.tabGraphShort")}</span>
        </button>
        <button
          aria-current={props.tab === "notebook"}
          onClick={() => props.onSelectTab("notebook")}
          title={t("inspector.tabNotebook")}
          data-testid="tab-notebook"
        >
          <BookOpen size={13} />
          <span className="tab-label">{t("inspector.tabNotebook")}</span>
          <span className="tab-label tab-compact">{t("inspector.tabNotebookShort")}</span>
        </button>
      </nav>

      <div
        className="pane-scroll"
        ref={props.scrollRef}
        onScroll={e => props.onScrollInspector?.((e.currentTarget as HTMLDivElement).scrollTop)}
      >
        {/* Truly sticky Selected Result action bar: direct child of .pane-scroll so it stays visible during deep comparison scroll */}
        {props.tab === "manuscript" &&
          desk &&
          (desk.pid && desk.client ? (
            <Papers desk={{ ...desk, pid: desk.pid, client: desk.client }} key={desk.pid} />
          ) : (
            <p className="muted">{t("paper.noProject")}</p>
          ))}
        {props.tab === "evidence" &&
          !desk?.current &&
          props.evidence &&
          evidenceMatchesFilter &&
          !(trimmedFilter && matches.length === 0) && (
            <div className="selected-result-sticky" data-testid="selected-result-actions">
              <div className="row-between">
                <strong>
                  {t("inspector.selectedResult")}: {props.evidence.manifest.attempt.attemptId}
                  {selectedAttemptSummary?.primaryValue != null
                    ? ` · ${selectedAttemptSummary.primaryValue.toFixed(6)} ${selectedAttemptSummary.primaryUnit ?? ""}`
                    : ""}
                </strong>
                {props.evidence.lineage && (
                  <span className="pill accent">{t("inspector.lineage", { hops: props.evidence.lineage.hops })}</span>
                )}
              </div>

              {selectedDerived && <StatusBadges4 locale={props.locale} st={selectedDerived} />}

              {selectedDerived && evidenceAttemptId && (
                <>
                  <div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
                    {selectedDerived.decision.open.includes("Accepted") && (
                      <button
                        type="button"
                        className="ok"
                        disabled={!canDecide || !selectedDerived.canAccept}
                        aria-expanded={isConfirming(evidenceAttemptId, "Accepted", "sticky")}
                        onClick={() => openConfirm(evidenceAttemptId, "Accepted", "sticky")}
                        data-testid={`selected-accept-${evidenceAttemptId}`}
                        style={{ fontSize: 11.5, padding: "4px 9px" }}
                      >
                        <span>{t("inspector.acceptResult")}</span>
                      </button>
                    )}
                    {selectedDerived.decision.open.includes("Rejected") && (
                      <button
                        type="button"
                        className="danger"
                        disabled={!canDecide}
                        aria-expanded={isConfirming(evidenceAttemptId, "Rejected", "sticky")}
                        onClick={() => openConfirm(evidenceAttemptId, "Rejected", "sticky")}
                        data-testid={`selected-reject-${evidenceAttemptId}`}
                        style={{ fontSize: 11.5, padding: "4px 9px" }}
                      >
                        <span>{t("inspector.rejectResult")}</span>
                      </button>
                    )}
                    {selectedDerived.decision.open.includes("Withdrawn") && (
                      <button
                        type="button"
                        className="ghost"
                        disabled={!canDecide}
                        aria-expanded={isConfirming(evidenceAttemptId, "Withdrawn", "sticky")}
                        onClick={() => openConfirm(evidenceAttemptId, "Withdrawn", "sticky")}
                        data-testid={`selected-withdraw-${evidenceAttemptId}`}
                        style={{ fontSize: 11.5, padding: "4px 9px" }}
                      >
                        <span>{t("inspector.withdrawDecision")}</span>
                      </button>
                    )}
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => {
                        if (evidenceAttemptId !== props.compareLeftId && evidenceAttemptId !== props.compareRightId) {
                          props.onChangeCompareRight(evidenceAttemptId);
                        }
                        document
                          .querySelector('[data-testid="side-by-side-compare"]')
                          ?.scrollIntoView({ behavior: "smooth", block: "start" });
                      }}
                      data-testid={`selected-compare-${evidenceAttemptId}`}
                      style={{ fontSize: 11.5, padding: "4px 9px" }}
                    >
                      <span>{t("inspector.compareAction")}</span>
                    </button>
                    {props.onOpenReviewModal && (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => props.onOpenReviewModal?.(evidenceAttemptId)}
                        data-testid={`selected-review-${evidenceAttemptId}`}
                        style={{ fontSize: 11.5, padding: "4px 9px" }}
                      >
                        <span>{t("inspector.reviewAction")}</span>
                      </button>
                    )}
                  </div>
                  {renderConfirm("sticky", evidenceAttemptId)}
                  {selectedDerived.decision.open.includes("Accepted") &&
                    selectedDerived.acceptBlockers.filter(b => b !== "already_decided").length > 0 && (
                      <div className="muted" style={{ fontSize: 11 }} data-testid="selected-blocked-reasons">
                        {t("inspector.acceptBlockedBy", {
                          reasons: selectedDerived.acceptBlockers
                            .filter(b => b !== "already_decided")
                            .map(b => localizeBlocker(props.locale, b))
                            .join(", "),
                        })}
                      </div>
                    )}
                </>
              )}
            </div>
          )}

        {props.reviewConflict && (
          <section
            className="banner alert"
            style={{ flexDirection: "column", alignItems: "stretch" }}
            data-testid="review-conflict-banner"
          >
            <div className="row-between">
              <strong className="row">
                <AlertTriangle size={13} />
                <span>{t("inspector.conflictTitle")}</span>
              </strong>
              <button
                type="button"
                className="ghost icon-only"
                aria-label={t("a11y.dismiss")}
                title={t("a11y.dismiss")}
                onClick={props.onDismissConflict}
              >
                <X size={12} />
              </button>
            </div>
            <div style={{ fontSize: 12 }}>
              {props.reviewConflict.attemptedDecision === "Withdrawn"
                ? t("inspector.conflictWithdrawal", { candidate: props.reviewConflict.candidate })
                : t("inspector.conflictBody", {
                    attempted: localizeReviewStatus(props.locale, props.reviewConflict.attemptedDecision),
                    candidate: props.reviewConflict.candidate,
                  })}
            </div>
            {props.reviewConflict.winningReceipt && (
              <div className="mono" style={{ fontSize: 11.5 }}>
                {receiptText(t, props.reviewConflict.winningReceipt, props.locale)}
              </div>
            )}
            <div className="row">
              <button
                type="button"
                onClick={() => {
                  props.onRefreshState();
                  props.onDismissConflict();
                }}
              >
                <RotateCcw size={12} />
                <span>{t("inspector.conflictRefresh")}</span>
              </button>
            </div>
          </section>
        )}

        {props.outbox.length > 0 && (
          <section aria-label="Pending review" className="banner warn" data-testid="outbox-pending">
            <div style={{ display: "flex", flexDirection: "column", gap: 6, width: "100%" }}>
              <strong>{t("inspector.pendingReview")}</strong>
              {props.outbox.map(entry => (
                <div key={entry.requestId} className="row-between">
                  <span>{outboxText(t, entry)}</span>
                  <button
                    disabled={props.busy || !props.connected}
                    onClick={() => props.onRetryOutbox(entry)}
                    data-testid="outbox-retry"
                  >
                    <RotateCcw size={12} />
                    {retryText(t, entry)}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {props.tab === "evidence" && inspectedTab && <ContextInspector key={inspectedTab.key} tab={inspectedTab} />}
        {props.tab === "evidence" && !inspectedTab && (
          <>
            {props.dataClient && props.dataProject && (
              <Catalog
                key={props.dataProject + props.scienceEpoch}
                client={props.dataClient}
                pid={props.dataProject}
                locale={props.locale}
                trigger={props.importSignal}
                onOpen={props.onLoadEvidence}
              />
            )}
            <input
              id="filter"
              type="search"
              value={props.filter}
              placeholder={t("inspector.filterPlaceholder")}
              aria-label={t("inspector.filterPlaceholder")}
              data-testid="attempt-filter-input"
              onChange={e => {
                props.onChangeFilter(e.target.value);
              }}
            />

            {/* Zero-match filter state: NEVER leave an unrelated result figure on screen */}
            {trimmedFilter && matches.length === 0 ? (
              <section className="attempt-card" data-testid="filter-empty-state">
                <div className="muted" style={{ fontSize: 12.5 }}>
                  {t("inspector.filterEmpty", { query: props.filter.trim() })}
                </div>
                <div className="row">
                  <button type="button" onClick={() => props.onChangeFilter("")} data-testid="filter-reset-btn">
                    <span>{t("inspector.resetFilter")}</span>
                  </button>
                </div>
              </section>
            ) : (
              <>
                {/* SELECTED RESULT FIRST: figure, source, checks right below sticky bar */}
                {props.evidence && evidenceMatchesFilter && (
                  <section className="evidence-panel" data-testid="evidence-panel">
                    <Compact
                      key={JSON.stringify([props.dataProject, evidenceAttemptId, props.scienceEpoch])}
                      ev={props.evidence}
                      onOpen={props.onLoadEvidence}
                    />
                    <button
                      className="primary"
                      onClick={() => setSourceExpanded(true)}
                      data-testid="figure-to-source-btn"
                    >
                      <FileCode2 size={13} />
                      {t("inspector.figureToSource")}
                    </button>

                    <div data-testid="evidence-checks">
                      <div className="section-header">{t("inspector.checks")}</div>
                      {(selectedDerived?.verification.checks ?? props.evidence.manifest.checks ?? []).map(c => (
                        <div key={`${c.name}-${c.engine ?? "m"}`} className="row-between" style={{ padding: "3px 0" }}>
                          <span>
                            <strong>{localizeCheckName(t, c.name)}</strong> ·{" "}
                            <span className="muted">{localizeCheckCriterion(t, c.criterion)}</span>
                          </span>
                          <span className={`pill ${c.passed ? "ok" : "danger"}`}>
                            {c.passed ? t("center.passed") : t("center.failed")} ({String(c.observed)})
                          </span>
                        </div>
                      ))}
                    </div>

                    <details open={sourceExpanded} data-testid="evidence-source">
                      <summary>{t("inspector.source")}</summary>
                      <pre>{props.evidence.source}</pre>
                    </details>
                    <details open={sourceExpanded}>
                      <summary>{t("inspector.inputs")}</summary>
                      <pre>{JSON.stringify(props.evidence.input, null, 2)}</pre>
                    </details>
                    <details>
                      <summary>{t("inspector.execution")}</summary>
                      <pre>{JSON.stringify(props.evidence.manifest.attempt, null, 2)}</pre>
                    </details>
                    <details>
                      <summary>{t("inspector.environment")}</summary>
                      <pre>{JSON.stringify(props.evidence.environment, null, 2)}</pre>
                    </details>
                  </section>
                )}

                <div className="section-header">{t("inspector.allAttempts", { count: matches.length })}</div>

                {matches.map(r => {
                  const derived = deriveScientificStatuses(r, objections, bindingId);
                  const isSelected = props.selectedAttemptId === r.id || evidenceAttemptId === r.id;
                  const history = r.decisionHistory ?? (r.receipt ? [r.receipt] : []);
                  const nonDecidedBlockers = derived.acceptBlockers.filter(b => b !== "already_decided");
                  return (
                    <article
                      key={r.id}
                      className={`attempt-card ${isSelected ? "attempt-card-selected" : ""}`}
                      data-testid={`attempt-card-${r.id}`}
                      tabIndex={-1}
                    >
                      <h2>
                        <span className="row">
                          <span>{r.id}</span>
                          {derived.execution !== "complete" && (
                            <span className="pill warn">
                              {t("inspector.dimExecution")}: {localizeReviewStatus(props.locale, derived.execution)}
                            </span>
                          )}
                        </span>
                        <span className="attempt-open">
                          <button
                            data-testid={`open-center-${r.id}`}
                            disabled={!r.artifactDigest || !props.resultsAreOwn}
                            onClick={() => void desk?.openResult(r.id)}
                            style={{ fontSize: 11.5, padding: "3px 8px" }}
                          >
                            ↖ {t("stand.direct")}
                          </button>
                          <button
                            disabled={!r.artifactDigest || !props.resultsAreOwn}
                            onClick={() => props.onLoadEvidence(r.id)}
                            data-testid={`evidence-btn-${r.id}`}
                            style={{ fontSize: 11.5, padding: "3px 8px" }}
                          >
                            <Eye size={12} />
                            {t("inspector.figureEvidence")}
                          </button>
                        </span>
                      </h2>
                      <p className="attempt-period">
                        {r.primaryValue != null ? `${r.primaryValue.toFixed(6)} ${r.primaryUnit ?? ""}` : "—"}
                      </p>
                      <StatusBadges4 locale={props.locale} st={derived} />

                      {derived.decision.open.includes("Accepted") && nonDecidedBlockers.length > 0 && (
                        <div className="muted" style={{ fontSize: 11 }} data-testid={`blocked-reasons-${r.id}`}>
                          {t("inspector.acceptBlockedBy", {
                            reasons: nonDecidedBlockers.map(b => localizeBlocker(props.locale, b)).join(", "),
                          })}
                        </div>
                      )}

                      {history.length > 0 && (
                        <ol
                          className="decision-history muted mono"
                          aria-label={t("inspector.decisionHistory", { candidate: r.id })}
                          data-testid={`decision-history-${r.id}`}
                        >
                          {history.map(entry => (
                            <li
                              key={entry.eventId}
                              data-testid={entry.eventId === r.receipt?.eventId ? `receipt-${r.id}` : undefined}
                            >
                              {decisionLine(t, entry, props.locale)}
                            </li>
                          ))}
                        </ol>
                      )}

                      {derived.decision.open.length > 0 && (
                        <div className="row">
                          {derived.canAccept && (
                            <button
                              className="primary"
                              disabled={!canDecide}
                              aria-expanded={isConfirming(r.id, "Accepted", "card")}
                              onClick={() => openConfirm(r.id, "Accepted", "card")}
                              data-testid={`review-accept-${r.id}`}
                            >
                              <CheckCircle2 size={12} />
                              {t("inspector.acceptResult")}
                            </button>
                          )}
                          {derived.decision.open.includes("Rejected") && (
                            <button
                              className="danger"
                              disabled={!canDecide}
                              aria-expanded={isConfirming(r.id, "Rejected", "card")}
                              onClick={() => openConfirm(r.id, "Rejected", "card")}
                              data-testid={`review-reject-${r.id}`}
                            >
                              {t("inspector.rejectResult")}
                            </button>
                          )}
                          {derived.decision.open.includes("Withdrawn") && (
                            <button
                              disabled={!canDecide}
                              aria-expanded={isConfirming(r.id, "Withdrawn", "card")}
                              onClick={() => openConfirm(r.id, "Withdrawn", "card")}
                              data-testid={`review-withdraw-${r.id}`}
                            >
                              {t("inspector.withdrawDecision")}
                            </button>
                          )}
                        </div>
                      )}
                      {renderConfirm("card", r.id)}
                    </article>
                  );
                })}

                {!trimmedFilter && attempts.length >= 2 && (
                  <ComparisonPanel
                    locale={props.locale}
                    disabled={!props.resultsAreOwn}
                    bindingId={bindingId}
                    attempts={attempts}
                    objections={objections}
                    leftAttemptId={props.compareLeftId}
                    rightAttemptId={props.compareRightId}
                    mode={props.compareMode}
                    comparison={props.comparison}
                    leftEvidence={props.leftEvidence}
                    rightEvidence={props.rightEvidence}
                    onChangeLeft={props.onChangeCompareLeft}
                    onChangeRight={props.onChangeCompareRight}
                    onChangeMode={props.onChangeCompareMode}
                  />
                )}
              </>
            )}
          </>
        )}

        {props.tab === "diff" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }} data-testid="diff-panel">
            {gitSurface.repoState === "git" && props.projectTrusted && props.worktrees}
            <div className="row-between" style={{ flexWrap: "wrap", gap: 6 }}>
              <div className="row" style={{ gap: 5, flexWrap: "wrap" }}>
                {gitSurface.repoState === "git" ? (
                  <>
                    <span className="pill accent" data-testid="git-head-pill">
                      <GitBranch size={12} />
                      {gitSurface.headState === "detached"
                        ? t("inspector.gitDetached")
                        : `${t("inspector.gitBranch")}: ${gitSurface.branchName}`}
                    </span>
                    <span
                      className={`pill ${gitSurface.worktreeState === "dirty" ? "warn" : "ok"}`}
                      data-testid="git-worktree-pill"
                    >
                      {gitSurface.worktreeState === "dirty"
                        ? t("inspector.gitDirty", { count: gitSurface.changedFilesCount || 1 })
                        : t("inspector.gitClean")}
                    </span>
                    {gitSurface.sandboxed && (
                      <span className="pill warn" data-testid="git-sandboxed-pill">
                        <ShieldAlert size={12} />
                        {t("trust.gitSandboxedBadge")}
                      </span>
                    )}
                  </>
                ) : gitSurface.repoState === "unavailable" ? (
                  <span className="pill danger" data-testid="git-unavailable-pill">
                    <ShieldAlert size={12} />
                    {t("trust.gitUnavailableBadge")}
                  </span>
                ) : gitSurface.repoState === "unknown" ? (
                  <span className="pill" data-testid="git-unknown-pill">
                    <GitBranch size={12} />
                    {t("inspector.gitNotReadYet")}
                  </span>
                ) : (
                  <span className="pill warn" data-testid="git-not-repo-pill">
                    <GitBranch size={12} />
                    {t("inspector.noGitRepo")}
                  </span>
                )}
              </div>
              <button onClick={props.onRefreshWorkspace}>{t("rail.probeAll")}</button>
            </div>

            {props.projectTrusted === false && (
              <div
                className="compare-box"
                style={{ display: "flex", flexDirection: "column", gap: 6 }}
                data-testid="project-trust-bar"
              >
                <div className="row-between" style={{ flexWrap: "wrap", gap: 6 }}>
                  <span className="pill warn" data-testid="project-trust-status">
                    <ShieldAlert size={12} />
                    {t("trust.untrustedStatus")}
                  </span>
                  {!confirmTrust && props.onSetProjectTrust && (
                    <button
                      type="button"
                      disabled={trustBusy || !props.connected}
                      onClick={() => setConfirmTrust(true)}
                      data-testid="btn-trust-project"
                    >
                      {t("trust.trustAction")}
                    </button>
                  )}
                </div>
                <div className="muted" style={{ fontSize: 12 }}>
                  {t("trust.untrustedDesc")}
                </div>
                {confirmTrust && (
                  <div
                    className="compare-box"
                    style={{ display: "flex", flexDirection: "column", gap: 6 }}
                    data-testid="trust-confirm-box"
                  >
                    <div style={{ fontSize: 12 }}>{t("trust.confirmWarning")}</div>
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="ghost"
                        disabled={trustBusy}
                        onClick={() => setConfirmTrust(false)}
                      >
                        {t("decision.cancel")}
                      </button>
                      <button
                        type="button"
                        className="primary"
                        disabled={trustBusy || !props.connected}
                        onClick={() => void handleTrustChange(true)}
                        data-testid="btn-trust-confirm"
                      >
                        {t("trust.confirmAction")}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}

            {props.projectTrusted === true && (
              <div className="row-between" style={{ flexWrap: "wrap", gap: 6 }} data-testid="project-trust-bar">
                <span className="pill ok" data-testid="project-trust-status">
                  <ShieldCheck size={12} />
                  {t("trust.trustedStatus")}
                </span>
                {props.onSetProjectTrust && (
                  <button
                    type="button"
                    className="ghost"
                    disabled={trustBusy || !props.connected}
                    onClick={() => void handleTrustChange(false)}
                    data-testid="btn-untrust-project"
                  >
                    {t("trust.untrustAction")}
                  </button>
                )}
              </div>
            )}

            {gitSurface.repoState === "unavailable" ? (
              <div className="compare-box muted" style={{ fontSize: 12 }} data-testid="git-unavailable-hint">
                {t("trust.gitUnavailableHint", { reason: gitSurface.unavailableReason ?? "" })}
              </div>
            ) : gitSurface.repoState === "unknown" ? null : gitSurface.repoState !== "git" ? (
              <div className="compare-box muted" style={{ fontSize: 12 }} data-testid="git-not-repo-hint">
                {t("inspector.gitNotRepoHint")}
              </div>
            ) : (
              <div className="code-view diff-lines" data-testid="git-diff-view">
                {parsedDiff.length > 0
                  ? parsedDiff.map((dl, idx) => {
                      const isAdded = dl.side === "new";
                      const isRemoved = dl.side === "old";
                      const isMeta = dl.side === "meta";
                      const lineNum = isAdded ? (dl.newLine ?? idx + 1) : (dl.oldLine ?? idx + 1);
                      return (
                        <div
                          key={idx}
                          className={`diff-line ${isAdded ? "diff-add" : isRemoved ? "diff-del" : isMeta ? "diff-meta" : ""}`}
                        >
                          <span className="diff-line-text">{dl.text || " "}</span>
                          {(isAdded || isRemoved) && (
                            <button
                              className="ghost diff-comment-btn"
                              type="button"
                              onClick={() =>
                                props.onInsertDiffComment(dl.filePath, lineNum, dl.text, {
                                  side: dl.side,
                                  revision: dl.revision,
                                })
                              }
                              title={t("diff.addComment")}
                            >
                              <MessageSquarePlus size={10} />
                              {t("diff.addComment")}
                            </button>
                          )}
                        </div>
                      );
                    })
                  : t("inspector.noDiff")}
              </div>
            )}

            <div className="section-header">{t("inspector.filesTitle")}</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              {props.workspaceFiles
                .filter(f => f.kind === "file")
                .slice(0, 60)
                .map(f => (
                  <button
                    key={f.path}
                    className={`list-item mono ${props.selectedFile?.path === f.path ? "active" : ""}`}
                    onClick={() => props.onReadFile(f.path)}
                    data-testid={`workspace-file-${f.path}`}
                  >
                    <span>{f.path}</span>
                    <span className="muted">{f.sizeBytes ?? 0} B</span>
                  </button>
                ))}
            </div>
            {props.selectedFile ? (
              <div>
                <div className="section-header mono">{props.selectedFile.path}</div>
                <pre className="code-view" data-testid="workspace-file-content">
                  {props.selectedFile.content}
                </pre>
              </div>
            ) : (
              <p className="muted">{t("inspector.selectFile")}</p>
            )}
          </div>
        )}

        {props.tab === "graph" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }} data-testid="graph-panel">
            <div className="row">
              <span className="pill accent">
                {t("inspector.graphNodes", { count: props.graph?.nodes.length ?? 0 })}
              </span>
              <span className="pill">{t("inspector.graphEdges", { count: props.graph?.edges.length ?? 0 })}</span>
              {bindingState && (
                <span className="pill ok mono">
                  {bindingState.bindingId}: {bindingState.accepted ?? "—"}
                </span>
              )}
            </div>

            <div className="section-header">{t("inspector.reviewsTitle", { count: reviews.length })}</div>
            {reviews.length === 0 ? (
              <p className="muted">{t("inspector.noReviews")}</p>
            ) : (
              reviews.map(rev => {
                const revObjs = objections.filter(o => o.reviewId === rev.reviewId);
                return (
                  <div key={rev.reviewId} className="attempt-card" data-testid={`review-card-${rev.reviewId}`}>
                    <div className="row-between">
                      <strong>
                        {rev.reviewerProfileId} → {rev.attempt}
                      </strong>
                      <span className={`pill ${rev.verdict === "approve" ? "ok" : "warn"}`}>
                        {localizeVerdict(props.locale, rev.verdict)}
                      </span>
                    </div>
                    {(rev.resolvedModel || rev.requestedModel) && (
                      <div className="muted mono" style={{ fontSize: 11 }}>
                        {rev.resolvedModel || rev.requestedModel} · {rev.modelSelectionVerified ? "✓" : "⚠"}
                      </div>
                    )}
                    <div style={{ fontSize: 12 }}>{rev.summary}</div>
                    {revObjs.map(obj => {
                      const reasonVal = (objReasons[obj.objectionId] ?? "").trim();
                      const attemptVal = (objAttempts[obj.objectionId] ?? "").trim();
                      return (
                        <div key={obj.objectionId} className="compare-box" data-testid={`objection-${obj.objectionId}`}>
                          <div className="row-between">
                            <span className={`pill ${obj.severity === "blocking" ? "danger" : "warn"}`}>
                              {obj.severity} · {obj.category}
                            </span>
                            <span className="mono">{obj.status}</span>
                          </div>
                          <p style={{ margin: "4px 0" }}>{obj.summary}</p>
                          {obj.dispositionReason && (
                            <div className="muted" style={{ fontSize: 11 }}>
                              {obj.dispositionReason}
                              {obj.resolvedByAttempt ? ` (${obj.resolvedByAttempt})` : ""}
                            </div>
                          )}
                          {obj.status === "open" && (
                            <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 6 }}>
                              <input
                                value={objReasons[obj.objectionId] ?? ""}
                                onChange={e => setObjReasons(prev => ({ ...prev, [obj.objectionId]: e.target.value }))}
                                placeholder={t("inspector.objectionReasonPlaceholder")}
                                data-testid={`objection-reason-${obj.objectionId}`}
                              />
                              <input
                                value={objAttempts[obj.objectionId] ?? ""}
                                onChange={e => setObjAttempts(prev => ({ ...prev, [obj.objectionId]: e.target.value }))}
                                placeholder={t("inspector.objectionResolvedAttemptPlaceholder")}
                                data-testid={`objection-attempt-${obj.objectionId}`}
                              />
                              <div className="row">
                                <button
                                  className="ok"
                                  disabled={!reasonVal || !props.resultsAreOwn}
                                  onClick={() =>
                                    props.onDecideObjection(
                                      rev.reviewId,
                                      obj.objectionId,
                                      "addressed",
                                      reasonVal,
                                      attemptVal || undefined,
                                    )
                                  }
                                  data-testid={`objection-address-${obj.objectionId}`}
                                >
                                  {t("inspector.objAddressed")}
                                </button>
                                <button
                                  disabled={!reasonVal || !props.resultsAreOwn}
                                  onClick={() =>
                                    props.onDecideObjection(rev.reviewId, obj.objectionId, "waived", reasonVal)
                                  }
                                  data-testid={`objection-waive-${obj.objectionId}`}
                                >
                                  {t("inspector.objWaived")}
                                </button>
                                <button
                                  className="danger"
                                  disabled={!reasonVal || !props.resultsAreOwn}
                                  onClick={() =>
                                    props.onDecideObjection(rev.reviewId, obj.objectionId, "rejected", reasonVal)
                                  }
                                >
                                  {t("inspector.objRejected")}
                                </button>
                              </div>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })
            )}

            <ProvenanceGraph
              onScope={
                desk && props.resultsAreOwn
                  ? params =>
                      requestsOf(desk.client, desk.pid)("graph.scope.update", params, { requestId: params.requestId })
                  : undefined
              }
              onBranch={
                desk && props.resultsAreOwn
                  ? (method, params) => requestsOf(desk.client, desk.pid)(method, params)
                  : undefined
              }
              locale={props.locale}
              graph={props.graph}
              selectedAttemptId={props.selectedAttemptId}
              savedViewport={props.graphViewport}
              onViewportChange={props.onGraphViewportChange}
              view={props.graphView}
              onView={props.onGraphView}
              depth={props.graphDepth}
              onChangeDepth={props.onChangeGraphDepth}
              fullscreen={props.graphFullscreen}
              onChangeFullscreen={props.onChangeGraphFullscreen}
              focusedNodeId={props.graphFocusedNodeId}
              onChangeFocusedNodeId={props.onChangeGraphFocusedNodeId}
              onSelectAttempt={attemptId => {
                if (props.onSelectAttemptFromGraph) {
                  props.onSelectAttemptFromGraph(attemptId);
                } else {
                  props.onLoadEvidence(attemptId);
                }
              }}
            />
          </div>
        )}

        <div hidden={props.tab !== "notebook"}>
          {desk &&
            desk.pid === summaryProjectId &&
            (desk.current?.left.kind === "notebook" ? (
              <>
                <button onClick={() => desk.chat()}>← {t("stand.Backtochat")}</button>
                <div ref={desk.traceSlot} data-testid="notebook-trace-panel" className="notebook-trace-panel" />
              </>
            ) : (
              <>
                <button
                  data-testid="notebook-expand"
                  onClick={() =>
                    desk.pid &&
                    desk.open({
                      projectId: desk.pid,
                      kind: "notebook",
                      digest: "notebook",
                      artifactId: "notebook",
                      label: t("notebook.title"),
                    })
                  }
                >
                  ↖ {t("stand.Openincenter")}
                </button>
                <div ref={desk.notebookSlot} />
              </>
            ))}
        </div>
      </div>
    </aside>
  );
}
