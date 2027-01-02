import { ScopeEditor } from "./ScopeEditor.tsx";
import { graphRoots, graphScope, withProjectNames, type GraphMode, type GraphView } from "../lib/graphScope.ts";
import { previewImpact } from "../../../../packages/domain/src/impact.ts";
import { graphSvg } from "../lib/graphSvg.ts";
import { formatProjectDisplayName } from "../lib/projectDisplay.ts";
import { useProjectList } from "../store/projectList.ts";
import React from "react";
import {
  Background,
  MarkerType,
  Position,
  Controls,
  ReactFlow,
  type Edge,
  type Node,
  type ReactFlowInstance,
} from "@xyflow/react";
import { Maximize2, Minimize2, ScanSearch } from "lucide-react";
import type { GraphSnapshot } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale, type MessageKey } from "../i18n/index.ts";
import { useTranslate } from "../hooks/useTranslate.ts";
import { errorText } from "../lib/errorText.ts";
import type { Params } from "../lib/dispatcher.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";
import type { GraphViewportState } from "../lib/scientificSelection.ts";

export type GraphDepth = 1 | 2 | 3 | "all";

type Props = {
  locale: Locale;
  graph: GraphSnapshot | null;
  selectedAttemptId?: string | null;
  savedViewport?: GraphViewportState;
  onViewportChange?: (vp: GraphViewportState) => void;
  view?: GraphView;
  onView?: (view: GraphView) => void;
  depth?: GraphDepth;
  onChangeDepth?: (d: GraphDepth) => void;
  fullscreen?: boolean;
  onChangeFullscreen?: (fs: boolean) => void;
  focusedNodeId?: string | null;
  onChangeFocusedNodeId?: (id: string | null) => void;
  onScope?: (params: Params<"graph.scope.update">) => Promise<unknown>;
  onBranch?: (
    method: "graph.branch.create" | "graph.deadEnd.record",
    params: Params<"graph.branch.create">,
  ) => Promise<unknown>;
  onSelectAttempt: (attemptId: string) => void;
};

const FRESHNESS: [string, MessageKey][] = [
  ["all", "graph.freshAll"],
  ["current", "graph.freshCurrent"],
  ["stale", "graph.freshStale"],
  ["unknown", "graph.freshUnknown"],
];

function localizeNodeKind(locale: Locale, kind: string): string {
  const map: Record<string, MessageKey> = {
    project: "graph.kindProject",
    binding: "graph.kindBinding",
    attempt: "graph.kindAttempt",
    artifact: "graph.kindArtifact",
    check: "graph.kindCheck",
    review: "graph.kindReview",
    objection: "graph.kindObjection",
  };
  // Scientific node kinds (UX-10): moved from an inline RU map to the catalog.
  const scientific: Record<string, MessageKey> = {
    question: "graph.kindQuestion",
    hypothesis: "graph.kindHypothesis",
    evidence: "graph.kindEvidence",
    claim: "graph.kindClaim",
    experiment: "graph.kindExperiment",
    derivation: "graph.kindDerivation",
    run: "graph.kindRun",
    citation: "graph.kindCitation",
    manuscript_fragment: "graph.kindManuscriptFragment",
    publication: "graph.kindPublication",
    dataset: "graph.kindDataset",
    dead_end: "graph.kindDeadEnd",
  };
  const key = map[kind] ?? scientific[kind];
  return key ? translate(locale, key) : kind;
}

const COLUMN_BY_KIND: Record<string, number> = {
  project: 0,
  question: 0,
  hypothesis: 1,
  evidence: 4,
  claim: 5,
  experiment: 2,
  derivation: 3,
  run: 2,
  citation: 4,
  manuscript_fragment: 6,
  publication: 7,
  dataset: 1,
  dead_end: 2,

  binding: 1,
  attempt: 2,
  artifact: 3,
  check: 4,
  review: 4,
  objection: 5,
};

const COLOR_BY_KIND: Record<string, string> = {
  project: "#475569",
  question: "#0284c7",
  hypothesis: "#8b5cf6",
  evidence: "#22c55e",
  claim: "#0d9488",
  experiment: "#0369a1",
  derivation: "#a855f7",
  run: "#6264cf",
  citation: "#ca8a04",
  manuscript_fragment: "#2563eb",
  publication: "#059669",
  dataset: "#0891b2",
  dead_end: "#e11d48",
  binding: "#3b82f6",
  attempt: "#6366f1",
  artifact: "#0ea5e9",
  check: "#10b981",
  review: "#a855f7",
  objection: "#f59e0b",
};

function collectSubgraphIds(graph: GraphSnapshot, anchorNodeId: string | null, depth: GraphDepth): Set<string> {
  if (depth === "all" || !anchorNodeId || !graph.nodes.some(n => n.id === anchorNodeId)) {
    return new Set(graph.nodes.map(n => n.id));
  }
  const adj = new Map<string, string[]>();
  for (const e of graph.edges) {
    const a = adj.get(e.from) ?? [];
    a.push(e.to);
    adj.set(e.from, a);
    const b = adj.get(e.to) ?? [];
    b.push(e.from);
    adj.set(e.to, b);
  }
  const visited = new Set<string>([anchorNodeId]);
  let frontier: string[] = [anchorNodeId];
  for (let step = 0; step < depth && frontier.length > 0; step++) {
    const next: string[] = [];
    for (const cur of frontier) {
      for (const nb of adj.get(cur) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          next.push(nb);
        }
      }
    }
    frontier = next;
  }
  return visited;
}

export function ProvenanceGraph(props: Props) {
  const { locale, graph: stored, selectedAttemptId, savedViewport, onViewportChange, onSelectAttempt } = props;
  const t = useTranslate(locale);
  const projects = useProjectList(s => s.projects);
  const graph = React.useMemo(() => {
    const nameOf = (projectId: string) => {
      const project = projects.find(p => p.projectId === projectId);
      return project && formatProjectDisplayName(t, project.root, projects);
    };
    return stored && withProjectNames(stored, nameOf);
  }, [stored, projects, locale, t]);

  const [localDepth, setLocalDepth] = React.useState<GraphDepth>(2);
  const [localFullscreen, setLocalFullscreen] = React.useState(false);
  const [search, find] = React.useState("");
  const [fresh, filter] = React.useState("all");
  const [reason, explain] = React.useState(""),
    [title, name] = React.useState(""),
    [message, notify] = React.useState("");
  const [kindFilter, setKindFilter] = React.useState<string>("all");
  const [localFocusedNodeId, setLocalFocusedNodeId] = React.useState<string | null>(null);
  const rfRef = React.useRef<ReactFlowInstance | null>(null);

  const depth = props.depth ?? localDepth;
  const setDepth = (next: GraphDepth | ((prev: GraphDepth) => GraphDepth)) => {
    const val = typeof next === "function" ? next(depth) : next;
    setLocalDepth(val);
    props.onChangeDepth?.(val);
  };
  const fullscreen = props.fullscreen ?? localFullscreen;
  const setFullscreen = (next: boolean | ((prev: boolean) => boolean)) => {
    const val = typeof next === "function" ? next(fullscreen) : next;
    setLocalFullscreen(val);
    props.onChangeFullscreen?.(val);
  };
  const focusedNodeId = props.focusedNodeId !== undefined ? props.focusedNodeId : localFocusedNodeId;
  const setFocusedNodeId = (id: string | null) => {
    setLocalFocusedNodeId(id);
    props.onChangeFocusedNodeId?.(id);
  };

  useLayer({
    id: "provenance-graph-fullscreen",
    active: fullscreen,
    priority: LAYER_PRIORITY.MODAL,
    onEscape: () => setFullscreen(false),
  });

  // Keyboard shortcut 'D' cycles graph depth (1 -> 2 -> 3 -> All) when not typing in an input.
  React.useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (document.activeElement as HTMLElement)?.tagName || "";
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.code === "KeyD") {
        e.preventDefault();
        setDepth(prev => (prev === 1 ? 2 : prev === 2 ? 3 : prev === 3 ? "all" : 1));
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const anchorId = React.useMemo(() => {
    if (!graph) return null;
    if (focusedNodeId && graph.nodes.some(n => n.id === focusedNodeId)) return focusedNodeId;
    if (selectedAttemptId) {
      const exact = `attempt:${selectedAttemptId}`;
      if (graph.nodes.some(n => n.id === exact)) return exact;
    }
    const firstAttempt = graph.nodes.find(n => n.kind === "attempt");
    return firstAttempt?.id ?? graph.nodes[0]?.id ?? null;
  }, [graph, focusedNodeId, selectedAttemptId]);

  const [localView, setLocalView] = React.useState<GraphView>({ mode: "overview" });
  const { mode, rootId } = props.onView ? (props.view ?? { mode: "overview" }) : localView;
  const changeView = props.onView ?? setLocalView;
  const roots = React.useMemo(
    () => (graph && mode !== "overview" && mode !== "impact" ? graphRoots(graph, mode) : []),
    [graph, mode],
  );
  const root = roots.find(n => n.id === rootId) ?? roots.find(n => n.id === anchorId) ?? roots[0];
  const scope = React.useMemo(
    () => (graph && mode !== "overview" && mode !== "impact" ? graphScope(graph, mode, root, depth) : null),
    [graph, mode, root, depth],
  );
  const impact = React.useMemo(
    () =>
      mode === "impact" && graph && anchorId
        ? previewImpact(graph, anchorId).filter(s => depth === "all" || s.depth <= depth)
        : [],
    [graph, anchorId, mode, depth],
  );
  const { nodes, edges } = React.useMemo<{ nodes: Node[]; edges: Edge[] }>(() => {
    if (!graph) return { nodes: [], edges: [] };
    const impactEdges = new Map(
      impact.flatMap(s =>
        [s, ...(s.additional ?? [])].map(link => [link.edgeId, { source: link.parent, target: s.id }] as const),
      ),
    );
    const keptIds =
      mode === "impact" && anchorId
        ? new Set([anchorId, ...impact.map(s => s.id)])
        : (scope?.ids ?? collectSubgraphIds(graph, anchorId, depth));
    const keptNodes = graph.nodes.filter(n => keptIds.has(n.id));

    // Swimlane layout grouped by attempt so full graphs spread evenly across horizontal bands
    // instead of piling checks into a single tall vertical column.
    const attemptNodes = keptNodes.filter(n => n.kind === "attempt");
    const attemptRowStart = new Map<string, number>();
    const attemptBandHeight = new Map<string, number>();

    const childrenByAttempt = new Map<
      string,
      { artifacts: typeof keptNodes; checks: typeof keptNodes; reviews: typeof keptNodes; objections: typeof keptNodes }
    >();
    for (const a of attemptNodes) {
      childrenByAttempt.set(a.id, { artifacts: [], checks: [], reviews: [], objections: [] });
    }
    const orphanByKind = new Map<string, typeof keptNodes>();

    for (const n of keptNodes) {
      if (n.kind === "project" || n.kind === "binding" || n.kind === "attempt") continue;
      const attemptId = String(
        (n.data as Record<string, unknown> | undefined)?.attemptId ??
          (n.data as Record<string, unknown> | undefined)?.targetAttempt ??
          (n.data as Record<string, unknown> | undefined)?.attempt ??
          "",
      );
      const bucket = attemptId ? childrenByAttempt.get(`attempt:${attemptId}`) : undefined;
      if (bucket) {
        if (n.kind === "artifact") bucket.artifacts.push(n);
        else if (n.kind === "check") bucket.checks.push(n);
        else if (n.kind === "review") bucket.reviews.push(n);
        else if (n.kind === "objection") bucket.objections.push(n);
        else bucket.checks.push(n);
      } else {
        const arr = orphanByKind.get(n.kind) ?? [];
        arr.push(n);
        orphanByKind.set(n.kind, arr);
      }
    }

    let cursorY = 20;
    const ROW_H = 66;
    for (const a of attemptNodes) {
      const b = childrenByAttempt.get(a.id)!;
      // Checks laid out in 2 compact columns per attempt band
      const checkRows = Math.max(1, Math.ceil(b.checks.length / 2));
      const revRows = Math.max(1, b.reviews.length, b.objections.length);
      const bandRows = Math.max(1, b.artifacts.length, checkRows, revRows);
      const bandPx = bandRows * ROW_H + 26;
      attemptRowStart.set(a.id, cursorY);
      attemptBandHeight.set(a.id, bandPx);
      cursorY += bandPx;
    }

    const totalHeight = Math.max(cursorY, 160);
    const posById = new Map<string, { x: number; y: number }>();

    const projNodes = keptNodes.filter(n => n.kind === "project");
    projNodes.forEach((n, idx) => {
      posById.set(n.id, { x: 20, y: Math.max(20, totalHeight / 2 - 30) + idx * 72 });
    });
    const bindNodes = keptNodes.filter(n => n.kind === "binding");
    bindNodes.forEach((n, idx) => {
      posById.set(n.id, { x: 230, y: Math.max(20, totalHeight / 2 - 30) + idx * 72 });
    });

    for (const a of attemptNodes) {
      const baseY = attemptRowStart.get(a.id) ?? 20;
      const bandPx = attemptBandHeight.get(a.id) ?? ROW_H;
      const b = childrenByAttempt.get(a.id)!;
      posById.set(a.id, { x: 440, y: baseY + Math.max(0, (bandPx - 64) / 2) });
      b.artifacts.forEach((n, i) => posById.set(n.id, { x: 645, y: baseY + i * ROW_H }));
      b.checks.forEach((n, i) => {
        const subCol = i % 2;
        const subRow = Math.floor(i / 2);
        posById.set(n.id, { x: 855 + subCol * 192, y: baseY + subRow * ROW_H });
      });
      b.reviews.forEach((n, i) => posById.set(n.id, { x: 1245, y: baseY + i * ROW_H }));
      b.objections.forEach((n, i) => posById.set(n.id, { x: 1455, y: baseY + i * ROW_H }));
    }

    let orphanY = cursorY + 20;
    for (const [kind, list] of orphanByKind.entries()) {
      const col = COLUMN_BY_KIND[kind] ?? 3;
      list.forEach((n, i) => {
        posById.set(n.id, { x: 20 + col * 205, y: orphanY + i * ROW_H });
      });
      orphanY += list.length * ROW_H + 16;
    }

    if (mode === "impact" && anchorId) {
      const counts = new Map<number, number>();
      const depths = new Map(impact.map(s => [s.id, s.depth]));
      const rows = new Map<number, number>();
      for (const n of keptNodes) {
        const d = depths.get(n.id) ?? 0;
        counts.set(d, (counts.get(d) ?? 0) + 1);
      }
      const maxRows = Math.max(1, ...counts.values());
      for (const n of keptNodes) {
        const d = depths.get(n.id) ?? 0;
        const row = rows.get(d) ?? 0;
        posById.set(n.id, { x: 20 + d * 220, y: 20 + 86 * (row + (maxRows - counts.get(d)!) / 2) });
        rows.set(d, row + 1);
      }
    }
    const rfNodes: Node[] = keptNodes.map(n => {
      const accent = COLOR_BY_KIND[n.kind] ?? "#64748b";
      const isSelected = n.id === anchorId || (selectedAttemptId && n.id === `attempt:${selectedAttemptId}`);
      const pos = posById.get(n.id) ?? { x: 20, y: 20 };
      return {
        id: n.id,
        position: pos,
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
        domAttributes: { title: n.id },
        data: { label: `${n.label} (${localizeNodeKind(locale, n.kind)})`, kind: n.kind, rawLabel: n.label },
        style: {
          background: isSelected ? "var(--accent-soft)" : "var(--bg-elevated)",
          color: "var(--text-primary)",
          border: isSelected ? `2px solid var(--accent-text)` : `1px solid ${accent}`,
          borderLeft: `4px solid ${accent}`,
          borderRadius: 7,
          fontSize: 12,
          lineHeight: 1.3,
          padding: "6px 9px",
          width: 178,
        },
      };
    });
    const deadEnds = new Set(keptNodes.filter(n => n.kind === "dead_end").map(n => n.id));
    const rfEdges: Edge[] = graph.edges
      .filter(
        e =>
          (!e.withdrawnAt || mode === "history") &&
          keptIds.has(e.from) &&
          keptIds.has(e.to) &&
          (!scope || scope.edgeIds.has(e.id)) &&
          (mode !== "impact" || impactEdges.has(e.id)),
      )
      .map(e => ({
        id: e.id,
        label: e.scope ? e.scope.parameter + " ∈ [" + e.scope.lower + ", " + e.scope.upper + ")" : undefined,
        source: impactEdges.get(e.id)?.source ?? e.from,
        target: impactEdges.get(e.id)?.target ?? e.to,
        markerEnd:
          mode === "impact" || deadEnds.has(e.from) || deadEnds.has(e.to)
            ? { type: MarkerType.ArrowClosed }
            : undefined,
        animated: String(e.kind) === "blocks" || String(e.kind) === "reviewed_by",
        style: {
          stroke: deadEnds.has(e.from) || deadEnds.has(e.to) ? "var(--text-secondary)" : "var(--border-strong)",
          strokeDasharray:
            deadEnds.has(e.from) ||
            deadEnds.has(e.to) ||
            ["branchedFrom", "supersedes", "historicalReference"].includes(e.kind)
              ? "5 4"
              : undefined,
        },
      }));
    return { nodes: rfNodes, edges: rfEdges };
  }, [graph, anchorId, depth, selectedAttemptId, locale, mode, impact, scope]);

  const handleFit = React.useCallback(() => {
    const inst = rfRef.current;
    if (!inst) return;
    requestAnimationFrame(() => {
      void inst.fitView({ padding: 0.18, maxZoom: 1.2, duration: 150 });
    });
  }, []);

  React.useEffect(() => {
    handleFit();
  }, [depth, fullscreen, nodes.length, handleFit, mode, root?.id]);

  if (!stored || !graph || graph.nodes.length === 0) return null;

  const allKinds = [...new Set(graph.nodes.map(n => n.kind))];
  const labels = new Map(graph.nodes.map(n => [n.id, n.label]));
  const anchor = graph.nodes.find(n => n.id === anchorId && (!scope || scope.ids.has(n.id))) ?? root;
  const filteredNodeList = graph.nodes.filter(
    n =>
      (!scope || scope.ids.has(n.id)) &&
      (kindFilter === "all" || n.kind === kindFilter) &&
      (fresh === "all" || n.freshness === fresh) &&
      [n.id, n.label, n.kind, n.status, localizeNodeKind(locale, n.kind)]
        .join(" ")
        .toLowerCase()
        .includes(search.toLowerCase()),
  );
  /** The picture is as shown here. The JSON has the graph as the host has it. */
  const download = (svg = false) => {
    const scoped = scope
      ? {
          projectId: graph.projectId,
          sequence: graph.sequence,
          mode,
          rootId: root?.id,
          depth,
          nodes: stored.nodes.filter(n => scope.ids.has(n.id)),
          edges: graph.edges.filter(e => scope.edgeIds.has(e.id)),
        }
      : stored;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
      new Blob(
        [
          svg
            ? graphSvg(nodes, edges)
            : JSON.stringify(
                mode === "impact"
                  ? { projectId: graph.projectId, sequence: graph.sequence, nodeId: anchorId, depth, affected: impact }
                  : scoped,
                null,
                2,
              ),
        ],
        { type: svg ? "image/svg+xml" : "application/json" },
      ),
    );
    a.download = svg ? "provenance-graph.svg" : mode === "impact" ? "impact.json" : "provenance-graph.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };

  const renderCanvas = (isFull: boolean) => (
    <div className={isFull ? "xyflow-canvas-fullscreen" : "xyflow-canvas"}>
      <ReactFlow
        nodes={nodes}
        edges={edges}
        defaultViewport={savedViewport}
        fitView={!savedViewport}
        fitViewOptions={{ padding: 0.16 }}
        minZoom={0.2}
        maxZoom={2}
        nodesDraggable={false}
        nodesConnectable={false}
        onInit={inst => {
          rfRef.current = inst;
          if (!savedViewport) {
            requestAnimationFrame(() => void inst.fitView({ padding: 0.16 }));
          }
        }}
        onMoveEnd={(_evt, vp) => {
          onViewportChange?.({ x: vp.x, y: vp.y, zoom: vp.zoom });
        }}
        onNodeClick={(_evt, node) => {
          setFocusedNodeId(node.id);
          const d = node.data as { kind?: string; rawLabel?: string };
          if (d.kind === "attempt" && d.rawLabel) {
            onSelectAttempt(d.rawLabel);
          }
        }}
      >
        <Background gap={16} size={1} />
        <Controls showInteractive={false} />
      </ReactFlow>
    </div>
  );

  const controlsBar = (
    <div className="row-between" style={{ marginBottom: 6, flexWrap: "wrap", gap: 6 }}>
      <div className="row" style={{ gap: 4 }}>
        <span className="muted" style={{ fontSize: 11 }}>
          {t("graph.depthLabel")}:
        </span>
        <div className="lang-group" data-testid="graph-depth-controls">
          {([1, 2, 3, "all"] as const).map(d => (
            <button
              key={String(d)}
              type="button"
              className={depth === d ? "active" : ""}
              onClick={() => setDepth(d)}
              data-testid={`graph-depth-${String(d)}`}
            >
              <span>{d === "all" ? t("graph.depthAll") : String(d)}</span>
            </button>
          ))}
        </div>
      </div>
      <div className="row" style={{ gap: 4 }}>
        <button
          type="button"
          className="ghost"
          onClick={handleFit}
          data-testid="graph-fit-btn"
          style={{ fontSize: 11.5, padding: "3px 7px" }}
        >
          <ScanSearch size={12} />
          <span>{t("graph.fitView")}</span>
        </button>
        <button
          type="button"
          className="ghost"
          onClick={() => setFullscreen(v => !v)}
          data-testid="graph-fullscreen-btn"
          style={{ fontSize: 11.5, padding: "3px 7px" }}
        >
          {fullscreen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
          <span>{fullscreen ? t("graph.exitFullscreen") : t("graph.fullscreen")}</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="xyflow-graph-wrap" data-testid="xyflow-provenance-graph">
      <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
        {t("graph.interactiveHint")}
      </div>
      {controlsBar}
      {!fullscreen && renderCanvas(false)}

      {fullscreen && (
        <>
          <div className="palette-backdrop" onClick={() => setFullscreen(false)} />
          <div className="graph-fullscreen-modal" role="dialog" aria-modal="true" data-testid="graph-fullscreen-modal">
            {controlsBar}
            {renderCanvas(true)}
          </div>
        </>
      )}

      <div className="p-actions">
        <input value={search} onChange={e => find(e.target.value)} placeholder={t("graph.searchPlaceholder")} />
        <select aria-label={t("graph.freshness")} value={fresh} onChange={e => filter(e.target.value)}>
          {FRESHNESS.map(([value, key]) => (
            <option value={value} key={value}>
              {t(key)}
            </option>
          ))}
        </select>
        <select
          aria-label={t("graph.modeLabel")}
          data-testid="graph-mode"
          value={mode}
          onChange={e => {
            const next = e.target.value as GraphMode;
            const options = graphRoots(graph, next);
            const selected = options.find(n => n.id === anchorId) ?? options[0];
            changeView({ mode: next, rootId: selected?.id });
            if (selected) setFocusedNodeId(selected.id);
          }}
        >
          <option value="overview">{t("graph.modeOverview")}</option>
          <option value="result">{t("graph.modeResult")}</option>
          <option value="manuscript">{t("graph.modeManuscript")}</option>
          <option value="hypotheses">{t("graph.modeHypotheses")}</option>
          <option value="history">{t("graph.modeHistory")}</option>
          <option value="impact">{t("graph.modeImpact")}</option>
        </select>
        {scope && (
          <select
            data-testid="graph-root"
            style={{ maxWidth: "100%" }}
            disabled={!roots.length}
            aria-label={t("graph.rootLabel")}
            value={root?.id ?? ""}
            onChange={e => {
              changeView({ mode, rootId: e.target.value });
              setFocusedNodeId(e.target.value);
            }}
          >
            {!roots.length && <option value="">{t("graph.noRoots")}</option>}
            {roots.map(n => (
              <option key={n.id} value={n.id}>
                {localizeNodeKind(locale, n.kind)} · {n.label} ·{" "}
                {n.data.revision ? t("common.rev", { rev: String(n.data.revision) }) : n.id}
              </option>
            ))}
          </select>
        )}
        <span className="muted" role="status">
          {t("graph.visibleNodes")} {nodes.length} · {t("graph.visibleEdges")} {edges.length}
        </span>
        <button onClick={() => download()}>↓ JSON</button>
        <button onClick={() => download(true)}>↓ SVG</button>
      </div>
      <ScopeEditor key={graph.projectId} send={props.onScope} locale={locale} graph={graph} focus={setFocusedNodeId} />
      {mode === "impact" && anchor && (
        <details open>
          <summary>
            {t("graph.modeImpact")} · {anchor.label} · {impact.length}
          </summary>
          <ol style={{ overflowWrap: "anywhere" }}>
            {impact.map(s => {
              const parents = [...new Set([s.parent, ...(s.additional ?? []).map(x => x.parent)])];
              return (
                <li key={s.id} title={parents.join(", ") + " → " + s.id}>
                  {parents.map(id => labels.get(id) ?? id).join(", ")} → <strong>{labels.get(s.id) ?? s.id}</strong>
                </li>
              );
            })}
          </ol>
        </details>
      )}
      {anchor && props.onBranch && ["dead_end", "hypothesis"].includes(anchor.kind) && (
        <details key={anchor.id}>
          <summary>
            {anchor.kind === "dead_end" ? t("graph.newBranch") : t("graph.recordDeadEnd")} · {anchor.label}
          </summary>
          <form
            className="p-actions"
            onSubmit={async e => {
              e.preventDefault();
              try {
                await props.onBranch?.(anchor.kind === "dead_end" ? "graph.branch.create" : "graph.deadEnd.record", {
                  from: anchor.id,
                  nodeId: crypto.randomUUID(),
                  title,
                  reason,
                });
                explain("");
                name("");
                notify(t("common.saved"));
              } catch (e) {
                notify(errorText(t, e));
              }
            }}
          >
            <input required placeholder={t("common.title")} value={title} onChange={e => name(e.target.value)} />
            <input required placeholder={t("paper.reason")} value={reason} onChange={e => explain(e.target.value)} />
            <button>{t("common.save")}</button>
            <span role="status">{message}</span>
          </form>
        </details>
      )}
      <div className="row-between" style={{ marginTop: 10 }}>
        <div className="section-header" style={{ marginBottom: 0 }}>
          {t("graph.nodeListTitle", { count: filteredNodeList.length })}
        </div>
        <select
          aria-label={t("graph.filterAllKinds")}
          value={kindFilter}
          onChange={e => setKindFilter(e.target.value)}
          style={{ padding: "2px 6px", fontSize: 11 }}
          data-testid="graph-node-kind-filter"
        >
          <option value="all">{t("graph.filterAllKinds")}</option>
          {allKinds.map(k => (
            <option key={k} value={k}>
              {k}
            </option>
          ))}
        </select>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 2, marginTop: 4 }} data-testid="graph-node-list">
        {filteredNodeList.slice(0, 60).map(n => (
          <button
            key={n.id}
            type="button"
            title={n.id}
            className={`list-item mono ${n.id === anchorId ? "active" : ""}`}
            style={{ fontSize: 11, padding: "3px 6px" }}
            onClick={() => {
              setFocusedNodeId(n.id);
              const inst = rfRef.current;
              const target = nodes.find(x => x.id === n.id);
              if (inst && target) {
                void inst.setCenter(target.position.x + 80, target.position.y + 24, { zoom: 1.0, duration: 180 });
              }
              if (n.kind === "attempt") {
                onSelectAttempt(n.label);
              }
            }}
            data-testid={`graph-node-item-${n.id}`}
          >
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{n.label}</span>
            <span className="pill">{n.kind}</span>
          </button>
        ))}
      </div>
    </div>
  );
}
