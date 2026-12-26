// The Zotero libraries of the user: `zotero.*`. Only the local client may use them, also for a name that does not exist.
// All methods are in ../zotero.ts, which reads the name of the method itself.
import { ServiceError } from "../../../../packages/contracts/src/index.ts";
import type { Zotero } from "../zotero.ts";
import type { ProjectHost, UnmappedCall, UnmappedHandlers, UnmappedRule } from "./shared.ts";

/** The host keeps the connection to Zotero: it closes its database when it stops. */
export type ZoteroHost = ProjectHost<"project"> & { zotero: Pick<Zotero, "status" | "connect" | "rpc"> };

function requireLocal({ conn }: UnmappedCall) {
  if (conn.transport !== "ipc") throw new ServiceError("UNAUTHORIZED", "Trusted local connection required");
}

export function zoteroHandlers(host: ZoteroHost) {
  return {
    unmapped: {
      "zotero.status": call => {
        requireLocal(call);
        return host.zotero.status();
      },
      "zotero.connect": call => {
        requireLocal(call);
        return host.zotero.connect(call.p.key);
      },
    } satisfies UnmappedHandlers,
    rules: [
      {
        matches: method => method.startsWith("zotero."),
        handler: call => {
          requireLocal(call);
          return host.zotero.rpc(host.requireProject(call.projectId).project, call.method, call.p, call.requestId);
        },
      },
    ] satisfies UnmappedRule[],
  };
}
