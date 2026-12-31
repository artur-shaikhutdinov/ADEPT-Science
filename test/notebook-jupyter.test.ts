import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { editNotebook, inspectNotebook, insertParameter } from "../packages/contracts/src/index.ts";

const python = process.env.ADEPT_TEST_NBFORMAT;
function reference(script: string, input?: Uint8Array) {
  const result = spawnSync(python!, ["-I", "-X", "utf8", "-c", "import nbformat as n, sys\n" + script], {
    input,
    windowsHide: true,
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr?.toString() || result.error?.message);
  return result.stdout;
}
for (const minor of [4, 5])
  test("Jupyter v4." + minor + " → ADEPT edit → Jupyter validation and readback", { skip: !python }, () => {
    const original = reference(String.raw`b = n.v4.new_notebook(metadata={"custom":{"language":"русский"}})
b.cells = [
  n.v4.new_code_cell("x = 1\nx", execution_count=1, outputs=[n.v4.new_output("stream", name="stdout", text="old\n")]),
  n.v4.new_markdown_cell("![a](attachment:a.png)", attachments={"a.png":{"image/png":"YQ=="}}),
  n.v4.new_code_cell("display(x)", outputs=[n.v4.new_output("display_data", data={"application/vnd.example+json":{"label":"α"}})])
]
b.nbformat_minor = ${minor}
if b.nbformat_minor < 5:
  for c in b.cells: del c["id"]
n.validate(b)
sys.stdout.write(n.writes(b))`);
    const book = inspectNotebook(original);
    assert.deepEqual(Buffer.from(book.exportOriginal()), original);
    const edited = editNotebook(original, new Map([[0, "x = 2\nx"]]), [{ kind: "raw", id: "note", source: "λ" }]);
    const changed = insertParameter(
      edited,
      0,
      { kind: "Checkbox", variable: "enabled", description: "", value: true },
      "control",
    );
    for (const [bytes, parameter] of [
      [edited, false],
      [changed, true],
    ] as const) {
      const exported = reference(
        String.raw`import json
raw = sys.stdin.read()
n.validate(json.loads(raw))
b = n.reads(raw, as_version=4)
assert b.cells[0].source == "x = 2\nx" and b.cells[0].execution_count is None and not b.cells[0].outputs
assert b.cells[-3].attachments["a.png"]["image/png"] == "YQ=="
assert b.cells[-1].source == "λ" and b.metadata.custom.language == "русский"
if len(b.cells) == 5:
  assert b.cells[1].metadata.tags == ["parameters"] and not b.cells[-2].outputs
else:
  assert b.cells[-2].outputs[0].data["application/vnd.example+json"]["label"] == "α"
sys.stdout.write(n.writes(b))`,
        bytes,
      );
      const back = inspectNotebook(exported);
      assert.equal(back.cells.length, parameter ? 5 : 4);
      assert.equal(back.cells[0].id, book.cells[0].id);
    }
  });
