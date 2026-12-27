import type { DesktopAnswer } from "../../../../packages/contracts/src/browser.ts";
import { ClientRpcError } from "../transport/client.ts";

/** What the desktop app has got from the host. Fails with the failure of the host, as a request over the WebSocket does. */
function resultOf<T>(answer: DesktopAnswer<T>): T {
  if (answer.ok === false) throw new ClientRpcError(answer.failure);
  return answer.result;
}

/**
 * Asks the desktop app for a library action that only a local client may ask the host for: Zotero, a PDF of this computer,
 * a publication.
 */
export async function desktopLibrary(projectId: string, action: string, params: object = {}): Promise<any> {
  return resultOf(await window.adeptDesktop!.library!(projectId, action, params));
}

/** Lets the user choose a data file for an import. Null if the dialog was closed. */
export async function pickDataset(projectId: string) {
  return resultOf(await window.adeptDesktop!.pickDataset!(projectId));
}

/** Exports a table, or with `relink` links the file of a dataset. The user chooses the file. Null if the dialog was closed. */
export async function saveDataset(projectId: string, query: object) {
  return resultOf(await window.adeptDesktop!.saveDataset!(projectId, query));
}
