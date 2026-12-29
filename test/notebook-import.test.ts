import assert from "node:assert/strict";
import test from "node:test";
import { inspectNotebook } from "../packages/contracts/src/notebook.ts";

const code = {
  cell_type: "code",
  id: "a",
  metadata: { trusted: true },
  source: ["k=4\n", "print(k)"],
  execution_count: 1,
  outputs: [
    { output_type: "display_data", data: { "text/html": "<script>throw 1</script>", "text/plain": ["4", "\n"] } },
    { output_type: "display_data", data: { "application/javascript": "throw 2" } },
    { output_type: "stream", name: "stdout", text: ["a", "b"] },
    { output_type: "widget-x", data: { "custom/vendor": { key: 1 } } },
  ],
};
function encode(cells: unknown[]) {
  return Buffer.from(
    "\ufeff" +
      JSON.stringify({ cells, metadata: { vendor: { extension: "α" } }, nbformat: 4, nbformat_minor: 5 }, null, 2) +
      "\r\n",
  );
}
test("ipynb inspection exposes static text only and retains original bytes independently", () => {
  const bytes = encode([
    code,
    {
      cell_type: "markdown",
      source: "![x](attachment:x)",
      metadata: {},
      id: "m",
      attachments: { x: { "image/png": "aA==" } },
    },
  ]);
  const original = Buffer.from(bytes);
  const view = inspectNotebook(bytes);
  bytes.fill(0);
  assert.equal(view.cells[0].source, "k=4\nprint(k)");
  assert.equal(view.cells[0].provenance, "unknown");
  assert.deepEqual(view.cells[0].outputs, ["4\n", undefined, "ab", undefined]);
  view.exportOriginal().fill(0);
  assert.deepEqual(Buffer.from(view.exportOriginal()), original);
});
test("reject ambiguous identities, unsupported formats and invalid input", () => {
  assert.throws(() => inspectNotebook(encode([code, code])), /Duplicate/);
  assert.throws(() => inspectNotebook(Buffer.from('{"nbformat":3,"nbformat_minor":0,"metadata":{},"cells":[]}')));
  assert.throws(() => inspectNotebook(encode([{ ...code, source: [false] }])));
  assert.throws(() => inspectNotebook(Uint8Array.of(255)));
});
