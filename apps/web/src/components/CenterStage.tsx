import React from "react";
import {
  Beaker,
  Bookmark,
  CheckCircle2,
  ClipboardList,
  FastForward,
  FlaskConical,
  ListPlus,
  Loader2,
  Play,
  Quote,
  Scale,
  Search,
  Send,
  ShieldCheck,
  Square,
  X,
  XCircle,
} from "lucide-react";
import type {
  HarnessModelsResult,
  HarnessProfile,
  PermissionMode,
  ThreadMessageItem,
  WorkspaceFileEntry,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { MathBlock } from "./MathBlock.tsx";
import { ModelPicker, type ReasoningEffort, type SpeedMode } from "./ModelPicker.tsx";
import { RichMessageBody } from "./RichMessageBody.tsx";

export type WorkbenchItem = ThreadMessageItem;

type Props = {
  locale: Locale;
  harnesses: HarnessProfile[];
  probeMap: Record<string, { cliStatus: string; authStatus: string }>;
  modelsByProfile: Record<string, HarnessModelsResult>;
  loadingProfileId: string | null;
  selectedHarness: string;
  reviewerHarness: string;
  modelPin: string;
  reasoning: ReasoningEffort;
  speed: SpeedMode;
  mode: "plan" | "research" | "build" | "review";
  permissionMode: PermissionMode;
  prompt: string;
  draftStash: string[];
  promptHistory: string[];
  workspaceFiles: WorkspaceFileEntry[];
  searchOpen: boolean;
  searchQuery: string;
  sendingTurn: boolean;
  busy: boolean;
  connected: boolean;
  items: WorkbenchItem[];
  onLoadModels: (profileId: string, refresh?: boolean) => void;
  onSelectModel: (harnessId: string, modelPin: string) => void;
  onSelectReviewerHarness: (id: string) => void;
  onChangeReasoning: (r: ReasoningEffort) => void;
  onChangeSpeed: (s: SpeedMode) => void;
  onChangeMode: (m: "plan" | "research" | "build" | "review") => void;
  onChangePermissionMode: (p: PermissionMode) => void;
  onChangePrompt: (v: string) => void;
  onStashDraft: () => void;
  onRestoreDraft: (index: number) => void;
  onChangeSearchQuery: (q: string) => void;
  onCloseSearch: () => void;
  onSendTurn: () => void;
  onQueueTurn: () => void;
  onSteerTurn: () => void;
  onCancelTurn: () => void;
  onApprovePlan: (planId: string) => void;
  onRejectPlan: (planId: string) => void;
  onQuickOscillator: () => void;
  onQuickChecks: () => void;
  onQuickCrossReview: () => void;
  onVerifyStore: () => void;
  onOpenEvidence: (attemptId: string) => void;
};

type Suggestion = { label: string; insert: string; kind: "@" | "/" | "$" };

export function CenterStage(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(props.locale, k, v);

  const streamRef = React.useRef<HTMLDivElement>(null);
  const textareaRef = React.useRef<HTMLTextAreaElement>(null);
  const searchInputRef = React.useRef<HTMLInputElement>(null);
  const [now, setNow] = React.useState(() => Date.now());
  const [historyIdx, setHistoryIdx] = React.useState(-1);
  const [selectionPopup, setSelectionPopup] = React.useState<{ text: string; top: number; left: number } | null>(null);
  const stickToBottomRef = React.useRef(true);

  const hasActiveTurn = props.items.some(i => i.status === "thinking" || i.status === "streaming");

  React.useEffect(() => {
    if (!hasActiveTurn) return;
    const id = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(id);
  }, [hasActiveTurn]);

  React.useEffect(() => {
    if (props.searchOpen) {
      setTimeout(() => searchInputRef.current?.focus(), 0);
    }
  }, [props.searchOpen]);

  // Smart scroll-position lock: only auto-scroll if user is already near bottom.
  React.useEffect(() => {
    const el = streamRef.current;
    if (el && stickToBottomRef.current) {
      el.scrollTop = el.scrollHeight;
    }
  }, [props.items]);

  const handleStreamScroll = () => {
    const el = streamRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distFromBottom < 80;
  };

  const handleStreamMouseUp = () => {
    const sel = window.getSelection();
    const text = sel?.toString().trim() ?? "";
    if (!text || text.length < 3 || !streamRef.current) {
      setSelectionPopup(null);
      return;
    }
    const range = sel!.rangeCount > 0 ? sel!.getRangeAt(0) : null;
    if (!range || !streamRef.current.contains(range.commonAncestorContainer)) {
      setSelectionPopup(null);
      return;
    }
    const rect = range.getBoundingClientRect();
    setSelectionPopup({
      text: text.slice(0, 400),
      top: Math.max(54, rect.top - 36),
      left: Math.max(16, Math.min(rect.left, window.innerWidth - 260)),
    });
  };

  // Live @ / $ autocomplete suggestions based on trailing token
  const activeTokenMatch = props.prompt.match(/(?:^|\s)([@/$][^\s]*)$/);
  const suggestions = React.useMemo<Suggestion[]>(() => {
    if (!activeTokenMatch) return [];
    const token = activeTokenMatch[1];
    const prefix = token[0] as "@" | "/" | "$";
    const query = token.slice(1).toLowerCase();
    let pool: Suggestion[] = [];
    if (prefix === "@") {
      pool = [
        { label: "@run:R1", insert: "@run:R1", kind: "@" },
        { label: "@run:R2", insert: "@run:R2", kind: "@" },
        { label: "@binding:oscillator.period", insert: "@binding:oscillator.period", kind: "@" },
        ...props.workspaceFiles
          .filter(f => f.kind === "file")
          .slice(0, 20)
          .map(f => ({ label: `@file:${f.path}`, insert: `<file path="${f.path}"/>`, kind: "@" as const })),
      ];
    } else if (prefix === "/") {
      pool = [
        { label: "/plan", insert: "/plan ", kind: "/" },
        { label: "/review", insert: "/review ", kind: "/" },
        { label: "/oscillator", insert: "/oscillator", kind: "/" },
        { label: "/verify", insert: "/verify", kind: "/" },
      ];
    } else if (prefix === "$") {
      pool = [
        { label: "$sympy-verify", insert: "$sympy-verify ", kind: "$" },
        { label: "$pint-units", insert: "$pint-units ", kind: "$" },
        { label: "$blind-review", insert: "$blind-review ", kind: "$" },
      ];
    }
    return pool.filter(s => s.label.toLowerCase().includes(query)).slice(0, 6);
  }, [activeTokenMatch?.[1], props.workspaceFiles]);

  const applySuggestion = (s: Suggestion) => {
    if (s.insert === "/oscillator") {
      props.onChangePrompt("");
      props.onQuickOscillator();
      return;
    }
    if (s.insert === "/verify") {
      props.onChangePrompt("");
      props.onQuickChecks();
      return;
    }
    if (s.insert === "/plan ") {
      props.onChangeMode("plan");
    } else if (s.insert === "/review ") {
      props.onChangeMode("review");
    }
    const next = props.prompt.replace(/([@/$][^\s]*)$/, s.insert);
    props.onChangePrompt(next);
    textareaRef.current?.focus();
  };

  const searchQ = props.searchQuery.trim().toLowerCase();
  const visibleItems = searchQ
    ? props.items.filter(
        it => it.title.toLowerCase().includes(searchQ) || it.body.toLowerCase().includes(searchQ),
      )
    : props.items;

  return (
    <main className="pane center-pane">
      <div className="quick-bar">
        <button
          disabled={props.busy || !props.connected}
          onClick={props.onQuickOscillator}
          data-testid="btn-run-oscillator"
        >
          <Play size={13} />
          {t("center.quickOscillator")}
        </button>
        <button
          disabled={props.busy || !props.connected}
          onClick={props.onQuickChecks}
          data-testid="btn-run-checks"
        >
          <FlaskConical size={13} />
          {t("center.quickChecks")}
        </button>
        <button
          disabled={props.busy || !props.connected}
          onClick={props.onQuickCrossReview}
          data-testid="btn-cross-review"
        >
          <Scale size={13} />
          {t("center.quickCrossReview")}
        </button>
        <select
          aria-label={t("center.reviewerHarness")}
          value={props.reviewerHarness}
          onChange={e => props.onSelectReviewerHarness(e.target.value)}
          data-testid="reviewer-harness-select"
        >
          {props.harnesses.map(h => (
            <option key={h.id} value={h.id}>
              {t("center.reviewerHarness")}: {h.name}
            </option>
          ))}
        </select>
      </div>

      {props.searchOpen && (
        <div className="thread-search-bar" data-testid="thread-search-bar">
          <Search size={13} className="muted" />
          <input
            ref={searchInputRef}
            value={props.searchQuery}
            onChange={e => props.onChangeSearchQuery(e.target.value)}
            placeholder={t("composer.searchPlaceholder")}
            data-testid="thread-search-input"
            onKeyDown={e => {
              if (e.key === "Escape") props.onCloseSearch();
            }}
          />
          <button className="ghost icon-only" onClick={props.onCloseSearch}>
            <X size={13} />
          </button>
        </div>
      )}

      <div
        className="pane-scroll"
        data-testid="turn-stream"
        ref={streamRef}
        onScroll={handleStreamScroll}
        onMouseUp={handleStreamMouseUp}
      >
        {visibleItems.length === 0 ? (
          <div className="welcome-card" data-testid="welcome-card">
            <div className="row" style={{ marginBottom: 4 }}>
              <Beaker size={16} className="accent-icon" />
              <strong>{t("welcome.title")}</strong>
            </div>
            <p className="muted" style={{ margin: "0 0 10px 0", fontSize: 12 }}>
              {t("welcome.subtitle")}
            </p>
            <MathBlock display tex={String.raw`T = 2\pi\sqrt{\frac{m}{k}}, \quad \omega = \sqrt{\frac{k}{m}}`} />
            <div className="welcome-grid">
              <button
                className="welcome-action"
                disabled={props.busy || !props.connected}
                onClick={props.onQuickOscillator}
              >
                <Play size={14} className="accent-icon" />
                <strong>{t("welcome.oscillatorTitle")}</strong>
                <span className="muted">{t("welcome.oscillatorDesc")}</span>
              </button>
              <button
                className="welcome-action"
                disabled={props.busy || !props.connected}
                onClick={props.onQuickChecks}
              >
                <FlaskConical size={14} className="accent-icon" />
                <strong>{t("welcome.checksTitle")}</strong>
                <span className="muted">{t("welcome.checksDesc")}</span>
              </button>
              <button
                className="welcome-action"
                disabled={props.busy || !props.connected}
                onClick={props.onQuickCrossReview}
              >
                <Scale size={14} className="accent-icon" />
                <strong>{t("welcome.reviewTitle")}</strong>
                <span className="muted">{t("welcome.reviewDesc")}</span>
              </button>
              <button
                className="welcome-action"
                disabled={props.busy || !props.connected}
                onClick={props.onVerifyStore}
              >
                <ShieldCheck size={14} className="accent-icon" />
                <strong>{t("welcome.verifyStoreTitle")}</strong>
                <span className="muted">{t("welcome.verifyStoreDesc")}</span>
              </button>
            </div>
          </div>
        ) : (
          visibleItems.map(item => {
            const isWorking = item.status === "thinking" || item.status === "streaming";
            const elapsedSec =
              isWorking && item.startedAt
                ? Math.max(0.5, (now - item.startedAt) / 1000).toFixed(1)
                : item.elapsedMs !== undefined
                  ? (item.elapsedMs / 1000).toFixed(1)
                  : null;
            return (
              <article
                key={item.id}
                className={`turn-card ${item.kind} ${item.passed === false || item.status === "error" ? "check-fail" : ""} ${isWorking ? "working" : ""}`}
                data-testid={
                  item.kind === "plan"
                    ? "proposed-plan-card"
                    : item.status === "thinking"
                      ? "turn-thinking-card"
                      : `stream-card-${item.kind}`
                }
              >
                <div className="row-between">
                  <strong className="row">
                    {isWorking && <Loader2 size={13} className="spin accent-icon" />}
                    {item.kind === "plan" && <ClipboardList size={13} className="accent-icon" />}
                    <span>{item.title}</span>
                  </strong>
                  <div className="row">
                    {item.kind === "plan" && item.plan && (
                      <span
                        className={`pill ${
                          item.plan.status === "approved"
                            ? "ok"
                            : item.plan.status === "rejected"
                              ? "danger"
                              : "accent"
                        }`}
                      >
                        {item.plan.status === "approved"
                          ? t("plan.approved")
                          : item.plan.status === "rejected"
                            ? t("plan.rejected")
                            : t("plan.badge")}
                      </span>
                    )}
                    {isWorking && (
                      <span className="pill accent mono">
                        {item.status === "thinking" ? t("center.thinking") : t("center.streaming")}
                        {elapsedSec ? ` · ${elapsedSec}s` : ""}
                      </span>
                    )}
                    {!isWorking && item.status === "cancelled" && (
                      <span className="pill warn">{t("center.cancelled")}</span>
                    )}
                    {!isWorking && item.status === "error" && (
                      <span className="pill danger">{t("center.failed")}</span>
                    )}
                    {!isWorking && item.status === "done" && elapsedSec && (
                      <span className="muted mono" style={{ fontSize: 11 }}>
                        {t("center.workedFor", { sec: elapsedSec })}
                      </span>
                    )}
                    {item.passed !== undefined && (
                      <span className={`pill ${item.passed ? "ok" : "danger"}`}>
                        {item.passed ? <CheckCircle2 size={11} /> : <XCircle size={11} />}
                        {item.passed ? t("center.passed") : t("center.failed")}
                      </span>
                    )}
                    {item.meta && <span className="muted mono">{item.meta}</span>}
                  </div>
                </div>
                {item.tex && <MathBlock display tex={item.tex} />}
                {item.kind === "plan" && item.plan ? (
                  <div className="proposed-plan-body">
                    <ol className="proposed-plan-steps">
                      {item.plan.steps.map(st => (
                        <li key={st.id}>{st.description}</li>
                      ))}
                    </ol>
                    {item.plan.status === "pending" && (
                      <div className="row">
                        <button
                          className="ok"
                          onClick={() => props.onApprovePlan(item.plan!.planId)}
                          data-testid={`plan-approve-${item.plan.planId}`}
                        >
                          <CheckCircle2 size={12} />
                          {t("plan.approve")}
                        </button>
                        <button
                          className="danger"
                          onClick={() => props.onRejectPlan(item.plan!.planId)}
                          data-testid={`plan-reject-${item.plan.planId}`}
                        >
                          <XCircle size={12} />
                          {t("plan.reject")}
                        </button>
                      </div>
                    )}
                  </div>
                ) : item.status === "thinking" && !item.body ? (
                  <div className="muted" style={{ fontStyle: "italic" }}>
                    {t("center.waitingForResponse")}
                  </div>
                ) : item.kind === "user" ? (
                  <div style={{ whiteSpace: "pre-wrap" }}>{item.body}</div>
                ) : (
                  <div>
                    <RichMessageBody text={item.body} onOpenEvidence={props.onOpenEvidence} />
                    {item.status === "streaming" && <span className="stream-cursor">▍</span>}
                  </div>
                )}
                {item.attemptRefs && item.attemptRefs.length > 0 && (
                  <div className="row">
                    {item.attemptRefs.map(ref => (
                      <button
                        key={ref}
                        className="pill accent"
                        onClick={() => props.onOpenEvidence(ref)}
                        data-testid={`pill-run-${ref}`}
                      >
                        {`<run:${ref}/>`}
                      </button>
                    ))}
                  </div>
                )}
              </article>
            );
          })
        )}
      </div>

      {selectionPopup && (
        <div
          className="selection-toolbar"
          style={{ top: selectionPopup.top, left: selectionPopup.left }}
          data-testid="selection-mini-toolbar"
        >
          <button
            className="ghost"
            onClick={() => {
              props.onChangePrompt(`${props.prompt ? props.prompt + "\n" : ""}> ${selectionPopup.text}\n`);
              setSelectionPopup(null);
              textareaRef.current?.focus();
            }}
          >
            <Quote size={11} />
            {t("composer.selectionQuote")}
          </button>
          <button
            className="ghost"
            onClick={() => {
              props.onChangePrompt(
                `${props.prompt ? props.prompt + "\n" : ""}${t("composer.selectionAsk")}: "${selectionPopup.text}"`,
              );
              setSelectionPopup(null);
              textareaRef.current?.focus();
            }}
          >
            {t("composer.selectionAsk")}
          </button>
        </div>
      )}

      <div className="composer">
        {props.draftStash.length > 0 && (
          <div className="draft-stash-row" data-testid="draft-stash-bar">
            <span className="muted" style={{ fontSize: 11 }}>
              {t("composer.stashedCount", { count: props.draftStash.length })}
            </span>
            {props.draftStash.map((d, idx) => (
              <button
                key={idx}
                className="pill"
                type="button"
                onClick={() => props.onRestoreDraft(idx)}
                title={d}
              >
                <Bookmark size={10} />
                {d.slice(0, 28)}
                {d.length > 28 ? "…" : ""}
              </button>
            ))}
          </div>
        )}

        {suggestions.length > 0 && (
          <div className="composer-autocomplete" data-testid="composer-autocomplete">
            {suggestions.map(s => (
              <button key={s.label} type="button" className="list-item mono" onClick={() => applySuggestion(s)}>
                <span>{s.label}</span>
              </button>
            ))}
          </div>
        )}

        <textarea
          ref={textareaRef}
          value={props.prompt}
          onChange={e => {
            setHistoryIdx(-1);
            props.onChangePrompt(e.target.value);
          }}
          placeholder={t("center.promptPlaceholder")}
          data-testid="composer-input"
          onKeyDown={e => {
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              if (props.sendingTurn) props.onQueueTurn();
              else props.onSendTurn();
            } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "s") {
              e.preventDefault();
              props.onStashDraft();
            } else if (
              e.key === "ArrowUp" &&
              props.promptHistory.length > 0 &&
              (props.prompt === "" || textareaRef.current?.selectionStart === 0)
            ) {
              const nextIdx = Math.min(historyIdx + 1, props.promptHistory.length - 1);
              setHistoryIdx(nextIdx);
              props.onChangePrompt(props.promptHistory[nextIdx]);
              e.preventDefault();
            }
          }}
        />

        <div className="row-between">
          <div className="row">
            <select
              value={props.mode}
              onChange={e => props.onChangeMode(e.target.value as Props["mode"])}
              data-testid="composer-mode"
            >
              <option value="plan">{t("center.modePlan")}</option>
              <option value="research">{t("center.modeResearch")}</option>
              <option value="build">{t("center.modeBuild")}</option>
              <option value="review">{t("center.modeReview")}</option>
            </select>
            <button
              className="ghost"
              type="button"
              onClick={() => props.onChangePrompt((props.prompt ? props.prompt + " " : "") + "@run:R2")}
            >
              @run:R2
            </button>
            <button
              className="ghost"
              type="button"
              onClick={() =>
                props.onChangePrompt((props.prompt ? props.prompt + " " : "") + "@binding:oscillator.period")
              }
            >
              @binding:oscillator.period
            </button>
            {props.prompt.trim() && (
              <button className="ghost" type="button" onClick={props.onStashDraft} title={t("composer.stashDraft")}>
                <Bookmark size={11} />
                {t("composer.stashDraft")}
              </button>
            )}
          </div>
          <div className="row">
            <ModelPicker
              locale={props.locale}
              harnesses={props.harnesses}
              probeMap={props.probeMap}
              modelsByProfile={props.modelsByProfile}
              loadingProfileId={props.loadingProfileId}
              selectedHarness={props.selectedHarness}
              modelPin={props.modelPin}
              reasoning={props.reasoning}
              speed={props.speed}
              permissionMode={props.permissionMode}
              onLoadModels={props.onLoadModels}
              onSelectModel={props.onSelectModel}
              onChangeReasoning={props.onChangeReasoning}
              onChangeSpeed={props.onChangeSpeed}
              onChangePermissionMode={props.onChangePermissionMode}
            />
            {props.sendingTurn ? (
              <>
                <button
                  className="ghost"
                  disabled={!props.prompt.trim()}
                  onClick={props.onQueueTurn}
                  data-testid="composer-queue"
                >
                  <ListPlus size={12} />
                  {t("composer.queue")}
                </button>
                <button
                  className="primary"
                  disabled={!props.prompt.trim()}
                  onClick={props.onSteerTurn}
                  data-testid="composer-steer"
                >
                  <FastForward size={12} />
                  {t("composer.steer")}
                </button>
                <button className="danger" onClick={props.onCancelTurn} data-testid="composer-cancel">
                  <Square size={12} />
                  {t("center.cancel")}
                </button>
              </>
            ) : (
              <button
                className="primary"
                disabled={!props.connected || !props.prompt.trim()}
                onClick={props.onSendTurn}
                data-testid="composer-send"
              >
                <Send size={13} />
                {t("center.send")}
              </button>
            )}
          </div>
        </div>
      </div>
    </main>
  );
}
