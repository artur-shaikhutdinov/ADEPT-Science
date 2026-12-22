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

if (process.env.ADEPT_TEST_CSV)
  require("electron").dialog.showOpenDialog = async () => ({
    canceled: false,
    filePaths: [process.env.ADEPT_TEST_CSV],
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
      (el.tagName === "BUTTON" || el.getAttribute("role") === "button"
        ? text(el) ||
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
    pdfReady: byId("paper-pdf-final")?.disabled === false,
    pdfObject: byId("paper-editor")?.querySelector(".paper-pdf a[download]")?.href,
    pdfPage: Number(byId("paper-reader")?.dataset.page || 0),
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
    approvalRecords: [...document.querySelectorAll('[data-testid="approval-record"]')].map(
      el => `${el.dataset.approvalId}:${el.dataset.decision}`,
    ),
    waitingApproval: Boolean(byId("turn-waiting-approval")),
    railApprovalBadge: byId("left-rail-approval-badge")?.textContent?.trim() ?? "",
    leftRailToggleLabel: byId("toggle-left-rail")?.getAttribute("aria-label") ?? "",
    leftRailVisible: Boolean(byId("left-rail")),
    rightRailVisible: Boolean(byId("right-inspector")),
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
    graphText: byId("graph-panel")?.textContent ?? "",
    bodyText: document.body.innerText.slice(0, 600),
    hasReviewModal: Boolean(byId("review-dispatch-modal")),
    reviewCanConfirm: byId("btn-confirm-cross-review")?.disabled === false,
    reviewHarness: byId("review-modal-harness-select")?.value,
    hasFilterEmpty: Boolean(byId("filter-empty-state")),
    hasCompareOverlay: Boolean(byId("compare-svg-overlay")),
    hasNotGitPill: Boolean(byId("git-not-repo-pill")),
    hasNotebookBadge: Boolean(byId("notebook-sample-badge")),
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
    recentProjects: [...document.querySelectorAll('[data-testid^="recent-project-"]')].map(el => ({
      id: el.dataset.testid.slice("recent-project-".length),
      open: el.dataset.open === "true",
      available: el.dataset.available === "true",
      disabled: el.disabled,
    })),
    restoreNotice: byId("restore-notice")?.textContent ?? null,
    // UX-04 (#81): a visible inspector tab label cut off by its box (ellipsis).
    tabLabelsClipped: [...document.querySelectorAll(".right-pane .tabs .tab-label")]
      .filter(el => el.checkVisibility() && el.scrollWidth > el.clientWidth + 1)
      .map(el => el.textContent),
    tabsOverflowPx: (() => {
      const nav = document.querySelector(".right-pane .tabs");
      return nav ? Math.max(0, nav.scrollWidth - nav.clientWidth) : 0;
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
      } else if (parsed.action === "rendererMemory") {
        response = {
          kib: app.getAppMetrics().find(m => m.pid === win.webContents.getOSProcessId()).memory.workingSetSize,
        };
      } else if (parsed.action === "layoutE") {
        const [w, h, z, locale, theme] = parsed.payload;
        win.setContentSize(w, h);
        win.webContents.setZoomFactor(z);
        await pause(380);
        response = await win.webContents.executeJavaScript(`(()=>{
          const e=document.querySelector('.paper-editor');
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
          return { w:innerWidth,h:innerHeight,page:root.scrollWidth-innerWidth,theme:root.dataset.theme,
            locale:root.lang,editor:e.clientWidth,overflow:e.scrollWidth-e.clientWidth,buttons:buttons.length,collision };
        })()`);
        if (/^(en|ru)$/.test(locale) && /^(dark|light)$/.test(theme))
          await fs.writeFile(
            path.resolve("release/e-layout/" + [Number(w), Number(h), Number(z), locale, theme].join("-") + ".png"),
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
      } else if (parsed.action === "tabFocus") {
        // UX-03 (#81): bring keyboard focus to a control with real key presses (Shift+Tab, then Tab back onto it), so
        // the browser marks it :focus-visible, and report the ring it draws (its own, or its composer island's).
        const id = JSON.stringify(String(parsed.payload));
        const key = modifiers => {
          win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Tab", modifiers });
          win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Tab", modifiers });
        };
        win.webContents.focus();
        await win.webContents.executeJavaScript(
          `document.querySelector('[data-testid=' + ${JSON.stringify(id)} + ']')?.focus()`,
        );
        key(["shift"]);
        await pause(60);
        key([]);
        await pause(120);
        response = await win.webContents.executeJavaScript(`(() => {
          const el = document.activeElement;
          const ring = node => {
            const css = node && getComputedStyle(node);
            return css ? { style: css.outlineStyle, width: parseFloat(css.outlineWidth), color: css.outlineColor } : null;
          };
          return {
            focused: el?.dataset?.testid ?? null,
            focusVisible: !!el?.matches(":focus-visible"),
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

app.once("browser-window-created", (_, win) =>
  win.webContents.once("did-finish-load", () =>
    drive().catch(err => {
      console.error(err);
      app.exit(1);
    }),
  ),
);
import("../dist/main.mjs").catch(err => {
  console.error(err);
  app.exit(1);
});
