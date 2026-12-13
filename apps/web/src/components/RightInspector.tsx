import React from "react";
import { ArrowLeft, CheckCircle2, FileCode2, FileDiff, GitBranch, MessageSquarePlus, Network, RotateCcw, BookOpen, Eye, X } from "lucide-react";
import type {
  AdversarialReview,
  ClientOutboxEntry,
  ComparisonReport,
  Decision,
  GraphSnapshot,
  Receipt,
  ReviewObjection,
  WorkspaceDiffResult,
  WorkspaceFileEntry,
  WorkspaceGitStatus,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { ProvenanceGraph } from "./ProvenanceGraph.tsx";

export type InspectorTab = "evidence" | "diff" | "graph" | "notebook";

type Props = {
  locale: Locale;
  width: number;
  isOverlay: boolean;
  isFullscreen?: boolean;
  onCloseOverlay?: () => void;
  tab: InspectorTab;
  onSelectTab: (tab: InspectorTab) => void;
  summary: any;
  graph: GraphSnapshot | null;
  comparison: ComparisonReport | null;
  evidence: any;
  filter: string;
  onChangeFilter: (v: string) => void;
  reasons: Record<string, string>;
  onChangeReason: (attemptId: string, reason: string) => void;
  busy: boolean;
  connected: boolean;
  outbox: ClientOutboxEntry[];
  onDecideReview: (candidate: string, decision: Decision) => void;
  onRetryOutbox: (entry: ClientOutboxEntry) => void;
  onLoadEvidence: (attemptId: string) => void;
  onDecideObjection: (reviewId: string, objectionId: string, status: "addressed" | "waived" | "rejected") => void;
  workspaceFiles: WorkspaceFileEntry[];
  selectedFile: { path: string; content: string; digest: string } | null;
  onReadFile: (relPath: string) => void;
  gitStatus: WorkspaceGitStatus | null;
  diffResult: WorkspaceDiffResult | null;
  notebook: any[];
  onRefreshWorkspace: () => void;
  onInsertDiffComment: (filePath: string, lineNum: number, lineText: string) => void;
};

function localizeReviewStatus(locale: Locale, value?: string | null): string {
  const v = (value ?? "").toLowerCase();
  if (v === "accepted") return translate(locale, "inspector.statusAccepted");
  if (v === "rejected") return translate(locale, "inspector.statusRejected");
  if (v === "pending") return translate(locale, "inspector.statusPending");
  if (v === "complete") return translate(locale, "inspector.statusComplete");
  if (v === "incomplete") return translate(locale, "inspector.statusIncomplete");
  return value || "";
}

function localizeFreshness(locale: Locale, value?: string | null): string {
  const v = (value ?? "").toLowerCase();
  if (v === "current") return translate(locale, "inspector.freshnessCurrent");
  if (v === "stale") return translate(locale, "inspector.freshnessStale");
  return value || "";
}

function localizeBlockingReason(locale: Locale, reason: string): string {
  const r = reason.toLowerCase();
  if (r === "stale") return translate(locale, "inspector.reasonStale");
  if (r === "open_blocking_objections") return translate(locale, "inspector.reasonOpenBlockingObjections");
  if (r === "failed_checks" || r === "checks_failed") return translate(locale, "inspector.reasonFailedChecks");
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

function formatReceipt(locale: Locale, r: Receipt): string {
  return translate(locale, "inspector.receiptLine", {
    candidate: r.candidate,
    decision: localizeReviewStatus(locale, r.decision).toLowerCase(),
    actor: r.actor ?? "unknown",
    seq: r.seq,
  });
}

export function RightInspector(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);

  const [sourceExpanded, setSourceExpanded] = React.useState(false);

  React.useEffect(() => {
    setSourceExpanded(false);
  }, [props.evidence?.manifest?.attempt?.attemptId]);

  const attempts: any[] = props.summary?.attempts ?? [];
  const matches = attempts.filter(a => a.id.toLowerCase().includes(props.filter.toLowerCase()));
  const reviews: AdversarialReview[] = (props.graph?.nodes ?? [])
    .filter(n => n.kind === "review" && n.data)
    .map(n => n.data as unknown as AdversarialReview);
  const objections: ReviewObjection[] = (props.graph?.nodes ?? [])
    .filter(n => n.kind === "objection" && n.data)
    .map(n => n.data as unknown as ReviewObjection);
  const bindingState = (props.graph?.bindings ?? []).find(
    b => b.bindingId === (props.summary?.bindingId ?? "oscillator.period"),
  );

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
        <button
          aria-current={props.tab === "evidence"}
          onClick={() => props.onSelectTab("evidence")}
          data-testid="tab-evidence"
        >
          <Eye size={13} />
          {t("inspector.tabEvidence")}
        </button>
        <button
          aria-current={props.tab === "diff"}
          onClick={() => {
            props.onSelectTab("diff");
            props.onRefreshWorkspace();
          }}
          data-testid="tab-diff"
        >
          <FileDiff size={13} />
          {t("inspector.tabDiff")}
        </button>
        <button
          aria-current={props.tab === "graph"}
          onClick={() => props.onSelectTab("graph")}
          data-testid="tab-graph"
        >
          <Network size={13} />
          {t("inspector.tabGraph")}
        </button>
        <button
          aria-current={props.tab === "notebook"}
          onClick={() => props.onSelectTab("notebook")}
          data-testid="tab-notebook"
        >
          <BookOpen size={13} />
          {t("inspector.tabNotebook")}
        </button>
      </nav>

      <div className="pane-scroll">
        {props.outbox.length > 0 && (
          <section aria-label="Pending review" className="banner warn" data-testid="outbox-pending">
            <div style={{ display: "flex", flexDirection: "column", gap: 6, width: "100%" }}>
              <strong>{t("inspector.pendingReview")}</strong>
              {props.outbox.map(entry => (
                <div key={entry.requestId} className="row-between">
                  <span>
                    {t("inspector.noReceipt", {
                      decision: entry.decision.toLowerCase(),
                      candidate: entry.candidate,
                      requestId: entry.requestId,
                    })}
                  </span>
                  <button
                    disabled={props.busy || !props.connected}
                    onClick={() => props.onRetryOutbox(entry)}
                    data-testid="outbox-retry"
                  >
                    <RotateCcw size={12} />
                    {t("inspector.retryOriginal")}
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {props.tab === "evidence" && (
          <>
            <input
              id="filter"
              type="search"
              value={props.filter}
              placeholder={t("inspector.filterPlaceholder")}
              aria-label={t("inspector.filterPlaceholder")}
              onChange={e => {
                props.onChangeFilter(e.target.value);
                requestAnimationFrame(() => {
                  window.frameComplete = true;
                });
              }}
            />

            {props.comparison && (
              <section className="attempt-card" data-testid="side-by-side-compare">
                <div className="row-between">
                  <strong>{t("inspector.compareTitle")}</strong>
                  {props.comparison.periodDelta !== null && (
                    <span className="pill accent mono">
                      {t("inspector.deltaPeriod")}: {props.comparison.periodDelta.toFixed(6)} s
                    </span>
                  )}
                </div>
                <div className="compare-grid">
                  {[props.comparison.left, props.comparison.right].map(side => (
                    <div key={side.attemptId} className="compare-box">
                      <div className="row-between">
                        <strong>{side.attemptId}</strong>
                        <span className={`pill ${side.freshness === "current" ? "ok" : "warn"}`}>
                          {side.published
                            ? t("inspector.published")
                            : side.review
                              ? localizeReviewStatus(props.locale, side.review)
                              : localizeFreshness(props.locale, side.freshness)}
                        </span>
                      </div>
                      <div className="mono" style={{ marginTop: 4 }}>
                        {side.period !== undefined ? `${side.period.toFixed(6)} s` : "—"}
                      </div>
                      {side.blockingReasons.length > 0 && (
                        <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                          {t("inspector.blockedBy", {
                            reasons: side.blockingReasons
                              .map(rs => localizeBlockingReason(props.locale, rs))
                              .join(", "),
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </section>
            )}

            {matches.map(r => {
              const allPassed = Boolean(r.checks?.length) && r.checks.every((c: any) => c.passed);
              const openBlockingObj = objections.some(
                o => o.targetAttempt === r.id && o.severity === "blocking" && o.status === "open",
              );
              const canAccept = r.review === "pending" && r.freshness === "current" && allPassed && !openBlockingObj;
              return (
                <article key={r.id} className="attempt-card" data-testid={`attempt-card-${r.id}`}>
                  <h2>
                    <span>{r.id}</span>
                    <span
                      className={`pill ${
                        r.published ? "ok" : r.freshness === "stale" ? "warn" : allPassed ? "accent" : "danger"
                      }`}
                    >
                      {r.published
                        ? t("inspector.published")
                        : localizeReviewStatus(props.locale, r.review || r.execution)}{" "}
                      · {localizeFreshness(props.locale, r.freshness)}
                    </span>
                  </h2>
                  <p className="attempt-period">{r.period !== undefined ? `${r.period.toFixed(6)} s` : "—"}</p>
                  <div className="row-between">
                    <span className={`pill ${allPassed ? "ok" : "danger"}`}>
                      {allPassed
                        ? t("inspector.checksPassed")
                        : r.checks
                          ? t("inspector.checksFailed")
                          : t("inspector.incomplete")}
                    </span>
                    <button
                      disabled={!r.artifact}
                      onClick={() => props.onLoadEvidence(r.id)}
                      data-testid={`evidence-btn-${r.id}`}
                    >
                      <Eye size={12} />
                      {t("inspector.figureEvidence")}
                    </button>
                  </div>
                  {openBlockingObj && (
                    <div className="pill danger" data-testid={`blocked-objection-${r.id}`}>
                      {t("inspector.blockedBy", {
                        reasons: localizeBlockingReason(props.locale, "open_blocking_objections"),
                      })}
                    </div>
                  )}
                  {r.receipt && (
                    <div className="muted mono" style={{ fontSize: 11 }}>
                      {formatReceipt(props.locale, r.receipt)}
                      {r.receipt.reason ? ` · ${r.receipt.reason}` : ""}
                    </div>
                  )}
                  {r.review === "pending" && (
                    <div className="row">
                      {canAccept && (
                        <button
                          className="primary"
                          disabled={props.busy || !props.connected || props.outbox.length > 0}
                          onClick={() => props.onDecideReview(r.id, "Accepted")}
                          data-testid={`review-accept-${r.id}`}
                        >
                          <CheckCircle2 size={12} />
                          {t("inspector.acceptResult")}
                        </button>
                      )}
                      <input
                        aria-label={`Reason for rejecting ${r.id}`}
                        placeholder={t("inspector.reasonPlaceholder")}
                        maxLength={2048}
                        value={props.reasons[r.id] ?? ""}
                        onChange={e => props.onChangeReason(r.id, e.target.value)}
                        style={{ flex: 1, minWidth: 110 }}
                      />
                      <button
                        className="danger"
                        disabled={props.busy || !props.connected || props.outbox.length > 0}
                        onClick={() => props.onDecideReview(r.id, "Rejected")}
                        data-testid={`review-reject-${r.id}`}
                      >
                        {t("inspector.rejectResult")}
                      </button>
                    </div>
                  )}
                </article>
              );
            })}

            {props.evidence && (
              <section className="evidence-panel" data-testid="evidence-panel">
                <div className="row-between">
                  <strong>{props.evidence.manifest.attempt.attemptId} · {t("inspector.figureEvidence")}</strong>
                  {props.evidence.lineage && (
                    <span className="pill accent">
                      {t("inspector.lineage", { hops: props.evidence.lineage.hops })}
                    </span>
                  )}
                </div>

                {props.evidence.svg && (
                  <img
                    alt="Oscillator displacement over two periods"
                    data-testid="evidence-figure"
                    src={"data:image/svg+xml;charset=utf-8," + encodeURIComponent(props.evidence.svg)}
                  />
                )}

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
                  {props.evidence.manifest.checks.map((c: any) => (
                    <div key={c.name} className="row-between" style={{ padding: "3px 0" }}>
                      <span>
                        <strong>{c.name}</strong> · <span className="muted">{c.criterion}</span>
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
          </>
        )}

        {props.tab === "diff" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }} data-testid="diff-panel">
            <div className="row-between">
              <span className="pill accent">
                <GitBranch size={12} />
                {props.gitStatus?.isGitRepo
                  ? `${t("inspector.gitBranch")}: ${props.gitStatus.branch ?? "HEAD"}`
                  : t("inspector.noGitRepo")}
              </span>
              <button onClick={props.onRefreshWorkspace}>{t("rail.probeAll")}</button>
            </div>
            <div className="code-view diff-lines" data-testid="git-diff-view">
              {props.diffResult?.diff?.trim() ? (
                props.diffResult.diff.split("\n").map((line, idx) => {
                  const isAdded = line.startsWith("+") && !line.startsWith("+++");
                  const isRemoved = line.startsWith("-") && !line.startsWith("---");
                  const isMeta = line.startsWith("@@") || line.startsWith("diff ") || line.startsWith("+++") || line.startsWith("---");
                  return (
                    <div
                      key={idx}
                      className={`diff-line ${isAdded ? "diff-add" : isRemoved ? "diff-del" : isMeta ? "diff-meta" : ""}`}
                    >
                      <span className="diff-line-text">{line || " "}</span>
                      {(isAdded || isRemoved) && (
                        <button
                          className="ghost diff-comment-btn"
                          type="button"
                          onClick={() => props.onInsertDiffComment(props.selectedFile?.path || "diff", idx + 1, line)}
                          title={t("diff.addComment")}
                        >
                          <MessageSquarePlus size={10} />
                          {t("diff.addComment")}
                        </button>
                      )}
                    </div>
                  );
                })
              ) : (
                t("inspector.noDiff")
              )}
            </div>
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
              <span className="pill">
                {t("inspector.graphEdges", { count: props.graph?.edges.length ?? 0 })}
              </span>
              {bindingState && (
                <span className="pill ok mono">
                  {bindingState.bindingId}: {bindingState.accepted ?? "—"}
                </span>
              )}
            </div>

            <div className="section-header">
              {t("inspector.reviewsTitle", { count: reviews.length })}
            </div>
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
                    <div style={{ fontSize: 12 }}>{rev.summary}</div>
                    {revObjs.map(obj => (
                      <div key={obj.objectionId} className="compare-box" data-testid={`objection-${obj.objectionId}`}>
                        <div className="row-between">
                          <span className={`pill ${obj.severity === "blocking" ? "danger" : "warn"}`}>
                            {obj.severity} · {obj.category}
                          </span>
                          <span className="mono">{obj.status}</span>
                        </div>
                        <p style={{ margin: "4px 0" }}>{obj.summary}</p>
                        {obj.status === "open" && (
                          <div className="row">
                            <button
                              className="ok"
                              onClick={() => props.onDecideObjection(rev.reviewId, obj.objectionId, "addressed")}
                              data-testid={`objection-address-${obj.objectionId}`}
                            >
                              {t("inspector.objAddressed")}
                            </button>
                            <button
                              onClick={() => props.onDecideObjection(rev.reviewId, obj.objectionId, "waived")}
                              data-testid={`objection-waive-${obj.objectionId}`}
                            >
                              {t("inspector.objWaived")}
                            </button>
                            <button
                              className="danger"
                              onClick={() => props.onDecideObjection(rev.reviewId, obj.objectionId, "rejected")}
                            >
                              {t("inspector.objRejected")}
                            </button>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                );
              })
            )}

            <ProvenanceGraph
              locale={props.locale}
              graph={props.graph}
              onSelectAttempt={attemptId => {
                props.onSelectTab("evidence");
                props.onLoadEvidence(attemptId);
              }}
            />

            <div className="section-header">{t("inspector.graphNodes", { count: props.graph?.nodes.length ?? 0 })}</div>
            <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
              {(props.graph?.nodes ?? []).slice(0, 40).map(n => (
                <div key={n.id} className="row-between mono" style={{ fontSize: 11, padding: "2px 4px" }}>
                  <span>{n.label}</span>
                  <span className="pill">{n.kind}</span>
                </div>
              ))}
            </div>
          </div>
        )}

        {props.tab === "notebook" && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }} data-testid="notebook-panel">
            <strong>{t("inspector.notebookTitle")}</strong>
            <p className="muted" style={{ margin: 0 }}>
              {t("inspector.notebookDesc")}
            </p>
            {props.notebook.map((n: any) => (
              <div key={n.id} className="compare-box">
                <strong className="mono">{n.id}</strong>
                <div className="muted" style={{ fontSize: 12 }}>
                  {n.status === "unknown"
                    ? t("inspector.unknownProvenance")
                    : `${n.execution.revision} · predecessors: ${
                        n.predecessors.map((p: any) => `${p.executionId} (${p.revision})`).join(", ") || "none"
                      }`}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
