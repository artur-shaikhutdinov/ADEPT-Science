import React from "react";
import {
  Background,
  Controls,
  ReactFlow,
  type Edge,
  type Node,
  type ReactFlowInstance,
} from "@xyflow/react";
import { Maximize2, Minimize2, ScanSearch } from "lucide-react";
import type { GraphSnapshot } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";
import type { GraphViewportState } from "../lib/scientificSelection.ts";

export type GraphDepth = 1 | 2 | 3 | "all";

type Props = {
  locale: Locale;
  graph: GraphSnapshot | null;
  selectedAttemptId?: string | null;
  savedViewport?: GraphViewportState;
  onViewportChange?: (vp: GraphViewportState) => void;
  onSelectAttempt: (attemptId: string) => void;
};

const COLUMN_BY_KIND: Record<string, number> = {
  project: 0,
  binding: 1,
  attempt: 2,
  artifact: 3,
  check: 4,
  review: 4,
  objection: 5,
};

const COLOR_BY_KIND: Record<string, string> = {
  project: "#475569",
  binding: "#3b82f6",
  attempt: "#6366f1",
  artifact: "#0ea5e9",
  check: "#10b981",
  review: "#a855f7",
  objection: "#f59e0b",
};

function collectSubgraphIds(
  graph: GraphSnapshot,
  anchorNodeId: string | null,
  depth: GraphDepth,
): Set<string> {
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
  const { locale, graph, selectedAttemptId, savedViewport, onViewportChange, onSelectAttempt } = props;
  const t = (k: Parameters<typeof translate>[1], v?: Record<string, string | number>) =>
    translate(locale, k, v);

  const [depth, setDepth] = React.useState<GraphDepth>(2);
  const [fullscreen, setFullscreen] = React.useState(false);
  const [kindFilter, setKindFilter] = React.useState<string>("all");
  const [focusedNodeId, setFocusedNodeId] = React.useState<string | null>(null);
  const rfRef = React.useRef<ReactFlowInstance | null>(null);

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

  const { nodes, edges } = React.useMemo<{ nodes: Node[]; edges: Edge[] }>(() => {
    if (!graph) return { nodes: [], edges: [] };
    const keptIds = collectSubgraphIds(graph, anchorId, depth);
    const keptNodes = graph.nodes.filter(n => keptIds.has(n.id));
    const colCounts = new Map<number, number>();
    const rfNodes: Node[] = keptNodes.map(n => {
      const col = COLUMN_BY_KIND[n.kind] ?? 3;
      const row = colCounts.get(col) ?? 0;
      colCounts.set(col, row + 1);
      const accent = COLOR_BY_KIND[n.kind] ?? "#64748b";
      const isSelected = n.id === anchorId || (selectedAttemptId && n.id === `attempt:${selectedAttemptId}`);
      return {
        id: n.id,
        position: { x: col * 186, y: row * 68 },
        data: { label: `${n.label} (${n.kind})`, kind: n.kind, rawLabel: n.label },
        style: {
          background: isSelected ? "var(--accent-soft)" : "var(--bg-elevated)",
          color: "var(--text-primary)",
          border: isSelected ? `2px solid var(--accent-text)` : `1px solid ${accent}`,
          borderLeft: `4px solid ${accent}`,
          borderRadius: 6,
          fontSize: 11,
          padding: "5px 8px",
          width: 164,
        },
      };
    });
    const rfEdges: Edge[] = graph.edges
      .filter(e => keptIds.has(e.from) && keptIds.has(e.to))
      .map(e => ({
        id: e.id,
        source: e.from,
        target: e.to,
        animated: String(e.kind) === "blocks" || String(e.kind) === "reviewed_by",
        style: { stroke: "var(--border-strong)" },
      }));
    return { nodes: rfNodes, edges: rfEdges };
  }, [graph, anchorId, depth, selectedAttemptId]);

  const handleFit = React.useCallback(() => {
    const inst = rfRef.current;
    if (!inst) return;
    requestAnimationFrame(() => {
      void inst.fitView({ padding: 0.16, duration: 180 });
    });
  }, []);

  React.useEffect(() => {
    handleFit();
  }, [depth, fullscreen, nodes.length, handleFit]);

  if (!graph || graph.nodes.length === 0) return null;

  const allKinds = [...new Set(graph.nodes.map(n => n.kind))];
  const filteredNodeList =
    kindFilter === "all" ? graph.nodes : graph.nodes.filter(n => n.kind === kindFilter);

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
        <span className="muted" style={{ fontSize: 11 }}>{t("graph.depthLabel")}:</span>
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
        <button type="button" className="ghost" onClick={handleFit} data-testid="graph-fit-btn" style={{ fontSize: 11.5, padding: "3px 7px" }}>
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
