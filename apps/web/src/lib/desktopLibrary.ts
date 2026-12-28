import type { DesktopAnswer } from "../../../../packages/contracts/src/browser.ts";
import type {
  LibraryAttachment,
  Publication,
  RpcMethod,
  RpcResultOf,
} from "../../../../packages/contracts/src/index.ts";
import { ClientRpcError } from "../transport/client.ts";
import type { Params } from "./dispatcher.ts";

type ZoteroMethodName<M> = M extends `zotero.${infer Action}` ? Action : never;
/** A method for Zotero without the `zotero.` before it. */
export type ZoteroAction = ZoteroMethodName<RpcMethod>;
/** For the last two the desktop app asks the user for a file or a folder first. Null if the dialog was closed. */
type LibraryActions = {
  [A in ZoteroAction]: { params: Params<`zotero.${A}`>; result: RpcResultOf<`zotero.${A}`> };
} & {
  attach: { params: Omit<Params<"library.attachment.import">, "file">; result: LibraryAttachment | null };
  publish: { params: Omit<Params<"manuscript.export">, "dest">; result: Publication | null };
};
export type LibraryAction = keyof LibraryActions;
export type LibraryParams<A extends LibraryAction> = LibraryActions[A]["params"];
export type LibraryResult<A extends LibraryAction> = LibraryActions[A]["result"];

/** What the desktop app has got from the host. Fails with the failure of the host, as a request over the WebSocket does. */
function resultOf<T>(answer: DesktopAnswer<T>): T {
  if (answer.ok === false) throw new ClientRpcError(answer.failure);
  return answer.result;
}

/**
 * Asks the desktop app for a library action that only a local client may ask the host for: Zotero, a PDF of this computer,
 * a publication.
 */
export async function desktopLibrary<A extends LibraryAction>(
  projectId: string,
  action: A,
  params: LibraryParams<A>,
): Promise<LibraryResult<A>> {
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

/** Saves the report of a comparison, with a token also the table of its changed rows. Empty if the dialog was closed. */
export async function saveComparison(projectId: string, markdown: string, json: string, token?: string | null) {
  return resultOf(await window.adeptDesktop!.saveComparison!(projectId, markdown, json, token));
}
