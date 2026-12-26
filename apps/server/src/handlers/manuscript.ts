// The manuscripts of a project, their PDF, and what they cite: `manuscript.*`, `tex.*`, `publication.*`, `citation.*`,
// `library.*`, `graph.branch.*`, `graph.deadEnd.*` and `graph.epistemic.*`. The attachments of the library, a page of its
// search and `citation.verify` are in library.ts.
//
// Two files answer here, and both read the name of the method themselves. ../paper.ts has the documents with their
// sources, publications and research branches; ../manuscript.ts has the older fragments and the research graph. They share
// the prefix `manuscript.`: a method belongs to a document if its name says so or if its params have a `manuscriptId`.
import { ServiceError } from "../../../../packages/contracts/src/index.ts";
import type { Project } from "../../../../packages/storage/src/index.ts";
import { researchRpc } from "../manuscript.ts";
import { paperRpc } from "../paper.ts";
import type { RpcParams } from "../rpc-params.ts";
import { compilePaper, texStatus } from "../texRuntime.ts";
import type { ProjectHost, UnmappedCall, UnmappedHandlers, UnmappedRule } from "./shared.ts";

export type ManuscriptHost = ProjectHost<"project"> & {
  /** Another open project, for a document that links to a result in it. */
  paperProject: (projectId: string) => Project | undefined;
};

type CompiledPaper = Awaited<ReturnType<typeof compilePaper>>;

const PAPER_METHOD =
  /^(citation|library|publication|manuscript\.(document|revision|draft|binding)|graph\.(branch|deadEnd))\./;

export function manuscriptHandlers(host: ManuscriptHost) {
  /** The TeX run of each project, for `tex.cancel`. */
  const texRuns = new Map<string, AbortController>();

  const paper = ({ method, p, projectId, requestId }: UnmappedCall) =>
    paperRpc(host.requireProject(projectId).project, method, p, requestId, undefined, undefined, host.paperProject);
  const research = ({ method, p, projectId, requestId }: UnmappedCall) =>
    researchRpc(host.requireProject(projectId).project, method, p, requestId);

  /** Compiles the document that `p` names and hands the result to `use`, in one run with it. A project has one run. */
  async function compile<T>(
    project: Project,
    p: RpcParams,
    use: (result: CompiledPaper, doc: { sha256: string; revision: number }) => T,
  ): Promise<T> {
    const key = project.projectId;
    if (texRuns.has(key)) throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "TeX already active");
    const operation = new AbortController();
    texRuns.set(key, operation);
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
      if (getSource().sha256 !== doc.sha256) throw new ServiceError("REVIEW_CONFLICT", "Document changed");
      return use(result, doc);
    } finally {
      texRuns.delete(key);
    }
  }

  return {
    unmapped: {
      "tex.status": () => texStatus(),
      "tex.compile": ({ p, projectId }) =>
        compile(host.requireProject(projectId).project, p, (result, doc) => ({
          revision: doc.revision,
          kit: result.kit,
          sourceDigest: doc.sha256,
          digest: result.hash,
          pdf: result.bytes.toString("base64"),
        })),
      "tex.cancel": ({ projectId }) => {
        const run = texRuns.get(host.requireProject(projectId).project.projectId);
        run?.abort();
        return { cancelled: Boolean(run) };
      },
      "manuscript.export": call => {
        const { conn, method, p, projectId, requestId } = call;
        if (conn.transport !== "ipc") throw new ServiceError("UNAUTHORIZED", "Local export only");
        if (!p.manuscriptId) return research(call);
        if (p.includePdf !== true) return paper(call);
        const project = host.requireProject(projectId).project;
        // Nothing to compile: the answer is that of the first request with this ID, or a refusal.
        if (!requestId || project.events.some(e => e.requestId === requestId)) return paper(call);
        return compile(project, p, (result, doc) =>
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
