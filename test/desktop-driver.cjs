// Test-only entry point. Load the production thin Electron main, preload, and apps/web renderer and drive controls.
const { app, BrowserWindow } = require("electron");
const fs = require("node:fs/promises");
const path = require("node:path");
const { setTimeout: pause } = require("node:timers/promises");
const folder = process.env.ADEPT_DRIVER;

if (process.env.ADEPT_TEST_DOWNLOADS === "yes") {
  require("electron").dialog.showSaveDialog = async (_win, opts) => {
    await fs.appendFile(path.join(folder, "save-dialogs.txt"), opts.defaultPath + "\n");
    return { canceled: false, filePath: path.join(folder, "График 1." + opts.filters[0].extensions[0]) };
  };
}

require("electron").dialog.showOpenDialog = async (_win, opts) => {
  if (opts?.properties?.includes("openDirectory")) {
    const pick = path.join(folder, "open-dir.txt");
    try {
      const chosen = (await fs.readFile(pick, "utf8")).trim();
      if (chosen) return { canceled: false, filePaths: [chosen] };
    } catch {}
    return { canceled: true, filePaths: [] };
  }
  if (process.env.ADEPT_TEST_CSV) {
    return { canceled: false, filePaths: [process.env.ADEPT_TEST_CSV] };
  }
  return { canceled: true, filePaths: [] };
};

// Nobody would close this box, and it stops the whole app. The suite sees the exit code.
require("electron").dialog.showErrorBox = (title, content) => {
  console.error(`${title}\n${content}`);
  require("node:fs").writeFileSync(path.join(folder, "error-box.json"), JSON.stringify({ title, content }));
};

// #111: the suites record OS notifications instead of showing them on the screen of whoever runs them. The app gets
// this class in place of Electron's: on Windows even creating a real notification adds a shortcut to the Start menu.
const notices = [];
globalThis.adeptTestNotification = class extends require("node:events") {
  static isSupported() {
    return true;
  }
  static handleActivation(report) {
    this.report = report;
  }
  constructor({ title, body, toastXml }) {
    super();
    const plain = s => s.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(code)).replace(/&amp;/g, "&");
    const all = pattern => [...(toastXml ?? "").matchAll(pattern)].map(m => m.slice(1).map(plain));
    this.buttons = all(/<action content="([^"]*)" arguments="([^"]*)"/g);
    // On Windows the XML replaces title and text.
    this.text = toastXml ? all(/<text[^>]*>([^<]*)<\/text>/g).flat() : [title, body];
  }
  show() {
    notices.push(this);
  }
  close() {
    this.gone = true;
  }
  /** What Electron does when a button is clicked: on Windows it reports it twice. */
  press(label, reason) {
    const args = this.buttons.find(([name]) => name === label)[1];
    const details = { type: "action", arguments: args, userInputs: { reason } };
    for (let i = 0; i < 2; i++) this.constructor.report(details);
  }
};
const TEST_ELECTRON = "test:electron";
require("node:module").registerHooks({
  resolve: (name, context, next) =>
    name === "electron" && context.parentURL?.endsWith("/dist/main.mjs")
      ? { url: TEST_ELECTRON, format: "module", shortCircuit: true }
      : next(name, context),
  load: (url, context, next) =>
    url === TEST_ELECTRON
      ? {
          format: "module",
          shortCircuit: true,
          source: 'export * from "electron"; export const Notification = globalThis.adeptTestNotification;',
        }
      : next(url, context),
});

function controls(action, payload) {
  const byId = id => document.querySelector(`[data-testid="${id}"]`);
  const card = byId("attempt-card-R2");

  if (action === "seriesColumns") {
    const root = byId("series-columns");
    Array.from(root.querySelectorAll("select")).forEach((el, i) => {
      el.value = payload[i];
      if (!el.value) throw Error("Invalid series mapping");
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    root.querySelector('input[type="checkbox"]').click();
  }
  if (action === "chooseQA") {
    const select = document.querySelector(".sci select");
    const opt = Array.from(select.options).find(o => o.text.includes(payload));
    if (!opt) throw Error("Data missing");
    select.value = opt.value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (action === "jumpQA") {
    const el = document.querySelector(".sc-virtual");
    el.scrollTop = el.scrollHeight * payload;
  }
  if (action === "sci") {
    const el = [...document.querySelectorAll(".sci button,.sci summary")]
      .reverse()
      .find(b => b.textContent.trim().toLowerCase() === payload.toLowerCase());
    if (!el) throw Error("No control " + payload);
    el.click();
  }

  if (action === "selectArtifact") {
    window.addEventListener("error", e => {
      window.deskError = e.error?.stack || e.message;
    });
    const el = byId(payload.id);
    el.value = [...el.options].find(o => o.textContent.includes(payload.label)).value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  if (action === "retry") {
    const btn = byId("outbox-retry");
    if (!btn || btn.disabled) throw Error("Control unavailable: outbox-retry");
    btn.click();
  } else if (action === "click") {
    const el = byId(payload);
    if (!el || el.disabled) throw Error("Control unavailable: " + payload);
    el.click();
  } else if (action === "clickSelector") {
    const el = document.querySelector(payload);
    if (!el || el.disabled) throw Error("Selector unavailable: " + payload);
    el.click();
  } else if (action === "type") {
    const el = byId(payload.id);
    if (!el) throw Error("Input unavailable: " + payload.id);
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
    setter.call(el, payload.value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    if (payload.enter) {
      el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    }
  } else if (action === "select") {
    const el = byId(payload.id);
    if (!el) throw Error("Select unavailable: " + payload.id);
    el.value = payload.value;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  } else if (action === "clickTwice") {
    // Two clicks in the same task, before React re-renders: a guard must ignore the second one.
    const el = byId(payload);
    if (!el || el.disabled) throw Error("Control unavailable: " + payload);
    el.click();
    el.click();
  } else if (action === "watchSamples") {
    // UX-01: records every busy tutorial card and its stage as it renders (a reopen can last a few ms, too short to
    // poll), and counts host.sample.open requests the page sends.
    if (!window.__sampleWatch) {
      const watch = (window.__sampleWatch = { stages: [], opens: 0 });
      const send = WebSocket.prototype.send;
      WebSocket.prototype.send = function (data) {
        try {
          if (typeof data === "string" && JSON.parse(data).method === "host.sample.open") watch.opens++;
        } catch {
          // not a JSON frame
        }
        return send.call(this, data);
      };
      new MutationObserver(() => {
        for (const el of document.querySelectorAll('.tutorial-grid > article[aria-busy="true"]')) {
          const seen =
            el.dataset.testid + ": " + (el.querySelector("[data-testid=sample-progress-stage]")?.textContent ?? "");
          if (watch.stages[watch.stages.length - 1] !== seen) watch.stages.push(seen);
        }
      }).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    }
    window.__sampleWatch.stages = [];
    window.__sampleWatch.opens = 0;
  } else if (action === "a11yScan") {
    // UX-03 (#81): visible form controls and buttons whose accessible name is empty. A short form of the accname
    // rules: aria-labelledby, aria-label, an associated <label>, the text content (buttons), title, placeholder.
    const text = el => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
    const name = el =>
      (el.getAttribute("aria-labelledby") ?? "")
        .split(/\s+/)
        .map(id => text(document.getElementById(id)))
        .join(" ")
        .trim() ||
      (el.getAttribute("aria-label") ?? "").trim() ||
      [...(el.labels ?? [])].map(text).join(" ").trim() ||
      // A button's text names it only if it has a letter or digit: "×", "▧" or "σ" alone say nothing (C11).
      (el.tagName === "BUTTON" || el.getAttribute("role") === "button"
        ? (/[\p{L}\p{N}]/u.test(text(el)) ? text(el) : "") ||
          [...el.querySelectorAll("img[alt]")]
            .map(i => i.alt)
            .join(" ")
            .trim()
        : "") ||
      (el.getAttribute("title") ?? "").trim() ||
      (el.getAttribute("placeholder") ?? "").trim();
    return [...document.querySelectorAll('button, select, textarea, input:not([type="hidden"]), [role="button"]')]
      .filter(el => el.checkVisibility() && !name(el))
      .map(el => el.outerHTML.slice(0, 160));
  } else if (action === "setName") {
    // UX-03 (#81) self-check: set or remove (null) the aria-label and title of a control, so the suite can show that
    // a11yScan reports it. Returns the previous values.
    const el = byId(payload.id);
    const previous = { label: el.getAttribute("aria-label"), title: el.getAttribute("title") };
    for (const [attr, value] of [
      ["aria-label", payload.label],
      ["title", payload.title],
    ])
      if (value === null) el.removeAttribute(attr);
      else el.setAttribute(attr, value);
    return previous;
  } else if (action === "setTabLabel") {
    // UX-04 (#81) self-check: put a long text in the visible label of an inspector tab (React does not touch it until
    // that tab re-renders), so the suite can show that its clipping checks fail. Returns the previous text.
    const label = [...(byId(payload.id)?.querySelectorAll(".tab-label") ?? [])].find(el => el.checkVisibility());
    if (!label) throw Error("No visible label in " + payload.id);
    const previous = label.textContent;
    label.textContent = payload.text;
    return { previous };
  } else if (action === "focus") {
    const el = byId(payload);
    if (!el) throw Error("Control unavailable: " + payload);
    el.focus();
  } else if (action === "key") {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: String(payload), bubbles: true }));
  }

  return {
    sequence: byId("event-counter")?.textContent?.trim() ?? "",
    connection: byId("connection-status")?.textContent?.trim() ?? "",
    outboxMemoryWarning: byId("outbox-memory-warning")?.textContent?.trim() ?? "",
    card: card?.innerText ?? "",
    alert: document.querySelector("[role=alert]")?.textContent ?? null,
    status: [...document.querySelectorAll("[role=status]")].map(el => el.textContent),
    pending: document.querySelector('[aria-label="Pending review"]')?.textContent ?? null,
    compact: byId("center-open")?.parentElement?.textContent,
    desk: document.querySelector(".d-scroll")?.innerText?.slice(0, 6000),
    availableB: byId("pick-B")?.textContent,
    deskError: window.deskError,
    matchedRows: byId("matched-rows")?.dataset.count,
    seriesColumns: !!byId("series-columns"),
    tutorials: [...document.querySelectorAll(".tutorial-grid > article")].map(el => ({
      id: el.dataset.testid,
      title: el.querySelector("strong")?.textContent,
      action: el.querySelector("button")?.dataset.testid,
      width: el.clientWidth,
      textWidth: el.querySelector("p").clientWidth,
      overflow: el.scrollWidth - el.clientWidth,
      busy: el.getAttribute("aria-busy") === "true",
      disabled: el.querySelector("button")?.disabled ?? null,
      ariaDisabled: el.querySelector("button")?.getAttribute("aria-disabled") === "true",
      reason: el.querySelector("button")?.title || null,
      spinner: !!el.querySelector("button .spin"),
      stage: el.querySelector("[data-testid=sample-progress-stage]")?.textContent ?? null,
      elapsed: el.querySelector("[data-testid=sample-progress-elapsed]")?.textContent ?? null,
    })),
    runOscillator: byId("btn-run-oscillator")
      ? { disabled: byId("btn-run-oscillator").disabled, reason: byId("btn-run-oscillator").title || null }
      : null,
    title: document.title,
    activeThread:
      document.querySelector('[data-testid^="thread-item-"].active')?.dataset.testid.slice("thread-item-".length) ??
      null,
    inlineApprovalOnScreen: (() => {
      // Seen by the user: not scrolled away behind the composer, and nothing lies over it.
      const card = byId("inline-approval");
      const box = card?.getBoundingClientRect();
      if (!box?.width) return false;
      return [box.top + 8, box.bottom - 8].every(y => card.contains(document.elementFromPoint(box.left + 24, y)));
    })(),
    settingsOpen: !!byId("settings-tab-languages"),
    // Name and state, as a screen reader says them.
    noticeSwitch: [byId("settings-approval-notices")].map(el => el && `${el.labels[0]?.textContent}: ${el.checked}`)[0],
    activeProject:
      document.querySelector('[data-testid^="project-item-"].active')?.dataset.testid.slice("project-item-".length) ??
      null,
    projectItems: document.querySelectorAll('[data-testid^="project-item-"]').length,
    sampleReadyNotice: !!byId("notice-open-sample"),
    sampleWatch: window.__sampleWatch ? { ...window.__sampleWatch } : null,
    projectTools: [...document.querySelectorAll(".project-tools button")].map(b => ({
      text: b.textContent.trim(),
      disabled: b.disabled,
    })),
    sampleAnnounce: byId("sample-progress-announce")?.textContent ?? null,
    labReady: !!byId("paper-open-oscillation"),
    paperReady: !!byId("paper-create"),
    compareEdits: !!byId("paper-compare-edits"),
    mergeEdits: !!byId("paper-resolve"),
    mergeBusy: byId("paper-resolve")?.disabled,
    mergePeer: byId("paper-conflict")?.querySelector(".paper-versions label:last-child textarea")?.value,
    mergeText: byId("paper-merged")?.value,
    paperEditor: byId("paper-editor")?.innerText,
    paperBindings: [...document.querySelectorAll("[data-binding-status]")].map(el => el.dataset.bindingStatus),
    pdfReady: byId("paper-pdf-final")?.disabled === false,
    pdfObject: byId("paper-editor")?.querySelector(".paper-pdf a[download]")?.href,
    pdfPage: Number(byId("paper-reader")?.dataset.page || 0),
    pdfFiles: document.querySelectorAll("[data-testid=paper-open-pdf]").length,
    pdfError: byId("paper-reader")?.querySelector("[role=alert]")?.textContent ?? null,
    library: {
      sources: Array.from(document.querySelectorAll(".paper-library article > strong"), el => el.textContent),
      locator: byId("paper-locator")?.value,
      confirm: byId("paper-confirm-reading")?.textContent,
      canConfirm: byId("paper-confirm-reading")?.disabled === false,
    },
    pdfPages: Number(byId("paper-reader")?.dataset.pages || 0),
    wave: !!byId("oscillator-wave"),
    strip: (() => {
      const el = document.querySelector(".desk-viewport");
      if (!el) return null;
      const rect = selector => document.querySelector(selector)?.getBoundingClientRect();
      const mid = box => box && box.y + box.height / 2;
      const right = rect('[data-testid="right-inspector"] .tabs');
      return {
        offset: el.scrollLeft,
        scrollbar: getComputedStyle(el).scrollbarWidth,
        history: ["desk-back", "desk-forward", "desk-chat"].map(id => byId(id).getBoundingClientRect().x),
        arrows: !!byId("scroll-tabs-right"),
        start: byId("scroll-tabs-left")?.disabled,
        end: byId("scroll-tabs-right")?.disabled,
        headers: right && Math.abs(right.bottom - rect(".desk-tabs").bottom),
        cross: Math.abs(mid(rect(".desk-tab-close svg")) - mid(rect(".desk-tab-title"))),
      };
    })(),
    tabCount: document.querySelectorAll(".desk-tab").length,
    closeCount: document.querySelectorAll(".desk-tab-close").length,
    chatActive: byId("desk-chat")?.getAttribute("aria-pressed") === "true",
    deskTabs: document.querySelector(".desk-tabs")?.textContent,
    scienceText: document.querySelector('[data-testid="evidence-figure"]')?.textContent,
    plots: document.querySelectorAll('[data-testid="evidence-figure"] svg[role="img"]').length,
    rowStart: document.querySelector(".sc-virtual tbody td")?.textContent,
    busySci: [...document.querySelectorAll(".sci button")].some(x => x.textContent.includes("Cancel")),
    qaStats: !!document.querySelector(".sci table[aria-label=Statistics]"),
    sciText: document.querySelector(".sci")?.innerText?.slice(-460),
    datasets: document.querySelector(".sci select")?.textContent,
    scienceShort: document.querySelector(".sci")?.textContent?.slice(-500),
    xOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    stats: document.querySelector('.sci table[aria-label="Statistics"]')?.textContent?.slice(0, 200),
    charts: document.querySelector(".sci")?.querySelectorAll("svg[role=img]").length,
    gridRows: document.querySelectorAll('[data-testid="evidence-figure"] .sc-scroll tbody tr').length,
    composerReady: byId("composer-island")?.getAttribute("aria-busy") === "false",
    viewportWidth: window.innerWidth,
    cards: document.querySelectorAll('[data-testid^="attempt-card-"]').length,
    paperTasks: Array.from(document.querySelectorAll("[data-paper-group]"), e => e.dataset.paperGroup),
    approvalCount: document.querySelectorAll('[data-testid="inbox-item-approval"]').length,
    railApprovalIds: [...document.querySelectorAll('[data-testid^="approval-allow-once-"]')].map(el =>
      el.dataset.testid.slice("approval-allow-once-".length),
    ),
    inlineApprovalIds: [...document.querySelectorAll('[data-testid="inline-approval"]')].map(
      el => el.dataset.approvalId,
    ),
    approvalKinds: [
      ...document.querySelectorAll('[data-testid="inbox-approval-kind"], [data-testid="inline-approval-kind"]'),
    ].map(el => el.textContent),
    approvalRecords: [...document.querySelectorAll('[data-testid="approval-record"]')].map(
      el => `${el.dataset.approvalId}:${el.dataset.decision}`,
    ),
    waitingApproval: Boolean(byId("turn-waiting-approval")),
    railApprovalBadge: byId("left-rail-approval-badge")?.textContent?.trim() ?? "",
    leftRailToggleLabel: byId("toggle-left-rail")?.getAttribute("aria-label") ?? "",
    leftRailVisible: Boolean(byId("left-rail")),
    rightRailVisible: Boolean(byId("right-inspector")),
    rightRailOverlay: Boolean(byId("right-inspector")?.matches(".pane-overlay-right, .pane-fullscreen-right")),
    narrowPanelsHint: Boolean(byId("narrow-panels-hint")),
    // Below 1280 px with the inspector open, the sidebar lies over the center with a backdrop.
    leftRailOverlay: Boolean(byId("left-rail")?.matches(".pane-overlay-left, .pane-fullscreen-left")),
    wireTabText: byId("drawer-tab-wire")?.textContent?.trim() ?? "",
    pageUrl: location.href,
    pageOrigin: location.origin,
    desktopBridge: typeof window.adeptDesktop?.bootstrap === "function",
    canAccept: Boolean(byId("review-accept-R2") && !byId("review-accept-R2").disabled),
    // FUN-02 (#79): the confirm step and the 10 s hold of a review decision.
    decisionConfirm: byId("decision-confirm")?.dataset.decision ?? null,
    confirmEnabled: byId("decision-confirm-submit") ? !byId("decision-confirm-submit").disabled : null,
    acceptPreview: byId("decision-accept-preview")?.innerText ?? null,
    decisionHold: byId("decision-hold-text")?.textContent ?? null,
    holdAnnounce: byId("decision-hold-announce")?.textContent ?? "",
    receiptR2: byId("receipt-R2")?.textContent ?? null,
    // #110: withdrawing a decision. What each card offers now, its decisions, and the confirm step.
    decisionButtons: [...document.querySelectorAll('.attempt-card [data-testid^="review-"]')]
      .filter(el => !el.disabled)
      .map(el => el.dataset.testid.slice("review-".length)),
    withdrawnBadges: [...document.querySelectorAll('[data-testid^="withdrawn-"]')].map(el =>
      el.dataset.testid.slice("withdrawn-".length),
    ),
    decisionHistory: Object.fromEntries(
      [...document.querySelectorAll('[data-testid^="decision-history-"]')].map(el => [
        el.dataset.testid.slice("decision-history-".length),
        [...el.children].map(li => li.textContent),
      ]),
    ),
    withdrawImpact: byId("decision-withdraw-impact")?.innerText ?? null,
    conflictBanner: byId("review-conflict-banner")?.innerText ?? null,
    // Nothing of the confirm step is cut off at the sides of the panel.
    confirmFits: (() => {
      const box = byId("decision-confirm")?.getBoundingClientRect();
      if (!box) return null;
      const pane = byId("right-inspector").getBoundingClientRect();
      const inside = r => r.left >= pane.left - 1 && r.right <= Math.min(pane.right, window.innerWidth) + 1;
      return (
        inside(box) &&
        [...byId("decision-confirm").querySelectorAll("*")].every(el => inside(el.getBoundingClientRect()))
      );
    })(),
    focused: document.activeElement?.dataset?.testid ?? document.activeElement?.tagName ?? null,
    stickyReject: byId("selected-reject-R2") ? !byId("selected-reject-R2").disabled : null,
    stickyAccept: byId("selected-accept-R2") ? !byId("selected-accept-R2").disabled : null,
    hasKatex: document.querySelectorAll('[data-testid="katex-formula"] .katex').length > 0,
    hasFigure: Boolean(byId("evidence-figure")),
    sourceOpen: Boolean(byId("evidence-source")?.hasAttribute("open")),
    sourceText: byId("evidence-source")?.textContent ?? "",
    checksText: byId("evidence-checks")?.textContent ?? "",
    diffText: byId("git-diff-view")?.textContent ?? "",
    hasTerminalInput: Boolean(document.querySelector(".xterm-helper-textarea")),
    terminalText: byId("terminal-output")?.textContent ?? "",
    streamText: byId("turn-stream")?.textContent ?? "",
    // Only while the model picker is open.
    permission: byId("composer-permission")?.value ?? null,
    permissionsAllowed: Array.from(byId("composer-permission")?.options ?? [])
      .filter(o => !o.disabled)
      .map(o => o.value),
    graphText: byId("graph-panel")?.textContent ?? "",
    bodyText: document.body.innerText.slice(0, 600),
    hasReviewModal: Boolean(byId("review-dispatch-modal")),
    reviewCanConfirm: byId("btn-confirm-cross-review")?.disabled === false,
    reviewHarness: byId("review-modal-harness-select")?.value,
    agentWarning: byId("agent-not-installed")?.textContent ?? "",
    modelWarnings: document.querySelectorAll('[data-testid="model-provenance-badge"].warn').length,
    modelDetails: document.querySelectorAll('[data-testid="model-provenance-details"]').length,
    hasFilterEmpty: Boolean(byId("filter-empty-state")),
    hasCompareOverlay: Boolean(byId("compare-svg-overlay")),
    hasNotGitPill: Boolean(byId("git-not-repo-pill")),
    environmentActive: byId("environment-active")?.textContent,
    environmentPackages: byId("environment-packages")?.textContent,
    notebookInteractive: byId("notebook-memory")?.matches(":enabled"),
    notebookMemory: !!byId("notebook-stop-memory"),
    notebookMemoryEnded: !!byId("notebook-memory-ended"),
    notebookExploratory: !!byId("notebook-exploratory"),
    notebookPrevious: byId("notebook-prev")?.matches(":enabled"),
    notebookEngine: byId("notebook-engine")?.value,
    notebookRunnable: byId("notebook-run-all")?.matches(":enabled"),
    notebookResult: byId("notebook-result")?.textContent,
    notebookFault: byId("notebook-fault")?.textContent,
    notebookTrace: byId("notebook-trace-panel")?.textContent ?? "",
    notebookCentered: !!byId("notebook-center")?.contains(byId("notebook-inspection")),
    notebookSaved: byId("notebook-history")?.selectedOptions[0]?.textContent ?? "",
    notebookEmpty: byId("notebook-empty")?.textContent ?? "",
    libraryReview: byId("library-confirm") ? byId("skill-review").textContent : "",
    libraryActive: byId("library-active")?.textContent ?? "",
    skillDialog: Boolean(byId("skill-dialog")),
    skillTransferPreview: byId("skill-portability-preview")?.textContent ?? "",
    skillPinReady: byId("skill-pin")?.disabled === false,
    skillRunReady: byId("skill-run")?.disabled === false,
    skillOutput: byId("skill-output")?.textContent ?? "",
    hasGraphFullscreen: Boolean(byId("graph-fullscreen-modal")),
    inspectorText: document.querySelector(".inspector")?.textContent ?? "",
    hasSelectedActions: Boolean(byId("selected-result-actions")),
    r2StatusText: byId("status-grid-R2")?.textContent ?? "",
    endMarkerLeftCy: Number(byId("compare-end-marker-left")?.getAttribute("cy") ?? NaN),
    endMarkerRightCy: Number(byId("compare-end-marker-right")?.getAttribute("cy") ?? NaN),
    hasCompareStatusesTable: Boolean(byId("compare-statuses-table")),
    hasCompareChecksTable: Boolean(byId("compare-checks-table")),
    needsYouText: document.querySelector(".left-rail")?.textContent ?? "",
    graphTabVisible: !!byId("tab-graph")?.checkVisibility(),
    graphMode: byId("graph-mode")?.value,
    graphRoot: byId("graph-root")?.value,
    graphNodes: byId("graph-node-list")?.querySelectorAll("button").length,
    clippedInboxLabels: Array.from(document.querySelectorAll(".inbox-heading > .pill:first-child")).some(
      el => el.scrollWidth > el.clientWidth + 1,
    ),
    activeTabGraph: byId("tab-graph")?.getAttribute("aria-current") === "true",
    reviewerSelectValue: byId("settings-reviewer-harness-select")?.value ?? "",
    hasAcpModalError: Boolean(byId("acp-modal-error")),
    planApproveTestIds: [...document.querySelectorAll('[data-testid^="plan-approve-"]')].map(el =>
      el.getAttribute("data-testid"),
    ),
    planReviseTestIds: [...document.querySelectorAll('[data-testid^="plan-revise-"]')]
      .map(el => el.getAttribute("data-testid"))
      .filter(id => !id.includes("-input-") && !id.includes("-save-") && !id.includes("-cancel-")),
    planRejectTestIds: [...document.querySelectorAll('[data-testid^="plan-reject-"]')].map(el =>
      el.getAttribute("data-testid"),
    ),
    planStatuses: [...document.querySelectorAll('[data-testid^="plan-status-"]')].map(
      el => el.textContent?.trim() ?? "",
    ),
    planRevs: [...document.querySelectorAll('[data-testid^="plan-rev-"]')].map(el => el.textContent?.trim() ?? ""),
    planRawDetailsCount: document.querySelectorAll('[data-testid^="plan-raw-response-"]').length,
    planDiffCount: document.querySelectorAll('[data-testid^="plan-revision-diff-"]').length,
    needsYouCount: Number(byId("needs-you-count")?.textContent?.trim() ?? -1),
    hasSendButton: Boolean(byId("composer-send")),
    modelPickerOpen: Boolean(byId("model-picker-popover")),
    pickerHasSpeeds: Boolean(byId("picker-speed")),
    modelPickerText: byId("model-picker-trigger")?.textContent?.trim() ?? "",
    harnessLayout: [...document.querySelectorAll(".harness-summary")].map(row => {
      const box = row.getBoundingClientRect();
      const toggle = row.querySelector(".harness-enabled").getBoundingClientRect();
      const identity = row.querySelector(".harness-identity").getBoundingClientRect();
      const pills = [...row.querySelectorAll(".harness-diagnostics .pill")];
      return {
        id: row.parentElement.dataset.testid,
        toggleOffset: Math.round(box.right - toggle.right),
        aligned: Math.abs(toggle.top + toggle.bottom - (identity.top + identity.bottom)) < 3,
        columns: pills.map(p => Math.round(p.getBoundingClientRect().left - box.left)),
        overflow: Math.max(...[row, ...pills].map(el => el.scrollWidth - el.clientWidth)),
      };
    }),
    miniMaxStatus: byId("diag-conformance-minimax")?.textContent,
    miniMaxLive: byId("diag-live-minimax")?.textContent,
    liveModel: byId("diag-live-model-minimax")?.textContent,
    lastLiveTurn: byId("diag-last-turn-minimax")?.textContent,
    mockAuthorDiagText: byId("diag-conformance-acp:mock-author")?.textContent?.trim() ?? "",
    hasMockAuthorConformanceDetails: Boolean(byId("conformance-details-acp:mock-author")),
    // FUN-03: Projects panel rows, welcome recents and the restore notice.
    projectRows: [...document.querySelectorAll('[data-testid^="project-item-"]')].map(el =>
      el.dataset.testid.slice("project-item-".length),
    ),
    projectNames: [...document.querySelectorAll('[data-testid^="project-select-"] .thread-title')].map(
      el => el.textContent,
    ),
    recentProjects: [...document.querySelectorAll('[data-testid^="recent-project-"]')].map(el => ({
      id: el.dataset.testid.slice("recent-project-".length),
      open: el.dataset.open === "true",
      available: el.dataset.available === "true",
      disabled: el.disabled,
    })),
    restoreNotice: byId("restore-notice")?.textContent ?? null,
    configProblem: (() => {
      const el = byId("settings-config-problem");
      if (!el) return null;
      const box = el.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(el);
      const inner = text.getBoundingClientRect();
      const inside = (a, b) =>
        a.left >= b.left - 1 && a.right <= b.right + 1 && a.top >= b.top - 1 && a.bottom <= b.bottom + 1;
      return {
        text: el.textContent,
        role: el.getAttribute("role"),
        visible: el.checkVisibility(),
        // All of the text lies in the box, and the box in the window: nothing is cut off.
        fits: inside(inner, box) && inside(box, new DOMRect(0, 0, window.innerWidth, window.innerHeight)),
      };
    })(),
    // UX-04 (#81): a visible inspector tab label cut off by its box (ellipsis).
    // UX-04 (#81): inspector tabs whose label is cut off. The label is an inline span (no box of its own to measure),
    // so the cut shows on the tab button, which hides its overflow: its content is wider than its box.
    tabLabelsClipped: [...document.querySelectorAll(".right-pane .tabs > button")]
      .filter(el => el.checkVisibility() && el.scrollWidth > el.clientWidth + 1)
      .map(el => el.textContent),
    inspectorWidth: Math.round(document.querySelector(".right-pane")?.getBoundingClientRect().width ?? 0),
    paletteOpen: !!byId("command-palette"),
    focusSource: document.documentElement.dataset.focus ?? null,
    // How far the inspector tabs reach past what is visible: the strip's own hidden overflow, or tabs past the edge of
    // the strip or the pane (when the strip itself grows, the pane clips it and the strip has no overflow of its own).
    tabsOverflowPx: (() => {
      const nav = document.querySelector(".right-pane .tabs");
      const pane = document.querySelector(".right-pane");
      if (!nav || !pane) return 0;
      const edge = Math.min(nav.getBoundingClientRect().right, pane.getBoundingClientRect().right);
      const right = Math.max(
        edge,
        ...[...nav.querySelectorAll("button")]
          .filter(b => b.checkVisibility())
          .map(b => b.getBoundingClientRect().right),
      );
      return Math.max(0, nav.scrollWidth - nav.clientWidth, Math.ceil(right - edge));
    })(),
  };
}

const inPage = (win, action, payload) =>
  win.webContents.executeJavaScript(
    `(${controls.toString()})(${JSON.stringify(action)}, ${JSON.stringify(payload ?? null)})`,
  );

async function waitInPage(win, expression, label, ms = 15000) {
  const end = Date.now() + ms;
  while (!(await win.webContents.executeJavaScript(expression))) {
    if (Date.now() > end) throw Error("Timed out waiting for " + label);
    await pause(25);
  }
}

/**
 * FUN-02 (#79): decide on R2 the way a user does. Open the confirm step (unless it is already open), type the reason
 * for a rejection, confirm, and then either click Send now or leave the decision in its 10 s hold.
 */
async function decide(win, decision, payload, sendNow) {
  const label = decision === "Accepted" ? "accept" : "reject";
  const trigger = payload?.via === "sticky" ? `selected-${label}-R2` : `review-${label}-R2`;
  const open = `document.querySelector('[data-testid="decision-confirm"][data-candidate="R2"][data-decision="${decision}"]')`;
  if (!(await win.webContents.executeJavaScript(`Boolean(${open})`))) {
    await inPage(win, "click", trigger);
    await waitInPage(win, `Boolean(${open})`, "confirm step");
  }
  if (decision === "Rejected") {
    await inPage(win, "type", { id: "decision-reason", value: payload?.reason ?? "rejected by the desktop driver" });
  }
  const submit = "document.querySelector('[data-testid=\"decision-confirm-submit\"]')";
  await waitInPage(win, `${submit} && !${submit}.disabled`, "enabled confirm");
  await inPage(win, "click", "decision-confirm-submit");
  await waitInPage(win, "Boolean(document.querySelector('[data-testid=\"decision-hold\"]'))", "undo bar");
  if (sendNow) {
    await inPage(win, "click", "decision-hold-send-now");
    await waitInPage(win, "!document.querySelector('[data-testid=\"decision-hold\"]')", "hold released");
  }
  return await inPage(win, "state", null);
}

async function drive() {
  for (let n = 1; ; n++) {
    const command = path.join(folder, n + ".json");
    let parsed;
    while (!parsed) {
      try {
        parsed = JSON.parse(await fs.readFile(command, "utf8"));
      } catch (e) {
        if (e.code !== "ENOENT") throw e;
        await pause(15);
      }
    }
    let response;
    try {
      const win = BrowserWindow.getAllWindows()[0];
      if (parsed.action === "close") {
        response = {};
      } else if (["accept", "reject", "acceptHold", "rejectHold"].includes(parsed.action)) {
        response = await decide(
          win,
          parsed.action.startsWith("accept") ? "Accepted" : "Rejected",
          parsed.payload,
          !parsed.action.endsWith("Hold"),
        );
      } else if (parsed.action === "seedOutbox") {
        // FUN-02: put an outbox entry in IndexedDB as an older build left it, then reload so the app picks it up.
        await win.webContents.executeJavaScript(`(entry => new Promise((resolve, reject) => {
          const req = indexedDB.open("adept-outbox-v2", 1);
          req.onupgradeneeded = () => {
            const store = req.result.createObjectStore("outbox", { keyPath: ["projectId", "requestId"] });
            store.createIndex("byProject", "projectId", { unique: false });
          };
          req.onerror = () => reject(req.error);
          req.onsuccess = () => {
            const db = req.result;
            const tx = db.transaction("outbox", "readwrite");
            tx.objectStore("outbox").put(entry);
            tx.oncomplete = () => { db.close(); resolve(true); };
            tx.onerror = () => { db.close(); reject(tx.error); };
          };
        }))(${JSON.stringify(parsed.payload)})`);
        const loaded = new Promise(resolve => win.webContents.once("did-finish-load", resolve));
        win.webContents.reload();
        await loaded;
        response = await inPage(win, "state", null);
      } else if (parsed.action === "windowFocus") {
        // Whether the window has the focus depends on the computer, so the suite says it, to the page and to the app.
        const focused = parsed.payload === true;
        win.isFocused = () => focused;
        await win.webContents.executeJavaScript(`document.hasFocus = () => ${focused}; null`);
        response = {};
      } else if (parsed.action === "minimize") {
        win.minimize();
        response = {};
      } else if (parsed.action === "notices") {
        response = {
          notices: notices.map(({ text, buttons }) => ({ text, buttons: buttons.map(([name]) => name) })),
          gone: notices.map(n => !!n.gone),
          minimized: win.isMinimized(),
          title: win.getTitle(),
        };
      } else if (parsed.action === "clickNotice") {
        notices.at(-1).emit("click", {});
        response = {};
      } else if (parsed.action === "pressNotice") {
        notices.at(-1).press(...parsed.payload);
        response = {};
      } else if (parsed.action === "lockScreen") {
        require("electron").powerMonitor.emit(parsed.payload ? "lock-screen" : "unlock-screen");
        response = {};
      } else if (parsed.action === "rendererMemory") {
        response = {
          kib: app.getAppMetrics().find(m => m.pid === win.webContents.getOSProcessId()).memory.workingSetSize,
        };
      } else if (parsed.action === "layoutE") {
        const [w, h, z, locale, theme, notebook] = parsed.payload;
        win.setContentSize(w, h);
        win.webContents.setZoomFactor(z);
        await pause(380);
        response = await win.webContents.executeJavaScript(`(()=>{
          const e=document.querySelector('${notebook ? '[data-testid="notebook-center"]' : ".paper-editor"}');
          const root=document.documentElement;
          const rect=selector=>document.querySelector(selector).getBoundingClientRect();
          const top=rect('.topbar-right');
          const drawer=rect('.drawer-header');
          const buttons=[...e.querySelectorAll('button')].filter(b=>b.checkVisibility()&&b.getBoundingClientRect().right>innerWidth+1);
          const collision=rect('[data-testid="connection-status"]').right>top.left+1 ||
            [...document.querySelectorAll('.drawer-header button')].some(b=>{
              const box=b.getBoundingClientRect();
              return box.top<drawer.top-2 || box.bottom>drawer.bottom+2 || box.right>innerWidth+1;
            });
          const hint=!!document.querySelector('[data-testid="narrow-panels-hint"]');
          const cell=e.querySelector('[data-testid="notebook-markdown"]');
          if(cell && innerHeight<450) cell.scrollIntoView({block:"center"});
          else if(cell) e.scrollIntoView({block:"start"});
          return { hint,w:innerWidth,h:innerHeight,page:root.scrollWidth-innerWidth,theme:root.dataset.theme,
            locale:root.lang,editor:e.clientWidth,overflow:e.scrollWidth-e.clientWidth,buttons:buttons.length,collision };
        })()`);
        if (/^(en|ru)$/.test(locale) && /^(dark|light)$/.test(theme))
          await fs.writeFile(
            path.resolve(
              (notebook ? "release/v064-layout/" : "release/e-layout/") +
                [Number(w), Number(h), Number(z), locale, theme].join("-") +
                ".png",
            ),
            (await win.webContents.capturePage()).toPNG(),
          );
      } else if (parsed.action === "captureHarnesses") {
        await win.webContents.executeJavaScript(
          "document.querySelector('[data-testid=settings-harness-minimax]').scrollIntoView({block:'center'})",
        );
        await pause(200);
        await fs.writeFile(
          path.join(process.env.ADEPT_LAYOUT_DIR, parsed.payload === "ru" ? "ru.png" : "en.png"),
          (await win.webContents.capturePage()).toPNG(),
        );
        response = {};
      } else if (parsed.action === "previewNotebook") {
        response = await win.webContents.executeJavaScript(`(async () => {
          const input = document.querySelector('[data-testid="notebook-empty"] input[type=file]');
          const transfer = new DataTransfer();
          const source = JSON.stringify({
            nbformat: 4, nbformat_minor: 5, metadata: {}, cells: [
              { id: 'a', cell_type: 'code', metadata: { trusted: true }, execution_count: 1,
                source: 'print(42)', outputs: [{ output_type: 'display_data', metadata: {},
                  data: { 'text/plain': 'result=42', 'text/html': '<img id="unexpected-notebook-image">' } }] },
              { id: 'b', cell_type: 'markdown', metadata: {}, source: '**second cell** $x^2$ <img src=external> ![link](https://example.invalid/missing)' }
            ]
          });
          transfer.items.add(new File([source], 'sample.ipynb'));
          input.files = transfer.files;
          input.dispatchEvent(new Event('change', { bubbles: true }));
          for (let i = 0; i < 100; i++) {
            const card = document.querySelector('[data-testid="notebook-inspection"]');
            if (card) {
              const first = card.textContent;
              const image = Boolean(card.querySelector('img'));
              card.querySelector('button[aria-label="Next cell"]').click();
              await new Promise(resolve => setTimeout(resolve, 50));
              return { first, image, second: card.textContent, math: !!card.querySelector(".notebook-markdown .katex"), unsafe:!!card.querySelector(".notebook-markdown img, .notebook-markdown script") };
            }
            await new Promise(resolve => setTimeout(resolve, 20));
          }
          throw new Error('Notebook preview did not open');
        })()`);
      } else if (parsed.action === "legacyStorage") {
        // What the storage migration (#49) copied: localStorage keys and outbox entries visible at this origin.
        response = await win.webContents.executeJavaScript(`(async (keys) => {
          const local = Object.fromEntries(keys.map(k => [k, localStorage.getItem(k)]));
          const outbox = await new Promise((resolve, reject) => {
            const req = indexedDB.open("adept-outbox-v2");
            req.onerror = () => reject(req.error);
            req.onsuccess = () => {
              const db = req.result;
              if (!db.objectStoreNames.contains("outbox")) { db.close(); resolve([]); return; }
              const all = db.transaction("outbox", "readonly").objectStore("outbox").getAll();
              all.onsuccess = () => { db.close(); resolve(all.result); };
              all.onerror = () => { db.close(); reject(all.error); };
            };
          });
          return { origin: location.origin, local, outbox };
        })(${JSON.stringify(parsed.payload ?? [])})`);
      } else if (parsed.action === "setContentSize") {
        const [w, h] = parsed.payload;
        win.setContentSize(Number(w), Number(h));
        await pause(200);
        response = await win.webContents.executeJavaScript(`(${controls.toString()})("state", null)`);
      } else if (parsed.action === "sendKey") {
        // A real key press (trusted, reaches document listeners), e.g. Escape to close a dialog.
        win.webContents.sendInputEvent({ type: "keyDown", keyCode: String(parsed.payload) });
        win.webContents.sendInputEvent({ type: "keyUp", keyCode: String(parsed.payload) });
        await pause(30);
        response = await win.webContents.executeJavaScript(`(${controls.toString()})("state", null)`);
      } else if (parsed.action === "resizeSettled") {
        // UX-03 (#81): ask for a content size and wait until the page has the size the window really got. A runner
        // display may be smaller than the request (the Windows runner is 1024 px wide), so the result says what was
        // reached instead of the caller waiting for an exact width.
        const [w, h] = parsed.payload;
        win.setContentSize(Number(w), Number(h));
        let previous = null;
        for (let i = 0; i < 100; i++) {
          await pause(50);
          const [cw, ch] = win.getContentSize();
          const page = await win.webContents.executeJavaScript("[innerWidth, innerHeight, devicePixelRatio]");
          const zoom = win.webContents.getZoomFactor();
          const now = JSON.stringify([cw, ch, page]);
          if (Math.abs(page[0] * zoom - cw) <= 1 && now === previous) break;
          previous = now;
        }
        response = {
          ...(await win.webContents.executeJavaScript(`(${controls.toString()})("state", null)`)),
          requested: [Number(w), Number(h)],
          contentSize: win.getContentSize(),
        };
      } else if (["tabFocus", "pointerFocus", "keyFocus"].includes(parsed.action)) {
        // UX-03 (#81): move focus to a control with real input events and report the ring the page draws there.
        // - tabFocus <id>: Shift+Tab then Tab back onto the control, as a keyboard user reaches it.
        // - pointerFocus <id>: a mouse click in the middle of the control.
        // - keyFocus {key, modifiers, id}: a shortcut that opens something which focuses <id> from a script.
        // Each waits until <id> has focus (no fixed delays), then reads the computed outline of the control and of its
        // composer island, the focus source on <html>, and whether an ancestor that clips overflow cuts the ring.
        const id = String(parsed.action === "keyFocus" ? parsed.payload.id : parsed.payload);
        const js = code => win.webContents.executeJavaScript(code);
        const activeId = () => js("document.activeElement?.dataset?.testid ?? null");
        const until = async (test, label) => {
          for (let i = 0; i < 100; i++) {
            if (await test()) return;
            await pause(30);
          }
          throw Error(label + " timed out; focus is on " + (await activeId()));
        };
        const key = (keyCode, modifiers = []) => {
          win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
          win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
        };
        const sel = JSON.stringify(`[data-testid="${id}"]`);
        win.webContents.focus();
        if (parsed.action === "tabFocus") {
          await js(`document.querySelector(${sel})?.focus()`);
          await until(async () => (await activeId()) === id, "focus " + id);
          key("Tab", ["shift"]);
          await until(async () => (await activeId()) !== id, "Shift+Tab away from " + id);
          key("Tab");
        } else if (parsed.action === "pointerFocus") {
          const box = await js(`(() => {
            const el = document.querySelector(${sel});
            el.scrollIntoView({ block: "nearest" });
            const r = el.getBoundingClientRect();
            return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
          })()`);
          const zoom = win.webContents.getZoomFactor();
          const at = { x: Math.round(box.x * zoom), y: Math.round(box.y * zoom) };
          win.webContents.sendInputEvent({ type: "mouseDown", button: "left", clickCount: 1, ...at });
          win.webContents.sendInputEvent({ type: "mouseUp", button: "left", clickCount: 1, ...at });
        } else {
          key(parsed.payload.key, parsed.payload.modifiers ?? []);
        }
        await until(async () => (await activeId()) === id, parsed.action + " onto " + id);
        // With reduced motion (the Windows CI runner) app.css gives every property a 0.01 ms transition, so until the next
        // frame the computed outline still has its start values. Read it once the transitions are over.
        await js(`Promise.allSettled(
          document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished),
        ).then(() => null)`);
        response = await js(`(() => {
          const el = document.activeElement;
          const ring = node => {
            if (!node) return null;
            const css = getComputedStyle(node);
            const width = css.outlineStyle === "none" ? 0 : parseFloat(css.outlineWidth);
            const out = width ? width + parseFloat(css.outlineOffset) : 0;
            const r = node.getBoundingClientRect();
            const box = { l: r.left - out, t: r.top - out, r: r.right + out, b: r.bottom + out };
            // The first ancestor that clips overflow and cuts the ring box, if any.
            let clippedBy = null;
            for (let p = node.parentElement; width && p && !clippedBy; p = p.parentElement) {
              const pc = getComputedStyle(p);
              if (pc.overflowX === "visible" && pc.overflowY === "visible") continue;
              const pr = p.getBoundingClientRect();
              const inner = { l: pr.left + p.clientLeft, t: pr.top + p.clientTop };
              inner.r = inner.l + p.clientWidth;
              inner.b = inner.t + p.clientHeight;
              if (box.l < inner.l - 0.5 || box.t < inner.t - 0.5 || box.r > inner.r + 0.5 || box.b > inner.b + 0.5)
                clippedBy = p.className || p.tagName;
            }
            return { style: css.outlineStyle, width, offset: parseFloat(css.outlineOffset), color: css.outlineColor, clippedBy };
          };
          const mid = el.getBoundingClientRect();
          const top = document.elementFromPoint(mid.left + mid.width / 2, mid.top + mid.height / 2);
          return {
            // False when something (an overlay pane, its backdrop) lies over the control, so nobody sees the ring.
            onTop: !!top && (top === el || el.contains(top)),
            focused: el?.dataset?.testid ?? null,
            focusVisible: !!el?.matches(":focus-visible"),
            focusSource: document.documentElement.dataset.focus ?? null,
            own: ring(el),
            island: ring(el?.closest(".composer-island")),
          };
        })()`);
      } else if (parsed.action === "setZoom") {
        win.webContents.setZoomFactor(Number(parsed.payload ?? 1));
        await pause(120);
        response = await win.webContents.executeJavaScript(`(${controls.toString()})("state", null)`);
      } else if (parsed.action === "measureFilterPaintMs") {
        const ms = await win.webContents.executeJavaScript(`new Promise(resolve => {
          const el = document.querySelector('[data-testid="attempt-filter-input"]');
          if (!el) return resolve(-1);
          const t0 = performance.now();
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value").set;
          setter.call(el, ${JSON.stringify(String(parsed.payload ?? "R2"))});
          el.dispatchEvent(new Event("input", { bubbles: true }));
          // Use macrotask + forced layout read so headless macOS 1Hz rAF throttling does not skew DOM commit latency
          setTimeout(() => {
            document.body.getBoundingClientRect();
            resolve(performance.now() - t0);
          }, 0);
        })`);
        response = { paintMs: ms };
      } else if (parsed.action === "typeXterm") {
        const text = String(parsed.payload?.value ?? "");
        await win.webContents.executeJavaScript(`document.querySelector('.xterm-helper-textarea')?.focus()`);
        for (const ch of text) {
          win.webContents.sendInputEvent({ type: "char", keyCode: ch });
        }
        if (parsed.payload?.enter) {
          win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
          win.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
          win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
        }
        response = await win.webContents.executeJavaScript(`(${controls.toString()})("state", null)`);
      } else {
        response = await win.webContents.executeJavaScript(
          `(${controls.toString()})(${JSON.stringify(parsed.action)}, ${JSON.stringify(parsed.payload ?? null)})`,
        );
      }
    } catch (e) {
      response = { error: e.message };
    }
    await fs.writeFile(command + ".tmp", JSON.stringify(response));
    await fs.rename(command + ".tmp", command + ".reply");
    if (parsed.action === "close") {
      app.quit();
      return;
    }
  }
}

// Windows only: Chromium may decide that the test window is covered and stop its animation frames, although the page still
// reports itself visible. Closed dialogs then never finish their exit animation and stay in the DOM.
app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");
// ADEPT_TEST_REDUCED_MOTION=1 runs a suite as on a system with animations turned off, like the Windows CI runner.
if (process.env.ADEPT_TEST_REDUCED_MOTION) app.commandLine.appendSwitch("force-prefers-reduced-motion");

// ADEPT_TEST_DISPLAY=1024x740 runs a suite as on a display that cannot give a bigger window (the Windows CI runner is
// 1024 px wide): the window starts within that size and every later resize is limited to it.
function limitToDisplay(win) {
  const [maxW, maxH] = (process.env.ADEPT_TEST_DISPLAY ?? "").split("x").map(Number);
  if (!maxW || !maxH) return;
  const resize = win.setContentSize.bind(win);
  win.setContentSize = (w, h) => resize(Math.min(w, maxW), Math.min(h, maxH));
  const [w, h] = win.getContentSize();
  win.setContentSize(w, h);
}

app.once("browser-window-created", (_, win) => {
  limitToDisplay(win);
  win.webContents.once("did-finish-load", () =>
    drive().catch(err => {
      console.error(err);
      app.exit(1);
    }),
  );
});
import("../dist/main.mjs").catch(err => {
  console.error(err);
  app.exit(1);
});
