import { ClientRpcError } from "../transport/client.ts";

/**
 * Asks the desktop app for a library action that only a local client may ask the host for: Zotero, a PDF of this computer,
 * a publication. Fails with the failure of the host, as a request over the WebSocket does.
 */
export async function desktopLibrary(projectId: string, action: string, params: object = {}): Promise<any> {
  const answer = await window.adeptDesktop!.library!(projectId, action, params);
  if (answer.ok === false) throw new ClientRpcError(answer.failure);
  return answer.result;
}
