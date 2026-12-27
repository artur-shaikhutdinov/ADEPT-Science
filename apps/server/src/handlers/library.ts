// The sources of a project, their PDF files and notes, and the check of a source against its registry: `library.*` and
// `citation.*`. Most of them are in ../paper.ts with the manuscripts that cite the sources.
import * as fs from "node:fs";
import { ServiceError, type RpcParamsOf } from "../../../../packages/contracts/src/index.ts";
import { checkMetadata } from "../citationMetadata.ts";
import { attachmentRpc, importPdf } from "../libraryFiles.ts";
import { prepareLibrarySearch } from "../librarySearch.ts";
import { paperRpc } from "../paper.ts";
import { asRecorded, type ProjectHost, type RpcCall, type RpcHandlers } from "./shared.ts";

export function libraryHandlers(host: ProjectHost<"project">) {
  type Params = { projectId: string; requestId?: string | null | undefined };
  const citation = (method: string) => (params: Params, call: RpcCall) =>
    paperRpc(
      host.requireProject(params.projectId).project,
      method,
      asRecorded(params, call),
      params.requestId || undefined,
    );
  const attachment =
    (method: string) =>
    ({ projectId, ...params }: Params) =>
      attachmentRpc(host.requireProject(projectId).project, method, params);
  const search = async ({ projectId, ...page }: RpcParamsOf<"library.search">) => {
    const project = host.requireProject(projectId).project;
    // Without a limit the answer has every record, and nothing waits.
    if (page.limit !== undefined && page.search?.trim()) await prepareLibrarySearch(project);
    return paperRpc(project, "library.search", page);
  };

  return {
    mapped: {
      "library.search": search,
      "citation.list": search,
      "citation.get": citation("citation.get"),
      "citation.history": citation("citation.history"),
      "citation.create": citation("citation.create"),
      "citation.import.apply": citation("citation.import.apply"),
      "citation.update": citation("citation.update"),
      "citation.confirmReading": citation("citation.confirmReading"),
      "citation.exportBibTeX": citation("citation.exportBibTeX"),
      "citation.import.preview": citation("citation.import.preview"),
      "citation.verify": async ({ projectId, citationId, expectedRevision, provider }) => {
        const project = host.requireProject(projectId).project;
        const read = () => paperRpc(project, "citation.get", { citationId });
        const source = read();
        if (source.revision !== expectedRevision)
          throw new ServiceError("INVALID_REQUEST", "Citation revision changed");
        const result = await checkMetadata(source, provider);
        if (read().revision !== expectedRevision)
          throw new ServiceError("INVALID_REQUEST", "Citation revision changed");
        return result;
      },
      "library.attachment.import": ({ projectId, requestId, citationId, expectedRevision, file }) => {
        const project = host.requireProject(projectId).project;
        if (!requestId) throw new ServiceError("INVALID_REQUEST", "requestId required");
        if (!fs.lstatSync(file).isFile()) throw Error("Expected regular file");
        return importPdf(project, fs.createReadStream(file), { citationId, expectedRevision }, requestId);
      },
      "library.attachment.list": attachment("library.attachment.list"),
      "library.attachment.materials": attachment("library.attachment.materials"),
      "library.attachment.open": attachment("library.attachment.open"),
      "library.attachment.verify": attachment("library.attachment.verify"),
    } satisfies Partial<RpcHandlers>,
  };
}
