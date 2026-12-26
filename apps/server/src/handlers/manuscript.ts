// The manuscripts of a project, their PDF, and what they cite: `manuscript.*`, `tex.*`, `publication.*`, `citation.*`,
// `library.*`, `graph.branch.*`, `graph.deadEnd.*` and `graph.epistemic.*`. The attachments of the library, a page of its
// search and `citation.verify` are in library.ts.
//
// Two files answer here, and both read the name of the method themselves. ../paper.ts has the documents with their
// sources, publications and research branches; ../manuscript.ts has the older fragments and the research graph. They share
// the prefix `manuscript.`: a method belongs to a document if its name says so or if its params have a `manuscriptId`.
import { ServiceError } from "../../../../packages/contracts/src/index.ts";
import { endsWithin } from "../../../../packages/execution/src/index.ts";
import type { Project } from "../../../../packages/storage/src/index.ts";
import { researchRpc } from "../manuscript.ts";
import { paperRpc } from "../paper.ts";
import type { RpcParams } from "../rpc-params.ts";
import { compilePaper, texStatus } from "../texRuntime.ts";
import type { ProjectHost, ProjectRuntime, UnmappedCall, UnmappedHandlers, UnmappedRule } from "./shared.ts";

type TexProject = Pick<ProjectRuntime, "project" | "texRun">;

export type ManuscriptHost = ProjectHost<keyof TexProject> & {
  /** Another open project, for a document that links to a result in it. */
  paperProject: (projectId: string) => Project | undefined;
};

type CompiledPaper = Awaited<ReturnType<typeof compilePaper>>;

const PAPER_METHOD =
  /^(citation|library|publication|manuscript\.(document|revision|draft|binding)|graph\.(branch|deadEnd))\./;

/** Cancels the TeX run because the host stops, and waits for its end until `deadline` (`performance.now()` time). */
export async function cancelTexForHostStop({ texRun }: Pick<ProjectRuntime, "texRun">, deadline: number) {
  if (!texRun) return;
  texRun.operation.abort();
  await endsWithin(texRun.ended, deadline - performance.now());
}

export function manuscriptHandlers(host: ManuscriptHost) {
  const paper = ({ method, p, projectId, requestId }: UnmappedCall) =>
    paperRpc(host.requireProject(projectId).project, method, p, requestId, undefined, undefined, host.paperProject);
  const research = ({ method, p, projectId, requestId }: UnmappedCall) =>
    researchRpc(host.requireProject(projectId).project, method, p, requestId);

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
    unmapped: {
      "tex.status": () => texStatus(),
      "tex.compile": ({ p, projectId }) =>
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
      "manuscript.export": call => {
        const { conn, method, p, projectId, requestId } = call;
        if (conn.transport !== "ipc") throw new ServiceError("UNAUTHORIZED", "Local export only");
        if (!p.manuscriptId) return research(call);
        if (p.includePdf !== true) return paper(call);
        const rt = host.requireProject(projectId);
        const { project } = rt;
        // Nothing to compile: the answer is that of the first request with this ID, or a refusal.
        if (!requestId || project.events.some(e => e.requestId === requestId)) return paper(call);
        return compile(rt, p, (result, doc) =>
          paperRpc(
            project,
            method,
            p,
            requestId,
            { ...result, sourceDigest: doc.sha256 },
            undefined,
            host.paperProject,
          ),
        );
      },
    } satisfies UnmappedHandlers,
    rules: [
      {
        matches: (method, p) =>
          PAPER_METHOD.test(method) ||
          method === "manuscript.validate" ||
          (method.startsWith("manuscript.") && Boolean(p.manuscriptId)),
        handler: paper,
      },
      {
        matches: method => method.startsWith("graph.epistemic.") || method.startsWith("manuscript."),
        handler: research,
      },
    ] satisfies UnmappedRule[],
  };
}
