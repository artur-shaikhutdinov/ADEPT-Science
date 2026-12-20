import { test } from "node:test";
import assert from "node:assert/strict";
import { manuscriptTree, previewSource, scan, manuscriptOutline } from "../packages/contracts/src/paper.ts";
import { paperTex } from "../apps/server/src/paperTex.ts";
const sample = { title: "Table", authors: "", language: "en" as const, template: "article" as const };
test("Manuscript preview substitutes repeated insertions only outside literal code", () => {
  const token = "{{result:period}}",
    literal = String.fromCharCode(96);
  const example = literal + token + literal + "\n\n~~~\n" + token + "\n~~~";
  const source = token + " " + example + "\n\n" + token;
  assert.equal(previewSource(source, [{ raw: token, value: "π s" }]), "π s " + example + "\n\nπ s");
  assert.equal(scan(source).length, 2);
});
test("Shared Markdown tree preserves formula subscripts and GFM table alignment, including missing cells", () => {
  const text = String.raw`| Method | $x_1 + x_2$ | Note |
|:---|---:|:---:|
| **A** | 25% | A & B |
| B | 4 |

$$
\frac{x_1}{x_2}
$$`;
  assert.deepEqual(
    manuscriptTree(text).children.map(x => x.type),
    ["table", "math"],
  );
  const tex = paperTex({ ...sample, text });
  assert.ok(tex.includes("\\begin{tabular}{lrc}"));
  assert.ok(tex.includes("\\(x_1 + x_2\\)"));
  assert.ok(tex.includes("25\\% & A \\& B"));
  assert.ok(tex.includes("B & 4 &  \\\\"));
  assert.ok(tex.includes("\\[\\frac{x_1}{x_2}\\]"));
  assert.throws(() => paperTex({ ...sample, text: text.replace("25%", "$\\input{file}$") }), /Unsupported/);
  assert.deepEqual(
    scan(text)
      .filter(t => t.type === "number")
      .map(t => t.raw),
    ["1", "2", "25%", "4", "1", "2"],
  );
});

test("Outline positions point to source headings and skip literal citations", () => {
  const text =
    "# First **section**\n\n~~" +
    "~\n## False\n[@fake]\n~~~\n\n## Итоги\n\n{{figure:signal}} [@source, p. 1] {{table:data}}";
  const view = manuscriptOutline(text);
  assert.deepEqual(view.headings, [
    { label: "First section", at: 0, depth: 1 },
    { label: "Итоги", depth: 2, at: text.indexOf("## Итоги") },
  ]);
  assert.deepEqual([view.words, view.figures, view.citations, view.tables], [3, 1, 1, 1]);
});

test("Long Markdown tables repeat headers, preserve order and avoid a single unbreakable box", () => {
  const text =
    "| Signal | Trial |\n|---|---|\n" + Array.from({ length: 96 }, (_, i) => "| Sample | " + i + " |").join("\n");
  const tex = paperTex({ ...sample, text });
  assert.equal(tex.match(/\\begin\{tabular\}/g)?.length, 6);
  assert.equal(tex.match(/\\textbf\{Trial\}/g)?.length, 6);
  assert.deepEqual(
    Array.from(tex.matchAll(/Sample & (\d+)/g), m => Number(m[1])),
    Array.from({ length: 96 }, (_, i) => i),
  );
});
