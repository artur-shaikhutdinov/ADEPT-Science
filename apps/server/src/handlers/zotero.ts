// The Zotero libraries of the user: `zotero.*`. Only the local client may use them. All methods are in ../zotero.ts, which
// reads the name of the method itself.
import type { Zotero } from "../zotero.ts";
import type { ProjectHost, RpcHandlers } from "./shared.ts";

/** The host keeps the connection to Zotero: it closes its database when it stops. */
export type ZoteroHost = ProjectHost<"project"> & { zotero: Pick<Zotero, "status" | "connect" | "rpc"> };

export function zoteroHandlers(host: ZoteroHost) {
  const library =
    (method: string) =>
    ({ projectId, requestId, ...params }: { projectId: string; requestId?: string | null | undefined }) =>
      host.zotero.rpc(host.requireProject(projectId).project, method, params, requestId || undefined);

  return {
    mapped: {
      "zotero.status": () => host.zotero.status(),
      "zotero.connect": ({ key }) => host.zotero.connect(key),
      "zotero.search": library("zotero.search"),
      "zotero.collections": library("zotero.collections"),
      "zotero.changes": library("zotero.changes"),
      "zotero.material.list": library("zotero.material.list"),
      "zotero.pdf.list": library("zotero.pdf.list"),
      "zotero.pdf.import": library("zotero.pdf.import"),
      "zotero.sync.preview": library("zotero.sync.preview"),
      "zotero.sync.apply": library("zotero.sync.apply"),
      "zotero.sync.cancel": library("zotero.sync.cancel"),
      "zotero.sync.receipt": library("zotero.sync.receipt"),
    } satisfies Partial<RpcHandlers>,
  };
}
