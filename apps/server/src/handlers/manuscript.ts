// The manuscripts of a project, their PDF and the research graph: `manuscript.*`, `tex.*`, `publication.*`,
// `graph.branch.*`, `graph.deadEnd.*` and `graph.epistemic.*`. The sources that they cite are in library.ts.
//
// Two files answer here, and both read the name of the method themselves. ../paper.ts has the documents with their
// sources, publications and research branches; ../manuscript.ts has the older fragments and the research graph. Some
// methods belong to both, for example `manuscript.bind`: they are for a document if their params have a `manuscriptId`.
import { ServiceError } from "../../../../packages/contracts/src/index.ts";
import { endsWithin } from "../../../../packages/execution/src/index.ts";
import type { Project } from "../../../../packages/storage/src/index.ts";
import { researchRpc } from "../manuscript.ts";
import { paperRpc } from "../paper.ts";
import type { RpcParams, RpcResult } from "../rpc-params.ts";
import { compilePaper, texStatus } from "../texRuntime.ts";
import { asRecorded, type ProjectHost, type ProjectRuntime, type RpcCall, type RpcHandlers } from "./shared.ts";

type TexProject = Pick<ProjectRuntime, "project" | "texRun">;

export type ManuscriptHost = ProjectHost<keyof TexProject> & {
  /** Another open project, for a document that links to a result in it. */
  paperProject: (projectId: string) => Project | undefined;
};

type CompiledPaper = Awaited<ReturnType<typeof compilePaper>>;

/** Cancels the TeX run because the host stops, and waits for its end until `deadline` (`performance.now()` time). */
export async function cancelTexForHostStop({ texRun }: Pick<ProjectRuntime, "texRun">, deadline: number) {
  if (!texRun) return;
  texRun.operation.abort();
  await endsWithin(texRun.ended, deadline - performance.now());
}

export function manuscriptHandlers(host: ManuscriptHost) {
  type Params = { projectId: string; requestId?: string | null | undefined };
  type Handler<P extends Params = Params> = (params: P, call: RpcCall) => RpcResult;
  const paper =
    (method: string): Handler =>
    (params, call) =>
      paperRpc(
        host.requireProject(params.projectId).project,
        method,
        asRecorded(params, call),
        params.requestId || undefined,
        undefined,
        undefined,
        host.paperProject,
      );
  const research =
    (method: string): Handler =>
    (params, call) =>
      researchRpc(
        host.requireProject(params.projectId).project,
        method,
        asRecorded(params, call),
        params.requestId || undefined,
      );
  const either = (method: string): Handler<Params & { manuscriptId?: string | undefined }> => {
    const [document, fragment] = [paper(method), research(method)];
    return (params, call) => (params.manuscriptId === undefined ? fragment : document)(params, call);
  };
  const exportWithoutTex = either("manuscript.export");

  /** Compiles the document that `p` names and hands the result to `use`, in one run with it. A project has one run. */
  async function compile<T>(
    rt: TexProject,
    p: RpcParams,
    use: (result: CompiledPaper, doc: { sha256: string; revision: number }) => T,
  ): Promise<T> {
    if (rt.texRun) throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "TeX already active");
    const { project } = rt;
    const operation = new AbortController();
    const { promise: ended, resolve: end } = Promise.withResolvers<void>();
    rt.texRun = { operation, ended };
    try {
      const getSource = () =>
        paperRpc(
          project,
          "manuscript.export.source",
          {
            manuscriptId: p.manuscriptId,
            baseDigest: p.baseDigest,
            expectedRevision: p.expectedRevision,
            mode: p.mode ?? "final",
            format: "tex",
          },
          undefined,
          undefined,
          undefined,
          host.paperProject,
        );
      const doc = getSource();
      const result = await compilePaper(doc.content, operation.signal);
      // No wait from here on, so nothing can come between these checks and the record of a publication.
      // The engine may have ended just before the cancel, and then it does not fail.
      if (operation.signal.aborted) throw new Error("TeX cancelled");
      // Closing a project waits for its agents, and a run that started meanwhile was not seen.
      if (host.requireProject(project.projectId).project !== project)
        throw new ServiceError("PROJECT_NOT_OPEN", "The project was closed while TeX was working");
      if (getSource().sha256 !== doc.sha256) throw new ServiceError("REVIEW_CONFLICT", "Document changed");
      return use(result, doc);
    } finally {
      rt.texRun = null;
      end();
    }
  }

  return {
    mapped: {
      "publication.list": paper("publication.list"),
      "publication.get": paper("publication.get"),
      "graph.deadEnd.record": paper("graph.deadEnd.record"),
      "graph.branch.create": paper("graph.branch.create"),
      "manuscript.document.list": paper("manuscript.document.list"),
      "manuscript.document.get": paper("manuscript.document.get"),
      "manuscript.validate": paper("manuscript.validate"),
      "manuscript.impact": paper("manuscript.impact"),
      "manuscript.binding.list": paper("manuscript.binding.list"),
      "manuscript.document.create": paper("manuscript.document.create"),
      "manuscript.document.update": paper("manuscript.document.update"),
      "manuscript.document.archive": paper("manuscript.document.archive"),
      "manuscript.document.restore": paper("manuscript.document.restore"),
      "manuscript.document.duplicate": paper("manuscript.document.duplicate"),
      "manuscript.revision.list": paper("manuscript.revision.list"),
      "manuscript.revision.get": paper("manuscript.revision.get"),
      "manuscript.revision.diff": paper("manuscript.revision.diff"),
      "manuscript.revision.save": paper("manuscript.revision.save"),
      "manuscript.revision.restore": paper("manuscript.revision.restore"),
      "manuscript.draft.get": paper("manuscript.draft.get"),
      "manuscript.draft.save": paper("manuscript.draft.save"),
      "manuscript.draft.discard": paper("manuscript.draft.discard"),
      "manuscript.rebind": paper("manuscript.rebind"),
      "manuscript.binding.remove": paper("manuscript.binding.remove"),
      "manuscript.applyChangeSet": paper("manuscript.applyChangeSet"),
      "manuscript.citation.refresh": paper("manuscript.citation.refresh"),
      "manuscript.classify": paper("manuscript.classify"),
      "manuscript.export.source": paper("manuscript.export.source"),
      "graph.epistemic.list": research("graph.epistemic.list"),
      "graph.epistemic.get": research("graph.epistemic.get"),
      "graph.epistemic.history": research("graph.epistemic.history"),
      "graph.epistemic.record": research("graph.epistemic.record"),
      "manuscript.list": research("manuscript.list"),
      "manuscript.get": research("manuscript.get"),
      "manuscript.history": research("manuscript.history"),
      "manuscript.bind": either("manuscript.bind"),
      "manuscript.proposeUpdate": either("manuscript.proposeUpdate"),
      "manuscript.acceptUpdate": either("manuscript.acceptUpdate"),
      "manuscript.keepPrevious": either("manuscript.keepPrevious"),
      "manuscript.markHistorical": either("manuscript.markHistorical"),
      "manuscript.export.preview": either("manuscript.export.preview"),
      "manuscript.export": (params, call) => {
        const { projectId, requestId, manuscriptId, includePdf } = params;
        const rt = host.requireProject(projectId);
        const { project } = rt;
        // Without a request ID, or with a known one, there is nothing to compile: the answer is that of the first request
        // with this ID, or a refusal.
        if (
          manuscriptId === undefined ||
          !includePdf ||
          !requestId ||
          project.events.some(e => e.requestId === requestId)
        )
          return exportWithoutTex(params, call);
        const p = asRecorded(params, call);
        return compile(rt, p, (result, doc) =>
          paperRpc(
            project,
            "manuscript.export",
            p,
            requestId,
            { ...result, sourceDigest: doc.sha256 },
            undefined,
            host.paperProject,
          ),
        );
      },
      "tex.status": () => texStatus(),
      "tex.compile": ({ projectId, ...p }) =>
        compile(host.requireProject(projectId), p, (result, doc) => ({
          revision: doc.revision,
          kit: result.kit,
          sourceDigest: doc.sha256,
          digest: result.hash,
          pdf: result.bytes.toString("base64"),
        })),
      "tex.cancel": ({ projectId }) => {
        const { texRun } = host.requireProject(projectId);
        texRun?.operation.abort();
        return { cancelled: Boolean(texRun) };
      },
    } satisfies Partial<RpcHandlers>,
  };
}
