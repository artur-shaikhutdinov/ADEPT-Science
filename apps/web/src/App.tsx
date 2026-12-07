import React from "react";
import type {
  ApprovalDecision,
  ClientOutboxEntry,
  ComparisonReport,
  Decision,
  GraphSnapshot,
  HarnessModelsResult,
  HarnessProfile,
  InboxItem,
  PermissionMode,
  Receipt,
  WorkspaceDiffResult,
  WorkspaceFileEntry,
  WorkspaceGitStatus,
} from "../../../packages/contracts/src/index.ts";
import { resolveBootstrap, type BootstrapConfig } from "./bootstrap.ts";
import { translate, type Locale } from "./i18n/index.ts";
import { clearOutboxEntry, listOutboxEntries, saveOutboxEntry } from "./store/outbox.ts";
import { ClientRpcError, WsTransportClient, type ConnectionState } from "./transport/client.ts";
import { BottomDrawer, type DrawerTab } from "./components/BottomDrawer.tsx";
import { stripAnsi, type TerminalChunk } from "./components/TerminalPane.tsx";
import { CenterStage, type WorkbenchItem } from "./components/CenterStage.tsx";
import type { ReasoningEffort, SpeedMode } from "./components/ModelPicker.tsx";
import { CommandPalette, type PaletteAction } from "./components/CommandPalette.tsx";
import { LeftRail, type ProjectSummaryItem } from "./components/LeftRail.tsx";
import { RightInspector, type InspectorTab } from "./components/RightInspector.tsx";
import { TopBar } from "./components/TopBar.tsx";

const TERMINAL_CONFLICT_CODES = new Set([
  "REVIEW_CONFLICT",
  "CANDIDATE_INELIGIBLE",
  "REQUEST_ID_REUSED",
  "INVALID_REQUEST",
  "PROJECT_MISMATCH",
]);

function readSaved<T extends string>(key: string, fallback: T): T {
  try {
    const v = window.localStorage.getItem(key);
    return (v as T) || fallback;
  } catch {
    return fallback;
  }
}

function formatReceiptNotice(r: Receipt): string {
  return `${r.candidate} ${r.decision.toLowerCase()} by ${r.actor ?? "unknown"} · event ${r.seq}`;
}

export function App() {
  const [locale, setLocaleState] = React.useState<Locale>(() => readSaved("adept.locale", "en"));
  const [agentLang, setAgentLangState] = React.useState<Locale>(() => readSaved("adept.agentLang", "en"));
  const [manuscriptLang, setManuscriptLangState] = React.useState<Locale>(() =>
    readSaved("adept.manuscriptLang", "en"),
  );
  const [theme, setThemeState] = React.useState<"dark" | "light">(() => readSaved("adept.theme", "dark"));

  const [connection, setConnection] = React.useState<ConnectionState>("connecting");
  const [connectionError, setConnectionError] = React.useState("");
  const [alert, setAlert] = React.useState("");
  const [notice, setNotice] = React.useState("");
  const [busy, setBusy] = React.useState(false);

  const [projects, setProjects] = React.useState<ProjectSummaryItem[]>([]);
  const [activeProjectId, setActiveProjectId] = React.useState<string | null>(null);
  const [summary, setSummary] = React.useState<any>(null);
  const [graph, setGraph] = React.useState<GraphSnapshot | null>(null);
  const [comparison, setComparison] = React.useState<ComparisonReport | null>(null);
  const [evidence, setEvidence] = React.useState<any>(null);
  const [notebook, setNotebook] = React.useState<any[]>([]);
  const [inbox, setInbox] = React.useState<InboxItem[]>([]);
  const [outbox, setOutbox] = React.useState<ClientOutboxEntry[]>([]);

  const [harnesses, setHarnesses] = React.useState<HarnessProfile[]>([]);
  const [probeMap, setProbeMap] = React.useState<Record<string, { cliStatus: string; authStatus: string }>>({});
  const [modelsByProfile, setModelsByProfile] = React.useState<Record<string, HarnessModelsResult>>({});
  const [loadingProfileId, setLoadingProfileId] = React.useState<string | null>(null);
  const [selectedHarness, setSelectedHarness] = React.useState("codex");
  const [reviewerHarness, setReviewerHarness] = React.useState("kimi");
  const [modelPin, setModelPin] = React.useState("");
  const [reasoning, setReasoning] = React.useState<ReasoningEffort>(() =>
    readSaved("adept.reasoning", "medium"),
  );
  const [speed, setSpeed] = React.useState<SpeedMode>(() => readSaved("adept.speed", "standard"));
  const [mode, setMode] = React.useState<"plan" | "research" | "build" | "review">("research");
  const [permissionMode, setPermissionMode] = React.useState<PermissionMode>("supervised");
  const [prompt, setPrompt] = React.useState("");
  const [sendingTurn, setSendingTurn] = React.useState(false);
  const [activeSessionId, setActiveSessionId] = React.useState<string | null>(null);
  const [streamItems, setStreamItems] = React.useState<WorkbenchItem[]>([]);

  const [inspectorTab, setInspectorTab] = React.useState<InspectorTab>("evidence");
  const [filter, setFilter] = React.useState("");
  const [reasons, setReasons] = React.useState<Record<string, string>>({});
  const [workspaceFiles, setWorkspaceFiles] = React.useState<WorkspaceFileEntry[]>([]);
  const [selectedFile, setSelectedFile] = React.useState<{ path: string; content: string; digest: string } | null>(
    null,
  );
  const [gitStatus, setGitStatus] = React.useState<WorkspaceGitStatus | null>(null);
  const [diffResult, setDiffResult] = React.useState<WorkspaceDiffResult | null>(null);

  const [drawerOpen, setDrawerOpen] = React.useState(false);
  const [drawerTab, setDrawerTab] = React.useState<DrawerTab>("terminal");
  const [terminalId, setTerminalId] = React.useState<string | null>(null);
  const [terminalOutput, setTerminalOutput] = React.useState("");
  const [terminalChunks, setTerminalChunks] = React.useState<TerminalChunk[]>([]);
  const [streamOutput, setStreamOutput] = React.useState("");
  const [wireRecords, setWireRecords] = React.useState<any[]>([]);
  const [logState, setLogState] = React.useState<{ count: number; tail: string[]; job: any }>({
    count: 0,
    tail: [],
    job: null,
  });
  const [paletteOpen, setPaletteOpen] = React.useState(false);

  const clientRef = React.useRef<WsTransportClient | null>(null);
  const bootstrapRef = React.useRef<BootstrapConfig | null>(null);
  const activeProjectRef = React.useRef<string | null>(null);
  const seqByProjectRef = React.useRef<Map<string, number>>(new Map());
  const sendingReviewRef = React.useRef(false);
  const pendingTurnCardIdRef = React.useRef<string | null>(null);
  const pendingTurnStartRef = React.useRef<number>(0);
  const harnessesRef = React.useRef<HarnessProfile[]>([]);
  harnessesRef.current = harnesses;

  const t = React.useCallback(
    (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) => translate(locale, k, v),
    [locale],
  );

  React.useEffect(() => {
    document.documentElement.dataset.theme = theme;
    void window.adeptDesktop?.setTitleBarTheme?.(theme);
    try {
      window.localStorage.setItem("adept.theme", theme);
    } catch {}
  }, [theme]);

  const setLocale = React.useCallback((loc: Locale) => {
    setLocaleState(loc);
    clientRef.current?.setLocale(loc);
    try {
      window.localStorage.setItem("adept.locale", loc);
    } catch {}
  }, []);

  const setAgentLang = (loc: Locale) => {
    setAgentLangState(loc);
    try {
      window.localStorage.setItem("adept.agentLang", loc);
    } catch {}
  };

  const setManuscriptLang = (loc: Locale) => {
    setManuscriptLangState(loc);
    try {
      window.localStorage.setItem("adept.manuscriptLang", loc);
    } catch {}
  };

  const reconcileOutbox = React.useCallback(async (projectId: string) => {
    const client = clientRef.current;
    if (!client || sendingReviewRef.current) return;
    const saved = await listOutboxEntries(projectId);
    const remaining: ClientOutboxEntry[] = [];
    for (const item of saved) {
      try {
        const receipt = await client.request<Receipt | null>(
          "journal.receipt",
          { requestId: item.requestId },
          { projectId },
        );
        if (receipt) {
          await clearOutboxEntry(projectId, item.requestId);
          setAlert("");
          setNotice(formatReceiptNotice(receipt));
        } else {
          remaining.push(item);
        }
      } catch {
        remaining.push(item);
      }
    }
    setOutbox(remaining);
  }, []);

  const refreshProjectState = React.useCallback(async (projectId: string) => {
    const client = clientRef.current;
    if (!client) return;
    const [sum, gSnap, projList] = await Promise.all([
      client.request("project.inspect", {}, { projectId }),
      client.request<GraphSnapshot>("graph.snapshot", {}, { projectId }),
      client.request<{ projects: ProjectSummaryItem[] }>("host.projects.list"),
    ]);
    setSummary(sum);
    setGraph(gSnap);
    setProjects(projList.projects ?? []);
    seqByProjectRef.current.set(projectId, sum.sequence ?? 0);

    const ids: string[] = (sum.attempts ?? []).map((a: any) => a.id);
    if (ids.includes("R1") && ids.includes("R2")) {
      try {
        const cmp = await client.request<ComparisonReport>(
          "graph.compare",
          { leftId: "R1", rightId: "R2" },
          { projectId },
        );
        setComparison(cmp);
      } catch {
        setComparison(null);
      }
    } else {
      setComparison(null);
    }
  }, []);

  const refreshWorkspace = React.useCallback(async (projectId?: string) => {
    const pid = projectId ?? activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      const [filesRes, gitRes, diffRes] = await Promise.all([
        client.request<{ files: WorkspaceFileEntry[] }>("workspace.files.list", {}, { projectId: pid }),
        client.request<WorkspaceGitStatus>("workspace.git.status", {}, { projectId: pid }),
        client.request<WorkspaceDiffResult>("workspace.diff.turn", {}, { projectId: pid }),
      ]);
      setWorkspaceFiles(filesRes.files ?? []);
      setGitStatus(gitRes);
      setDiffResult(diffRes);
    } catch {}
  }, []);

  const subscribeToProject = React.useCallback(
    async (projectId: string) => {
      const client = clientRef.current;
      if (!client) return;
      activeProjectRef.current = projectId;
      setActiveProjectId(projectId);
      const after = seqByProjectRef.current.get(projectId) ?? 0;
      const sub = await client.request(
        "journal.subscribe",
        { afterSequence: after, includeSnapshot: true },
        { projectId },
      );
      if (sub.snapshot) {
        setSummary(sub.snapshot);
        seqByProjectRef.current.set(projectId, sub.snapshot.sequence ?? sub.sequence ?? after);
      }
      await Promise.all([
        client.request("harness.events.subscribe", {}, { projectId }).catch(() => {}),
        client.request("harness.wire.subscribe", {}, { projectId }).catch(() => {}),
        client.request("terminal.subscribe", {}, { projectId }).catch(() => {}),
        refreshProjectState(projectId),
        reconcileOutbox(projectId),
      ]);
    },
    [reconcileOutbox, refreshProjectState],
  );

  // Global keyboard shortcuts (Ctrl+K, Ctrl+J)
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(v => !v);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "j") {
        e.preventDefault();
        setDrawerOpen(v => !v);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // Main WebSocket connection & subscriptions
  React.useEffect(() => {
    let mounted = true;

    async function init() {
      try {
        const cfg = await resolveBootstrap();
        bootstrapRef.current = cfg;
        if (cfg.clientKind === "desktop" && cfg.platform) {
          document.documentElement.dataset.desktop = cfg.platform;
        }
        void window.adeptDesktop?.setTitleBarTheme?.(theme);
        const client = new WsTransportClient({
          wsUrl: cfg.wsUrl,
          token: cfg.token,
          clientKind: cfg.clientKind,
          locale,
        });
        clientRef.current = client;

        client.onStatus((st, reason) => {
          if (!mounted) return;
          setConnection(st);
          setConnectionError(st === "connected" ? "" : reason || "");
        });

        client.onEvent(ev => {
          if (!mounted) return;
          const payload = ev.payload as any;
          if (ev.topic === "host.inbox") {
            setInbox(payload?.items ?? []);
          } else if (ev.topic === "journal.event") {
            const pid = activeProjectRef.current;
            if (pid && payload?.projectId === pid) {
              seqByProjectRef.current.set(pid, ev.seq ?? payload.seq ?? 0);
              void refreshProjectState(pid);
              void reconcileOutbox(pid);
            }
          } else if (ev.topic === "harness.event") {
            const p = payload;
            if (p?.type === "text.delta" && typeof p.text === "string") {
              setStreamItems(prev => {
                const pendingId = pendingTurnCardIdRef.current;
                const targetIdx = pendingId
                  ? prev.findIndex(x => x.id === pendingId)
                  : prev.findIndex(x => x.id === `turn-${p.turnId}`);
                if (targetIdx >= 0) {
                  const copy = [...prev];
                  copy[targetIdx] = {
                    ...copy[targetIdx],
                    body: copy[targetIdx].body + p.text,
                    status: "streaming",
                  };
                  return copy;
                }
                const profileName =
                  harnessesRef.current.find(h => h.id === p.profileId)?.name ?? p.profileId ?? "Assistant";
                return [
                  ...prev,
                  {
                    id: `turn-${p.turnId}`,
                    kind: "assistant",
                    title: profileName,
                    body: p.text,
                    status: "streaming",
                    startedAt: Date.now(),
                  },
                ];
              });
            }
          } else if (ev.topic === "harness.wire") {
            setWireRecords(prev => [...prev.slice(-150), payload]);
          } else if (ev.topic === "terminal.data") {
            const raw = String(payload?.data ?? "");
            const gen = Number(payload?.ptyGeneration ?? 1);
            const seq = Number(payload?.seq ?? 0);
            if (raw) {
              setTerminalChunks(prev => [...prev.slice(-800), { seq, data: raw, ptyGeneration: gen }]);
              setTerminalOutput(prev => (prev + stripAnsi(raw)).slice(-128000));
            }
          } else if (ev.topic === "stream.chunk") {
            const text = String(payload?.text ?? "");
            if (text) {
              setStreamOutput(prev => (prev + text).slice(-128000));
            }
          }
        });

        const syncAfterConnect = async () => {
          const [inboxSub, catalog, nb] = await Promise.all([
            client.request<{ items: InboxItem[] }>("host.inbox.subscribe"),
            client.request<{ profiles: HarnessProfile[] }>("harness.catalog.list"),
            client.request("project.notebook").catch(() => []),
          ]);
          if (!mounted) return;
          setInbox(inboxSub.items ?? []);
          const profs = catalog.profiles ?? [];
          setHarnesses(profs);
          if (profs.length > 0 && !profs.some(p => p.id === selectedHarness)) {
            setSelectedHarness(profs[0].id);
          }
          if (profs.length > 1 && !profs.some(p => p.id === reviewerHarness)) {
            setReviewerHarness(profs[1].id);
          }
          setNotebook(nb ?? []);

          let targetProjectId = activeProjectRef.current;
          if (!targetProjectId && cfg.initialProject) {
            const opened = await client.request("host.projects.open", { root: cfg.initialProject });
            targetProjectId = opened.projectId;
          }
          if (!targetProjectId) {
            const list = await client.request<{ projects: ProjectSummaryItem[] }>("host.projects.list");
            setProjects(list.projects ?? []);
            targetProjectId = list.projects?.[0]?.projectId ?? null;
          }
          if (targetProjectId) {
            await subscribeToProject(targetProjectId);
          }
        };

        client.onReconnect(() => {
          void syncAfterConnect();
        });

        await client.connect();
        if (!mounted) return;
        await syncAfterConnect();
      } catch (err) {
        if (!mounted) return;
        setConnection("reconnecting");
        setConnectionError((err as Error).message);
      }
    }

    void init();
    return () => {
      mounted = false;
      clientRef.current?.close();
    };
  }, []);

  const submitReview = async (entry: ClientOutboxEntry, isRetry = false) => {
    const client = clientRef.current;
    if (!client || sendingReviewRef.current) return;
    sendingReviewRef.current = true;
    setBusy(true);
    setAlert("");
    setNotice("");
    try {
      if (!isRetry) {
        await saveOutboxEntry(entry);
        setOutbox(await listOutboxEntries(entry.projectId));
      }
      const receipt = await client.request<Receipt>(
        "review.submit",
        {
          projectId: entry.projectId,
          bindingId: entry.bindingId,
          candidate: entry.candidate,
          decision: entry.decision,
          requestId: entry.requestId,
          expectedAccepted: entry.expectedAccepted,
          expectedTarget: entry.expectedTarget,
          ...(entry.reason ? { reason: entry.reason } : {}),
        },
        { projectId: entry.projectId, requestId: entry.requestId },
      );
      await clearOutboxEntry(entry.projectId, entry.requestId);
      setOutbox(await listOutboxEntries(entry.projectId));
      setNotice(formatReceiptNotice(receipt));
      await refreshProjectState(entry.projectId);
    } catch (err) {
      const code = err instanceof ClientRpcError ? err.failure.code : "TRANSPORT_ERROR";
      if (TERMINAL_CONFLICT_CODES.has(code)) {
        await clearOutboxEntry(entry.projectId, entry.requestId);
        setOutbox(await listOutboxEntries(entry.projectId));
        const winning = err instanceof ClientRpcError ? (err.failure.details as any)?.review : null;
        setAlert(
          `${code} · ${(err as Error).message}${winning?.decision ? " · " + formatReceiptNotice(winning) : ""}`,
        );
      } else {
        setAlert(t("notice.reviewStatusCheck", { message: (err as Error).message }));
      }
    } finally {
      sendingReviewRef.current = false;
      setBusy(false);
    }
  };

  const handleDecideReview = (candidate: string, decision: Decision) => {
    if (!summary) return;
    const entry: ClientOutboxEntry = {
      projectId: summary.projectId,
      bindingId: summary.bindingId,
      candidate,
      decision,
      requestId: crypto.randomUUID(),
      expectedAccepted: summary.accepted,
      expectedTarget: summary.target,
      ...(decision === "Rejected" && reasons[candidate] ? { reason: reasons[candidate] } : {}),
      createdAt: new Date().toISOString(),
    };
    void submitReview(entry, false);
  };

  const handleRunOscillator = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    setBusy(true);
    setAlert("");
    try {
      await client.request("project.demo", {}, { projectId: pid });
      await refreshProjectState(pid);
      setStreamItems(prev => [
        ...prev,
        {
          id: `osc-${Date.now()}`,
          kind: "assistant",
          title: "Harmonic Oscillator Suite (R1 k=4, R2 k=9, unit-error)",
          body: "Completed R1 (T = π s, accepted/stale), R2 (T = 2π/3 s, pending), and seeded unit-error check.",
          tex: String.raw`T_1 = 2\pi\sqrt{\frac{1}{4}} = \pi\text{ s}, \qquad T_2 = 2\pi\sqrt{\frac{1}{9}} = \frac{2\pi}{3}\text{ s}`,
          attemptRefs: ["R1", "R2", "unit-error"],
        },
      ]);
    } catch (err) {
      setAlert((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleRunChecks = async () => {
    const client = clientRef.current;
    if (!client) return;
    setBusy(true);
    setAlert("");
    try {
      const [cas, units] = await Promise.all([
        client.request("science.cas.verify", { mode: "oscillator", massKg: 1, stiffnessNm: 9 }),
        client.request("science.units.check", { massKg: 1, stiffnessNm: 9, seedUnitError: false }),
      ]);
      setStreamItems(prev => [
        ...prev,
        {
          id: `cas-${Date.now()}`,
          kind: "cas",
          title: t("center.casTitle"),
          passed: Boolean(cas.passed),
          body: `${cas.criterion ?? "SymPy"} · T = ${Number(cas.period ?? 0).toFixed(6)} s`,
          tex: cas.formulaLatex || String.raw`m\ddot{x} + kx = 0 \implies T = 2\pi\sqrt{\frac{m}{k}}`,
        },
        {
          id: `units-${Date.now()}`,
          kind: "units",
          title: t("center.unitsTitle"),
          passed: Boolean(units.passed),
          body: `${units.criterion ?? "Pint SI"} · observed: ${String(units.observed ?? "s")}`,
        },
      ]);
    } catch (err) {
      setAlert((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleCrossReview = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    setBusy(true);
    setAlert("");
    setNotice(t("center.reviewDispatching"));
    try {
      const targetAttempt = (summary?.attempts ?? []).some((a: any) => a.id === "R2")
        ? "R2"
        : summary?.attempts?.[0]?.id;
      if (!targetAttempt) throw new Error("Run oscillator first to generate an attempt to review");
      const dispatched = await client.request(
        "review.dispatch",
        {
          attempt: targetAttempt,
          bindingId: summary?.bindingId ?? "oscillator.period",
          reviewerProfileId: reviewerHarness,
          ...(modelPin ? { reviewerModel: modelPin } : {}),
        },
        { projectId: pid },
      );
      await refreshProjectState(pid);
      setStreamItems(prev => [
        ...prev,
        {
          id: dispatched.reviewId,
          kind: "review",
          title: `${t("center.quickCrossReview")} (${reviewerHarness})`,
          passed: dispatched.verdict === "approve",
          meta: `${dispatched.verdict} · packet ${String(dispatched.evidencePacketDigest || "").slice(0, 10)}`,
          body: dispatched.summary,
          attemptRefs: [targetAttempt],
        },
      ]);
      setNotice("");
      setInspectorTab("graph");
    } catch (err) {
      setNotice("");
      setAlert((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const handleLoadModels = React.useCallback((profileId: string, refresh = false) => {
    const client = clientRef.current;
    if (!client) return;
    setLoadingProfileId(profileId);
    void client
      .request<HarnessModelsResult>(
        "harness.models.list",
        { profileId, refresh },
        activeProjectRef.current ? { projectId: activeProjectRef.current } : undefined,
      )
      .then(res => {
        if (res && res.profileId) {
          setModelsByProfile(prev => ({ ...prev, [res.profileId]: res }));
        }
      })
      .catch(() => {})
      .finally(() => {
        setLoadingProfileId(curr => (curr === profileId ? null : curr));
      });
  }, []);

  const handleSendTurn = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client || !prompt.trim()) return;
    const userText = prompt.trim();
    const profileDisplayName = harnesses.find(h => h.id === selectedHarness)?.name ?? selectedHarness;
    const activeTitle = modelPin ? `${profileDisplayName} · ${modelPin}` : profileDisplayName;
    const startedAt = Date.now();
    const pendingId = `pending-${startedAt}-${Math.random().toString(36).slice(2, 6)}`;
    pendingTurnCardIdRef.current = pendingId;
    pendingTurnStartRef.current = startedAt;

    setPrompt("");
    setSendingTurn(true);
    setAlert("");
    setStreamItems(prev => [
      ...prev,
      {
        id: `user-${startedAt}`,
        kind: "user",
        title: `${mode.toUpperCase()} · ${profileDisplayName} (${permissionMode})`,
        body: userText,
      },
      {
        id: pendingId,
        kind: "assistant",
        title: activeTitle,
        body: "",
        status: "thinking",
        startedAt,
      },
    ]);
    try {
      let sid = activeSessionId;
      if (!sid) {
        const started = await client.request(
          "harness.session.start",
          {
            profileId: selectedHarness,
            model: modelPin || null,
            permissionMode,
            allowUnverifiedAuth: true,
          },
          { projectId: pid },
        );
        sid = started.sessionId;
        setActiveSessionId(sid);
      }
      const turn = await client.request(
        "harness.turn.send",
        {
          sessionId: sid,
          prompt: userText,
          agentLang,
          manuscriptLang,
          ...(modelPin ? { pinnedModel: modelPin } : {}),
          awaitCompletion: true,
        },
        { projectId: pid },
      );
      const elapsedMs = Date.now() - startedAt;
      const finalStatus: WorkbenchItem["status"] =
        turn?.outcome === "cancelled"
          ? "cancelled"
          : turn?.outcome === "failed" || turn?.outcome === "stop_unconfirmed"
            ? "error"
            : "done";
      setStreamItems(prev => {
        const idx = prev.findIndex(x => x.id === pendingId);
        if (idx >= 0) {
          const copy = [...prev];
          const existing = copy[idx];
          copy[idx] = {
            ...existing,
            body: existing.body || turn?.text || (turn?.error ? `[${turn.error}]` : ""),
            status: finalStatus,
            elapsedMs,
          };
          return copy;
        }
        return [
          ...prev,
          {
            id: `turn-${turn?.turnId ?? startedAt}`,
            kind: "assistant",
            title: activeTitle,
            body: turn?.text || (turn?.error ? `[${turn.error}]` : ""),
            status: finalStatus,
            elapsedMs,
          },
        ];
      });
      await refreshProjectState(pid);
    } catch (err) {
      const msg = (err as Error).message;
      const elapsedMs = Date.now() - startedAt;
      setAlert(msg);
      setStreamItems(prev => {
        const idx = prev.findIndex(x => x.id === pendingId);
        if (idx < 0) return prev;
        const copy = [...prev];
        copy[idx] = {
          ...copy[idx],
          body: copy[idx].body ? `${copy[idx].body}\n\n[Error: ${msg}]` : msg,
          status: "error",
          elapsedMs,
        };
        return copy;
      });
    } finally {
      pendingTurnCardIdRef.current = null;
      setSendingTurn(false);
    }
  };

  const handleCancelTurn = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client || !activeSessionId) return;
    try {
      await client.request("harness.turn.cancel", { sessionId: activeSessionId }, { projectId: pid });
    } catch {}
  };

  const handleLoadEvidence = async (attemptId: string) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      const ev = await client.request("graph.evidence.get", { attemptId }, { projectId: pid });
      setEvidence(ev);
      setInspectorTab("evidence");
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleOpenProject = async () => {
    const client = clientRef.current;
    if (!client) return;
    let picked: string | null = null;
    if (window.adeptDesktop?.pickProject) {
      picked = await window.adeptDesktop.pickProject();
    } else {
      picked = window.prompt(t("notice.openProjectPrompt"));
    }
    if (!picked) return;
    try {
      const opened = await client.request("host.projects.open", { root: picked });
      await subscribeToProject(opened.projectId);
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleOpenTerminal = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      const term = await client.request("terminal.open", { cols: 100, rows: 24 }, { projectId: pid });
      setTerminalId(term.terminalId);
      setTerminalChunks([]);
      setTerminalOutput("");
      const sub = await client
        .request("terminal.subscribe", { terminalId: term.terminalId }, { projectId: pid })
        .catch(() => null);
      if (sub?.buffer) {
        const gen = Number(sub.ptyGeneration ?? term.ptyGeneration ?? 1);
        setTerminalChunks([{ seq: Number(sub.seq ?? 0), data: String(sub.buffer), ptyGeneration: gen, isReplay: true }]);
        setTerminalOutput(stripAnsi(String(sub.buffer)).slice(-128000));
      }
      const streamSub = await client
        .request("stream.subscribe", { streamId: `terminal:${term.terminalId}` }, { projectId: pid })
        .catch(() => null);
      if (streamSub?.text) {
        setStreamOutput(stripAnsi(String(streamSub.text)).slice(-128000));
      }
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleCloseTerminal = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client || !terminalId) return;
    try {
      await client.request("terminal.close", { terminalId }, { projectId: pid });
    } catch {}
    setTerminalId(null);
    setTerminalChunks([]);
  };

  const handleSendTerminal = async (data: string) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client || !terminalId) return;
    try {
      await client.request("terminal.input", { terminalId, data }, { projectId: pid });
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleResizeTerminal = React.useCallback((cols: number, rows: number) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client || !terminalId) return;
    void client.request("terminal.resize", { terminalId, cols, rows }, { projectId: pid }).catch(() => {});
  }, [terminalId]);

  const handleVerifyStore = async () => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      const res = await client.request("journal.verify", {}, { projectId: pid });
      setNotice(t("notice.storeVerified", { objects: res.objectsVerified, seq: res.sequence }));
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const handleDecideObjection = async (
    reviewId: string,
    objectionId: string,
    status: "addressed" | "waived" | "rejected",
  ) => {
    const pid = activeProjectRef.current;
    const client = clientRef.current;
    if (!pid || !client) return;
    try {
      await client.request(
        "review.objection.decide",
        { reviewId, objectionId, status, reason: `Decided as ${status} in UI` },
        { projectId: pid },
      );
      await refreshProjectState(pid);
    } catch (err) {
      setAlert((err as Error).message);
    }
  };

  const paletteActions: PaletteAction[] = [
    { id: "lang-en", label: t("palette.switchEn"), hint: "EN", run: () => setLocale("en") },
    { id: "lang-ru", label: t("palette.switchRu"), hint: "RU", run: () => setLocale("ru") },
    {
      id: "toggle-theme",
      label: t("palette.toggleTheme"),
      hint: theme,
      run: () => setThemeState(th => (th === "dark" ? "light" : "dark")),
    },
    {
      id: "toggle-drawer",
      label: t("palette.toggleDrawer"),
      hint: "Ctrl+J",
      run: () => setDrawerOpen(v => !v),
    },
    { id: "run-osc", label: t("center.quickOscillator"), run: () => void handleRunOscillator() },
    { id: "run-checks", label: t("center.quickChecks"), run: () => void handleRunChecks() },
    { id: "tab-diff", label: t("inspector.tabDiff"), run: () => { setInspectorTab("diff"); void refreshWorkspace(); } },
    { id: "tab-graph", label: t("inspector.tabGraph"), run: () => setInspectorTab("graph") },
    ...projects.map(p => ({
      id: `proj-${p.projectId}`,
      label: `${t("rail.projects")}: ${p.root}`,
      hint: `seq ${p.sequence}`,
      run: () => void subscribeToProject(p.projectId),
    })),
  ];

  const activeProject = projects.find(p => p.projectId === activeProjectId);
  const projectLabel = activeProject
    ? activeProject.root.replace(/\\/g, "/").split("/").filter(Boolean).at(-1) || activeProject.root
    : "";

  return (
    <div className="shell">
      <TopBar
        locale={locale}
        theme={theme}
        connection={connection}
        projectName={projectLabel}
        sequence={summary?.sequence ?? null}
        busy={busy}
        onSetLocale={setLocale}
        onToggleTheme={() => setThemeState(th => (th === "dark" ? "light" : "dark"))}
        onOpenPalette={() => setPaletteOpen(true)}
        onRunOscillator={() => void handleRunOscillator()}
        onVerifyStore={() => void handleVerifyStore()}
      />

      {alert && (
        <div role="alert" className="banner alert" style={{ margin: "6px 12px 0" }}>
          <span>{alert}</span>
          <button className="ghost" onClick={() => setAlert("")}>
            ×
          </button>
        </div>
      )}
      {connectionError && (
        <div role="status" className="banner warn" style={{ margin: "6px 12px 0" }}>
          Reconnecting · {connectionError}
        </div>
      )}
      {notice && (
        <div role="status" className="banner status" style={{ margin: "6px 12px 0" }}>
          <span>{notice}</span>
          <button className="ghost" onClick={() => setNotice("")}>
            ×
          </button>
        </div>
      )}

      <div className="workspace-grid">
        <LeftRail
          locale={locale}
          agentLang={agentLang}
          manuscriptLang={manuscriptLang}
          projects={projects}
          activeProjectId={activeProjectId}
          inbox={inbox}
          harnesses={harnesses}
          probeMap={probeMap}
          onSelectProject={pid => void subscribeToProject(pid)}
          onOpenProject={() => void handleOpenProject()}
          onDecideApproval={(pid, approvalId, decision: ApprovalDecision) => {
            void clientRef.current
              ?.request("harness.approval.decide", { approvalId, decision }, { projectId: pid })
              .catch(err => setAlert((err as Error).message));
          }}
          onInspectInboxItem={item => {
            if (item.projectId !== activeProjectId) {
              void subscribeToProject(item.projectId);
            }
            setInspectorTab(item.kind === "objection" ? "graph" : "evidence");
          }}
          onProbeHarnesses={() => {
            void clientRef.current
              ?.request<{ results: any[] }>("harness.profile.probe", { checkVersion: false })
              .then(res => {
                const map: Record<string, { cliStatus: string; authStatus: string }> = {};
                for (const r of res.results ?? []) {
                  map[r.profileId] = { cliStatus: r.cliStatus, authStatus: r.authStatus };
                }
                setProbeMap(map);
              })
              .catch(() => {});
          }}
          onSetAgentLang={setAgentLang}
          onSetManuscriptLang={setManuscriptLang}
        />

        <CenterStage
          locale={locale}
          harnesses={harnesses}
          probeMap={probeMap}
          modelsByProfile={modelsByProfile}
          loadingProfileId={loadingProfileId}
          selectedHarness={selectedHarness}
          reviewerHarness={reviewerHarness}
          modelPin={modelPin}
          reasoning={reasoning}
          speed={speed}
          mode={mode}
          permissionMode={permissionMode}
          prompt={prompt}
          sendingTurn={sendingTurn}
          busy={busy}
          connected={connection === "connected"}
          items={streamItems}
          onLoadModels={handleLoadModels}
          onSelectModel={(harnessId, pin) => {
            setSelectedHarness(harnessId);
            setModelPin(pin);
            setActiveSessionId(null);
          }}
          onSelectReviewerHarness={setReviewerHarness}
          onChangeReasoning={r => {
            setReasoning(r);
            try {
              window.localStorage.setItem("adept.reasoning", r);
            } catch {}
          }}
          onChangeSpeed={s => {
            setSpeed(s);
            try {
              window.localStorage.setItem("adept.speed", s);
            } catch {}
          }}
          onChangeMode={setMode}
          onChangePermissionMode={p => {
            setPermissionMode(p);
            setActiveSessionId(null);
          }}
          onChangePrompt={setPrompt}
          onSendTurn={() => void handleSendTurn()}
          onCancelTurn={() => void handleCancelTurn()}
          onQuickOscillator={() => void handleRunOscillator()}
          onQuickChecks={() => void handleRunChecks()}
          onQuickCrossReview={() => void handleCrossReview()}
          onOpenEvidence={id => void handleLoadEvidence(id)}
        />

        <RightInspector
          locale={locale}
          tab={inspectorTab}
          onSelectTab={setInspectorTab}
          summary={summary}
          graph={graph}
          comparison={comparison}
          evidence={evidence}
          filter={filter}
          onChangeFilter={setFilter}
          reasons={reasons}
          onChangeReason={(id, val) => setReasons(prev => ({ ...prev, [id]: val }))}
          busy={busy}
          connected={connection === "connected"}
          outbox={outbox}
          onDecideReview={handleDecideReview}
          onRetryOutbox={entry => void submitReview(entry, true)}
          onLoadEvidence={id => void handleLoadEvidence(id)}
          onDecideObjection={(revId, objId, status) => void handleDecideObjection(revId, objId, status)}
          workspaceFiles={workspaceFiles}
          selectedFile={selectedFile}
          onReadFile={rel => {
            const pid = activeProjectRef.current;
            if (!pid) return;
            void clientRef.current
              ?.request("workspace.files.read", { path: rel }, { projectId: pid })
              .then(setSelectedFile)
              .catch(err => setAlert((err as Error).message));
          }}
          gitStatus={gitStatus}
          diffResult={diffResult}
          notebook={notebook}
          onRefreshWorkspace={() => void refreshWorkspace()}
        />
      </div>

      <BottomDrawer
        locale={locale}
        theme={theme}
        open={drawerOpen}
        tab={drawerTab}
        onToggleOpen={() => setDrawerOpen(v => !v)}
        onSelectTab={setDrawerTab}
        terminalId={terminalId}
        terminalChunks={terminalChunks}
        terminalOutput={terminalOutput}
        onOpenTerminal={() => void handleOpenTerminal()}
        onCloseTerminal={() => void handleCloseTerminal()}
        onSendTerminal={cmd => void handleSendTerminal(cmd)}
        onResizeTerminal={handleResizeTerminal}
        wireRecords={wireRecords}
        streamOutput={streamOutput}
        logState={logState}
        showBenchControls={Boolean(bootstrapRef.current?.probeMode)}
        onRunLoad={() => {
          const pid = activeProjectRef.current;
          if (!pid) return;
          void clientRef.current?.request("jobs.load", { count: 100000, delay: 10 }, { projectId: pid });
        }}
        onCancelLoad={() => {
          const pid = activeProjectRef.current;
          if (!pid || !logState.job?.id) return;
          void clientRef.current?.request("jobs.cancel", { jobId: logState.job.id }, { projectId: pid });
        }}
      />

      <CommandPalette
        locale={locale}
        open={paletteOpen}
        actions={paletteActions}
        onClose={() => setPaletteOpen(false)}
      />
    </div>
  );
}
