// The desk and the panels that need an open project, as the window draws them, without a browser.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import path from "node:path";
import { buildSync } from "esbuild";
import { operationProgress } from "../apps/web/src/lib/operationProgress.ts";

type Props = Record<string, unknown>;
type Parts = {
  /** The inspector with this tab on a desk with these values. */
  inspector: (desk: Props, props: Props) => string;
  graph: (props: Props) => string;
  /** What the window knows about its projects from now on. */
  setProjects: (projects: Props[]) => void;
};

/** The components are TSX, which Node does not read. */
const { inspector, graph, setProjects }: Parts = (() => {
  const { outputFiles } = buildSync({
    stdin: {
      contents: `
        import React from "react";
        import { renderToStaticMarkup } from "react-dom/server";
        import { Context } from "./apps/web/src/components/ScientificWorkspace.tsx";
        import { ProvenanceGraph } from "./apps/web/src/components/ProvenanceGraph.tsx";
        import { RightInspector } from "./apps/web/src/components/RightInspector.tsx";
        import { useProjectList } from "./apps/web/src/store/projectList.ts";
        export const graph = props => renderToStaticMarkup(React.createElement(ProvenanceGraph, props));
        // A static rendering reads the state with which a store begins.
        export const setProjects = projects => void Object.assign(useProjectList.getInitialState(), { projects });
        export const inspector = (desk, props) => renderToStaticMarkup(
          React.createElement(Context.Provider, { value: desk }, React.createElement(RightInspector, props)));`,
      resolveDir: path.resolve("."),
    },
    bundle: true,
    write: false,
    platform: "node",
    format: "cjs",
    jsx: "automatic",
    loader: { ".css": "empty" },
  });
  const module = { exports: {} };
  new Function("module", "exports", "require", outputFiles[0]!.text)(
    module,
    module.exports,
    createRequire(import.meta.url),
  );
  return module.exports as Parts;
})();

test("The manuscripts wait for a project and a connection", () => {
  const client = { onEvent: () => () => {}, request: async () => [] };
  const shown = (desk: Props) =>
    inspector({ locale: "en", ...desk }, { locale: "en", tab: "manuscript", filter: "", outbox: [] });

  assert.match(shown({ pid: "P1", client }), /data-testid="papers"/);
  // `Papers` listens to the client as soon as it is on the screen: without one the whole window went down.
  for (const desk of [
    { pid: "P1", client: null },
    { pid: null, client },
  ]) {
    assert.doesNotMatch(shown(desk), /data-testid="papers"/);
    assert.match(shown(desk), /Open a project to see its manuscripts/);
  }
});

test("The Diff tab says what the project is only after the host has answered (#206)", () => {
  const diff = (gitStatus: object | null) =>
    inspector({ locale: "en" }, { locale: "en", tab: "diff", filter: "", outbox: [], workspaceFiles: [], gitStatus });
  const notRead = diff(null);
  assert.match(notRead, /Git status not read yet/);
  assert.doesNotMatch(notRead, /Not a Git repository|not initialized as a Git repository|git-diff-view/);
  const plainFolder = diff({ isGitRepo: false, branch: null, entries: [] });
  assert.match(plainFolder, /Not a Git repository/);
  assert.match(plainFolder, /not initialized as a Git repository/);
  assert.doesNotMatch(plainFolder, /not read yet/);
});

test("The progress of a comparison has a number only when the host has one", () => {
  assert.equal(operationProgress({ state: "idle" }), "idle");
  assert.equal(operationProgress({ state: "running", rows: 0 }), "running · 0");
  assert.equal(operationProgress({ state: "running", rows: 4096 }), "running · 4096");
});

test("The graph calls its project as the rest of the window does, and has its ID in the tooltip (#206)", t => {
  const projectId = "5f0c1d2e-0000-4000-8000-000000000206";
  const node = { data: {}, createdSeq: 0, updatedSeq: 0, freshness: "current" };
  const nodes = [
    { ...node, id: `project:${projectId}`, kind: "project", label: projectId },
    { ...node, id: "attempt:R1", kind: "attempt", label: "R1" },
  ];
  const shown = (locale: string) =>
    graph({ locale, graph: { projectId, sequence: 1, nodes, edges: [] }, onSelectAttempt: () => {} });
  const project = (html: string) => /<button[^>]*title="project:([^"]+)"[^>]*><span[^>]*>([^<]*)</.exec(html)?.slice(1);
  t.after(() => setProjects([]));

  assert.deepEqual(project(shown("en")), [projectId, projectId], "a project that the window does not know");
  setProjects([{ projectId, root: "C:\\work\\Pendulum" }]);
  assert.deepEqual(project(shown("en")), [projectId, "Pendulum"]);
  setProjects([{ projectId, root: "C:\\work\\sample-osc", sampleKind: "oscillator" }]);
  assert.deepEqual(project(shown("ru")), [projectId, "Осциллятор и калибровка"]);
  assert.match(shown("en"), /title="attempt:R1"/);
});
