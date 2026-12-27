import type { LibraryPage } from "../../../../packages/contracts/src/index.ts";
import type { Params, Send } from "./dispatcher.ts";

/** A page of the sources that a search finds. Without `limit` the host would answer with a list of all. */
export async function libraryPage(
  send: Send,
  query: Params<"library.search"> & { limit: number },
): Promise<LibraryPage> {
  const found = await send("library.search", query);
  return Array.isArray(found) ? { items: found, offset: 0, total: found.length, librarySize: found.length } : found;
}
