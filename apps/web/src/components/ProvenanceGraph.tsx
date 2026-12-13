import React from "react";
import {
  Background,
  Controls,
  ReactFlow,
  type Edge,
  type Node,
} from "@xyflow/react";
import type { GraphSnapshot } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";

type Props = {
  locale: Locale;
  graph: GraphSnapshot | null;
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

export function ProvenanceGraph({ locale, graph, onSelectAttempt }: Props) {
  const { nodes, edges } = React.useMemo<{ nodes: Node[]; edges: Edge[] }>(() => {
    if (!graph) return { nodes: [], edges: [] };
    const colCounts = new Map<number, number>();
    const rfNodes: Node[] = graph.nodes.map(n => {
      const col = COLUMN_BY_KIND[n.kind] ?? 3;
      const row = colCounts.get(col) ?? 0;
      colCounts.set(col, row + 1);
      const accent = COLOR_BY_KIND[n.kind] ?? "#64748b";
      return {
        id: n.id,
        position: { x: col * 175, y: row * 64 },
        data: { label: `${n.label} (${n.kind})`, kind: n.kind, rawLabel: n.label },
        style: {
          background: "var(--bg-elevated)",
          color: "var(--text-primary)",
          border: `1px solid ${accent}`,
          borderLeft: `4px solid ${accent}`,
          borderRadius: 6,
          fontSize: 11,
          padding: "5px 8px",
          width: 155,
        },
      };
    });
    const rfEdges: Edge[] = graph.edges.map(e => ({
      id: e.id,
      source: e.from,
      target: e.to,
      animated: String(e.kind) === "blocks" || String(e.kind) === "reviewed_by",
      style: { stroke: "var(--border-strong)" },
    }));
    return { nodes: rfNodes, edges: rfEdges };
  }, [graph]);

  if (!graph || nodes.length === 0) return null;

  return (
    <div className="xyflow-graph-wrap" data-testid="xyflow-provenance-graph">
      <div className="muted" style={{ fontSize: 11, marginBottom: 4 }}>
        {translate(locale, "graph.interactiveHint")}
      </div>
      <div className="xyflow-canvas">
        <ReactFlow
          nodes={nodes}
          edges={edges}
          fitView
          nodesDraggable={false}
          nodesConnectable={false}
          onNodeClick={(_evt, node) => {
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
    </div>
  );
}
