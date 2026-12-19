// Bibliographic imports parse local text only.
export default function offline() {
  throw new Error("Synchronous network requests disabled for BibTeX");
}
offline.Headers = globalThis.Headers;
