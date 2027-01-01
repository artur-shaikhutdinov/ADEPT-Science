import assert from "node:assert/strict";
import test from "node:test";
import { inspectNotebook, parameterSource, insertParameter } from "../packages/contracts/src/notebook.ts";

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
test("native plot output accepts only validated data and keeps unknown MIME inert", () => {
  const axis = { semanticId: "x", label: "x", unit: "1" };
  const chart = {
    schema: "adept.plot.v1",
    title: "Trace",
    xAxis: axis,
    yAxis: axis,
    series: [{ id: "a", label: "a", x: [1], y: [2] }],
  };
  const output = (payload: unknown) => ({
    output_type: "display_data",
    data: { "application/vnd.adept.plot+json": payload, "text/html": "<script/>" },
  });
  const [cell] = inspectNotebook(
    encode([
      {
        ...code,
        outputs: [
          output({ ...chart, series: [] }),
          output(chart),
          { output_type: "error", ename: "ValueError", evalue: "bad input" },
        ],
      },
    ]),
  ).cells;
  assert.deepEqual(cell.plots, [{ position: 1, plot: chart }]);
  assert.deepEqual(cell.outputs, [undefined, undefined, "ValueError: bad input"]);
});
test("reject ambiguous identities, unsupported formats and invalid input", () => {
  assert.throws(() => inspectNotebook(encode([code, code])), /Duplicate/);
  assert.throws(() => inspectNotebook(Buffer.from('{"nbformat":3,"nbformat_minor":0,"metadata":{},"cells":[]}')));
  assert.throws(() => inspectNotebook(encode([{ ...code, source: [false] }])));
  assert.throws(() => inspectNotebook(Uint8Array.of(255)));
});

test("widget cell preview restricts generated code and clears stale results only in the new draft", () => {
  const spec = { kind: "Checkbox" as const, description: "Ignored", variable: "include_error", value: true };
  assert.equal(parameterSource(spec), "include_error.value = True");
  assert.throws(() => parameterSource({ ...spec, variable: "print(1)" }));
  assert.throws(() =>
    parameterSource({ kind: "IntSlider", variable: "s", min: 0, max: 2, value: 3, step: 1, description: "" }),
  );
  const bytes = encode([code]);
  const after = JSON.parse(new TextDecoder().decode(insertParameter(bytes, 0, spec, "new")));
  assert.equal(after.cells[1].source, parameterSource(spec));
  assert.equal(after.cells[0].outputs.length, 0);
  assert.equal(inspectNotebook(bytes).cells[0].outputs.length, 4);
  assert.throws(() => insertParameter(bytes, 1, spec, "new"));
});

test("Plotly scatter uses numeric coordinates only and rejects ambiguous axes or active content", () => {
  const scatter = {
    type: "scatter",
    mode: "markers",
    x: [1, 2],
    y: [4, 5],
    error_y: { type: "data", array: [0.2, 0.3] },
  };
  const plot = (tr: object) => ({
    output_type: "display_data",
    data: { "application/vnd.plotly.v1+json": { data: [tr], layout: { template: {}, title: { text: "Sample" } } } },
  });
  const bytes = encode([
    {
      ...code,
      outputs: [
        plot(scatter),
        plot({ ...scatter, yaxis: "y2" }),
        plot({ ...scatter, x: ["foo", "bar"] }),
        plot({ ...scatter, type: "surface" }),
        plot({ ...scatter, transforms: [] }),
      ],
    },
  ]);
  const view = inspectNotebook(bytes);
  assert.equal(view.cells[0].plots.length, 1);
  const item = view.cells[0].plots[0];
  assert.equal("style" in item && item.style, "dots");
  assert.equal(item.plot.title, "Sample");
  assert.deepEqual(item.plot.series[0].yErr, [0.2, 0.3]);
  assert.deepEqual(Buffer.from(view.exportOriginal()), bytes);
});
