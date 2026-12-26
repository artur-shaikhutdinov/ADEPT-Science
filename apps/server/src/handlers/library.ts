// The PDF files and notes of the sources in the library, a page of the search in it, and the check of a source against its
// registry: `library.attachment.*`, `library.search` with a limit and `citation.verify`. The other methods of the sources
// are in ../paper.ts with the manuscripts that cite them: see manuscript.ts, whose rules come after the ones here.
import * as fs from "node:fs";
import { ServiceError } from "../../../../packages/contracts/src/index.ts";
import { checkMetadata, metadataRequest } from "../citationMetadata.ts";
import { attachmentRpc, importPdf } from "../libraryFiles.ts";
import { pageInput, prepareLibrarySearch } from "../librarySearch.ts";
import { paperRpc } from "../paper.ts";
import { checkedParams } from "../rpc-params.ts";
import type { ProjectHost, UnmappedHandlers, UnmappedRule } from "./shared.ts";

export function libraryHandlers(host: ProjectHost<"project">) {
  return {
    unmapped: {
      "library.attachment.import": ({ conn, p, projectId, requestId }) => {
        const project = host.requireProject(projectId).project;
        if (conn.transport !== "ipc" || !requestId)
          throw new ServiceError("UNAUTHORIZED", "Local PDF import requires a request ID");
        if (typeof p.file !== "string" || !fs.lstatSync(p.file).isFile()) throw Error("Expected regular file");
        return importPdf(
          project,
          fs.createReadStream(p.file),
          { citationId: p.citationId, expectedRevision: p.expectedRevision },
          requestId,
        );
      },
      "citation.verify": async ({ p, projectId }) => {
        const { citationId, expectedRevision, provider } = checkedParams(metadataRequest, p);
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
    } satisfies UnmappedHandlers,
    rules: [
      {
        matches: method => method.startsWith("library.attachment."),
        handler: ({ method, p, projectId }) => attachmentRpc(host.requireProject(projectId).project, method, p),
      },
      {
        // Without a limit it is one of the methods of ../paper.ts and returns every record.
        matches: (method, p) => method === "library.search" && p.limit !== undefined,
        handler: async ({ method, p, projectId }) => {
          const input = checkedParams(pageInput, p);
          const project = host.requireProject(projectId).project;
          if (input.search.trim()) await prepareLibrarySearch(project);
          return paperRpc(project, method, input);
        },
      },
    ] satisfies UnmappedRule[],
  };
}
