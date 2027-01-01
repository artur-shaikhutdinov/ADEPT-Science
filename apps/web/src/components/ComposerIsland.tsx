import React from "react";
import {
  Bookmark,
  FastForward,
  FlaskConical,
  ListPlus,
  Play,
  Scale,
  Send,
  ShieldCheck,
  Square,
  Zap,
} from "lucide-react";
import type {
  HarnessModelsResult,
  HarnessProfile,
  PermissionMode,
  WorkspaceFileEntry,
} from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { HarnessProbeSummary } from "./SettingsView.tsx";
import { ModelPicker, type ReasoningEffort, type SpeedMode } from "./ModelPicker.tsx";

export type ComposerMode = "plan" | "research" | "review";

type Suggestion = { label: string; insert: string; meta?: string; kind: "@" | "/" | "$" };

type Props = {
  locale: Locale;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  harnesses: HarnessProfile[];
  probeMap: Record<string, HarnessProbeSummary>;
  modelsByProfile: Record<string, HarnessModelsResult>;
  loadingProfileId: string | null;
  selectedHarness: string;
  reviewerHarness: string;
  modelPin: string;
  reasoning: ReasoningEffort;
  speed: SpeedMode;
  mode: ComposerMode;
  permissionMode: PermissionMode;
  maxPermissionCeiling?: PermissionMode;
  planGatePolicyEnabled?: boolean;
  agreePlanFirst?: boolean;
  onToggleAgreePlanFirst?: (v: boolean) => void;
  prompt: string;
  draftStash: string[];
  promptHistory: string[];
  attempts: Array<{ id: string; status?: string }>;
  bindingId: string;
  workspaceFiles: WorkspaceFileEntry[];
  sendingTurn: boolean;
  followUp?: "starting" | "sending";
  busy: boolean;
  /** UX-01 (#80): a tutorial sample is opening, so the isolated oscillator run waits for it. */
  sampleOpening?: boolean;
  connected: boolean;
  openModelPickerSeq?: number;
  onSwitchModel: () => void;
  onLoadModels: (profileId: string, refresh?: boolean) => void;
  onSelectModel: (harnessId: string, modelPin: string) => void;
  onSelectReviewerHarness: (id: string) => void;
  onChangeReasoning: (r: ReasoningEffort) => void;
  onChangeSpeed: (s: SpeedMode) => void;
  onChangeMode: (m: ComposerMode) => void;
  onChangePermissionMode: (p: PermissionMode) => void;
  onChangePrompt: (v: string) => void;
  onStashDraft: () => void;
  onRestoreDraft: (index: number) => void;
  onSendTurn: () => void;
  onQueueTurn: () => void;
  onSteerTurn: () => void;
  onCancelTurn: () => void;
  openImport: () => void;
  openSkills?: () => void;
  onQuickOscillator: () => void;
  onQuickChecks: () => void;
  onQuickCrossReview: () => void;
  onVerifyStore: () => void;
};

export function ComposerIsland(props: Props) {
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(props.locale, k, v);

  const draftsSaved = useAppStore(s => s.draftsSaved);
  const [historyIdx, setHistoryIdx] = React.useState(-1);
  const [activeSuggestionIdx, setActiveSuggestionIdx] = React.useState(0);
  const [autocompleteDismissed, setAutocompleteDismissed] = React.useState(false);
  const [actionsOpen, setActionsOpen] = React.useState(false);
  const actionsAnchorRef = React.useRef<HTMLDivElement>(null);

  const activeTokenMatch = props.prompt.match(/(?:^|\s)([@/$][^\s]*)$/);
  const activeToken = activeTokenMatch?.[1] ?? "";

  React.useEffect(() => {
    setAutocompleteDismissed(false);
    setActiveSuggestionIdx(0);
  }, [activeToken]);

  const suggestions = React.useMemo<Suggestion[]>(() => {
    if (!activeToken || autocompleteDismissed) return [];
    const prefix = activeToken[0] as "@" | "/" | "$";
    const query = activeToken.slice(1).toLowerCase();
    let pool: Suggestion[] = [];
    if (prefix === "@") {
      const attemptItems: Suggestion[] = props.attempts.map(a => ({
        label: `@run:${a.id}`,
        insert: `@run:${a.id} `,
        meta: a.status || "",
        kind: "@",
      }));
      pool = [
        ...attemptItems,
        { label: `@binding:${props.bindingId}`, insert: `@binding:${props.bindingId} `, kind: "@" },
        ...props.workspaceFiles
          .filter(f => f.kind === "file")
          .slice(0, 20)
          .map(f => ({ label: `@file:${f.path}`, insert: `<file path="${f.path}"/> `, kind: "@" as const })),
      ];
    } else if (prefix === "/") {
      pool = [
        { label: "/plan", insert: "/plan ", kind: "/" },
        { label: "/review", insert: "/review ", kind: "/" },
        { label: "/oscillator", insert: "/oscillator ", kind: "/" },
        { label: "/verify", insert: "/verify ", kind: "/" },
      ];
    } else if (prefix === "$") {
      pool = [
        { label: "$sympy-verify", insert: "$sympy-verify ", kind: "$" },
        { label: "$pint-units", insert: "$pint-units ", kind: "$" },
        { label: "$blind-review", insert: "$blind-review ", kind: "$" },
      ];
    }
    return pool.filter(s => s.label.toLowerCase().includes(query)).slice(0, 7);
  }, [activeToken, autocompleteDismissed, props.attempts, props.bindingId, props.workspaceFiles]);

  // Never auto-execute computations on autocomplete selection — only prepare text in composer!
  const applySuggestion = (s: Suggestion) => {
    if (s.label === "/plan") props.onChangeMode("plan");
    else if (s.label === "/review") props.onChangeMode("review");
    const next = props.prompt.replace(/([@/$][^\s]*)$/, s.insert);
    props.onChangePrompt(next);
    setAutocompleteDismissed(true);
    props.textareaRef.current?.focus();
  };

  useLayer({
    id: "composer-autocomplete",
    active: suggestions.length > 0,
    priority: LAYER_PRIORITY.POPOVER,
    onEscape: () => setAutocompleteDismissed(true),
    restoreFocus: false,
  });

  useLayer({
    id: "composer-actions-popover",
    active: actionsOpen,
    priority: LAYER_PRIORITY.POPOVER,
    onEscape: () => setActionsOpen(false),
  });

  React.useEffect(() => {
    if (!actionsOpen) return;
    const onDocDown = (e: MouseEvent) => {
      if (actionsAnchorRef.current && !actionsAnchorRef.current.contains(e.target as Node)) {
        setActionsOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocDown);
    return () => document.removeEventListener("mousedown", onDocDown);
  }, [actionsOpen]);

  const activeHarnessName = props.harnesses.find(h => h.id === props.selectedHarness)?.name ?? props.selectedHarness;

  const probe = props.probeMap[props.selectedHarness];
  // An agent that was not checked yet gets no warning: the host says why, if it cannot start it.
  const cannotStart = probe?.canStart === false ? probe.cliStatus : null;

  const activeOptionId =
    suggestions.length > 0 ? `composer-opt-${Math.min(activeSuggestionIdx, suggestions.length - 1)}` : undefined;

  return (
    <div className="composer-wrap">
      <div className="composer-island" data-testid="composer-island" aria-busy={props.busy}>
        {props.draftStash.length > 0 && (
          <div className="draft-stash-row" data-testid="draft-stash-bar">
            <span className="muted" style={{ fontSize: 11 }}>
              {t("composer.stashedCount", { count: props.draftStash.length })}
            </span>
            {props.draftStash.map((d, idx) => (
              <button key={idx} className="pill" type="button" onClick={() => props.onRestoreDraft(idx)} title={d}>
                <Bookmark size={10} />
                <span>
                  {d.slice(0, 28)}
                  {d.length > 28 ? "…" : ""}
                </span>
              </button>
            ))}
          </div>
        )}

        {suggestions.length > 0 && (
          <div className="composer-autocomplete" role="listbox" data-testid="composer-autocomplete">
            {suggestions.map((s, idx) => (
              <button
                key={s.label}
                id={`composer-opt-${idx}`}
                type="button"
                role="option"
                aria-selected={idx === activeSuggestionIdx}
                className={`list-item mono ${idx === activeSuggestionIdx ? "active" : ""}`}
                onMouseEnter={() => setActiveSuggestionIdx(idx)}
                onClick={() => applySuggestion(s)}
              >
                <span>{s.label}</span>
                {s.meta && <span className="muted">{s.meta}</span>}
              </button>
            ))}
          </div>
        )}

        <textarea
          ref={props.textareaRef}
          value={props.prompt}
          onChange={e => {
            setHistoryIdx(-1);
            props.onChangePrompt(e.target.value);
          }}
          placeholder={t("center.promptPlaceholder")}
          aria-activedescendant={activeOptionId}
          data-testid="composer-input"
          onKeyDown={e => {
            if (suggestions.length > 0) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveSuggestionIdx(i => (i + 1) % suggestions.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveSuggestionIdx(i => (i - 1 + suggestions.length) % suggestions.length);
                return;
              }
              if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.metaKey)) {
                e.preventDefault();
                const chosen = suggestions[Math.min(activeSuggestionIdx, suggestions.length - 1)];
                if (chosen) applySuggestion(chosen);
                return;
              }
            }
            if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
              e.preventDefault();
              if (props.sendingTurn) props.onQueueTurn();
              else props.onSendTurn();
            } else if ((e.ctrlKey || e.metaKey) && e.code === "KeyS") {
              e.preventDefault();
              props.onStashDraft();
            } else if (
              e.key === "ArrowUp" &&
              props.promptHistory.length > 0 &&
              (props.prompt === "" || props.textareaRef.current?.selectionStart === 0)
            ) {
              const nextIdx = Math.min(historyIdx + 1, props.promptHistory.length - 1);
              setHistoryIdx(nextIdx);
              props.onChangePrompt(props.promptHistory[nextIdx]);
              e.preventDefault();
            }
          }}
        />

        {props.followUp === "starting" && (
          <div className="muted" role="status" style={{ fontSize: 11 }} data-testid="follow-up-waits">
            {t("composer.followUpWaits")}
          </div>
        )}

        {!draftsSaved && props.prompt && (
          <div className="muted" role="status" style={{ fontSize: 11 }} data-testid="draft-not-saved">
            {t("composer.draftNotSaved")}
          </div>
        )}

        {cannotStart && (
          <div className="banner warn" role="status" data-testid="agent-not-installed">
            <span>
              {t(cannotStart === "missing" ? "composer.agentNotInstalled" : "composer.agentNoBridge", {
                agent: activeHarnessName,
              })}
            </span>
            <button type="button" onClick={props.onSwitchModel} data-testid="agent-not-installed-switch">
              {t("composer.chooseAgent")}
            </button>
          </div>
        )}

        <div className="composer-toolbar">
          <div className="row">
            <select
              className="composer-mode-select"
              aria-label={t("composer.modeLabel")}
              value={props.mode}
              onChange={e => props.onChangeMode(e.target.value as ComposerMode)}
              data-testid="composer-mode"
            >
              <option value="research">{t("center.modeResearch")}</option>
              <option value="plan">{t("center.modePlan")}</option>
              <option value="review">{t("center.modeReview")}</option>
            </select>

            {props.mode === "research" && props.planGatePolicyEnabled !== false && props.onToggleAgreePlanFirst && (
              <button
                type="button"
                className={`ghost ${props.agreePlanFirst ? "active-toggle" : ""}`}
                aria-pressed={Boolean(props.agreePlanFirst)}
                title={t("composer.agreePlanFirstTitle")}
                onClick={() => props.onToggleAgreePlanFirst?.(!props.agreePlanFirst)}
                data-testid="composer-plan-gate-toggle"
                style={{ fontSize: 11.5, padding: "2px 7px" }}
              >
                <ShieldCheck size={12} className={props.agreePlanFirst ? "accent-icon" : ""} />
                <span>{t("composer.agreePlanFirst")}</span>
              </button>
            )}

            <div className="actions-popover-anchor" ref={actionsAnchorRef}>
              <button
                type="button"
                className={`ghost ${actionsOpen ? "active-toggle" : ""}`}
                onClick={() => setActionsOpen(v => !v)}
                data-testid="btn-scientific-actions"
              >
                <Zap size={13} className="accent-icon" />
                <span>{t("composer.actions")}</span>
              </button>

              {actionsOpen && (
                <div className="actions-popover" data-testid="scientific-actions-popover">
                  <div className="actions-popover-title">{t("composer.actionsTitle")}</div>
                  <button
                    type="button"
                    className="list-item"
                    disabled={props.busy || !props.connected || Boolean(props.sampleOpening)}
                    title={props.sampleOpening ? t("welcome.sampleBlocked") : undefined}
                    onClick={() => {
                      setActionsOpen(false);
                      props.onQuickOscillator();
                    }}
                    data-testid="btn-run-oscillator"
                  >
                    <Play size={13} className="accent-icon" />
                    <span>{t("composer.sampleOscillatorIsolated")}</span>
                  </button>
                  <button
                    className="list-item"
                    onClick={() => {
                      setActionsOpen(false);
                      props.openImport();
                    }}
                  >
                    ＋ {t("common.importData")}
                  </button>
                  <button
                    type="button"
                    className="list-item"
                    data-testid="open-skills"
                    disabled={!props.openSkills || !props.connected}
                    onClick={() => {
                      setActionsOpen(false);
                      props.openSkills?.();
                    }}
                  >
                    {t("skills.title")}
                  </button>
                  <button
                    type="button"
                    className="list-item"
                    disabled={props.busy || !props.connected}
                    onClick={() => {
                      setActionsOpen(false);
                      props.onQuickChecks();
                    }}
                    data-testid="btn-run-checks"
                  >
                    <FlaskConical size={13} className="accent-icon" />
                    <span>{t("center.quickChecks")}</span>
                  </button>
                  <button
                    type="button"
                    className="list-item"
                    disabled={props.busy || !props.connected}
                    onClick={() => {
                      setActionsOpen(false);
                      props.onVerifyStore();
                    }}
                    data-testid="btn-verify-store"
                  >
                    <ShieldCheck size={13} className="accent-icon" />
                    <span>{t("topbar.verify")}</span>
                  </button>
                  <div className="actions-popover-divider" />
                  <label
                    style={{ display: "flex", flexDirection: "column", gap: 4, padding: "2px 6px", fontSize: 11.5 }}
                  >
                    <span className="muted">{t("center.reviewerHarness")}</span>
                    <select
                      aria-label={t("center.reviewerHarness")}
                      value={props.reviewerHarness}
                      onChange={e => props.onSelectReviewerHarness(e.target.value)}
                      data-testid="reviewer-harness-select"
                    >
                      {props.harnesses.map(h => (
                        <option key={h.id} value={h.id}>
                          {h.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button
                    type="button"
                    className="list-item"
                    disabled={props.busy || !props.connected}
                    onClick={() => {
                      setActionsOpen(false);
                      props.onQuickCrossReview();
                    }}
                    data-testid="btn-cross-review"
                  >
                    <Scale size={13} className="accent-icon" />
                    <span>{t("center.quickCrossReview")}</span>
                  </button>
                </div>
              )}
            </div>

            {props.prompt.trim() && (
              <button className="ghost" type="button" onClick={props.onStashDraft} title={t("composer.stashDraft")}>
                <Bookmark size={12} />
                <span>{t("composer.stashDraft")}</span>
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
              maxPermissionCeiling={props.maxPermissionCeiling}
              openRequestSeq={props.openModelPickerSeq}
              onLoadModels={props.onLoadModels}
              onSelectModel={props.onSelectModel}
              onChangeReasoning={props.onChangeReasoning}
              onChangeSpeed={props.onChangeSpeed}
              onChangePermissionMode={props.onChangePermissionMode}
            />
            {props.sendingTurn ? (
              <>
                <button
                  type="button"
                  className="ghost"
                  disabled={!props.prompt.trim() || Boolean(props.followUp)}
                  onClick={props.onQueueTurn}
                  data-testid="composer-queue"
                >
                  <ListPlus size={12} />
                  <span>{t("composer.queue")}</span>
                </button>
                <button
                  type="button"
                  className="primary"
                  disabled={!props.prompt.trim() || Boolean(props.followUp)}
                  onClick={props.onSteerTurn}
                  data-testid="composer-steer"
                >
                  <FastForward size={12} />
                  <span>{t("composer.steer")}</span>
                </button>
                <button type="button" className="danger" onClick={props.onCancelTurn} data-testid="composer-cancel">
                  <Square size={12} />
                  <span>{t("composer.stopTarget", { target: activeHarnessName })}</span>
                </button>
              </>
            ) : (
              <button
                type="button"
                className="primary"
                disabled={!props.connected || !props.prompt.trim() || Boolean(props.followUp)}
                onClick={props.onSendTurn}
                data-testid="composer-send"
              >
                <Send size={13} />
                <span>{t("center.send")}</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
