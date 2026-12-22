import { manuscriptTree, displayFormula } from "../../../packages/contracts/src/paper.ts";
import type { ManuscriptDocument } from "../../../packages/contracts/src/paper.ts";

/** The mdast fields that render() reads, in a tree from manuscriptTree(). Text and math nodes carry a value. */
type TexNode = {
  type: string;
  value?: string;
  depth?: number;
  ordered?: boolean | null;
  align?: (string | null)[] | null;
  children?: TexNode[];
  position?: { start: { offset?: number } };
};

export const escapeTex = (s: string) =>
  s
    .replace(
      /[\\{}%$#&_~^]/g,
      c =>
        ({
          "\\": "\\textbackslash{}",
          "~": "\\textasciitilde{}",
          "^": "\\textasciicircum{}",
        })[c] ?? "\\" + c,
    )
    .replace(/\u00a0/g, "~");
const classes = {
  article: "{article}",
  report: "{report}",
  ieee: "[journal]{IEEEtran}",
  conference: "[conference]{IEEEtran}",
  aps: "[aps,twocolumn]{revtex4-2}",
  preprint: "[aps,preprint]{revtex4-2}",
  springer: "[pdflatex,sn-mathphys-num]{sn-jnl}",
  elsevier: "[preprint]{elsarticle}",
};
const commands = new Set(
  "alpha beta gamma delta epsilon theta lambda mu sigma phi omega Omega pi tau Delta Gamma Sigma sqrt frac sum prod int infty left right sin cos tan log exp cdot times pm approx le ge neq partial nabla mathrm mathbf text".split(
    " ",
  ),
);
function math(s: string) {
  let depth = 0;
  for (const c of s) {
    if (c === "{") depth++;
    if (c === "}") depth--;
    if (depth < 0 || depth > 32) throw Error("Unbalanced formula");
  }
  const tail = s.replace(/\\([a-zA-Z]+)/g, (cmd, key) => (commands.has(key) ? "" : cmd));
  if (s.includes("^^") || depth || !/^[\p{L}\p{N}\s.,:+*/()=<>^_{}|\[\]-]*$/u.test(tail))
    throw Error("Unsupported formula");
  return s;
}

type Reference = {
  citeKey: string;
  title: string;
  authors: string;
  year: string;
  doi?: string;
  journal?: string;
};
export function paperTex(doc: ManuscriptDocument, warning = "", references: Reference[] = [], assets = "") {
  const keys = new Map(references.map((ref, i) => [ref.citeKey, "source" + (i + 1)]));
  function cited(s: string) {
    let text = "",
      start = 0;
    for (const match of s.matchAll(/\[@([\p{L}\p{N}_.-]+)(?:,\s*([^\]\n]+))?\]/gu)) {
      const key = keys.get(match[1]);
      if (!key) continue;
      text +=
        escapeTex(s.slice(start, match.index)) +
        "\\cite" +
        (match[2] ? "[" + escapeTex(match[2]) + "]" : "") +
        "{" +
        key +
        "}";
      start = match.index + match[0].length;
    }
    return text + escapeTex(s.slice(start));
  }
  const bibliography = references.length
    ? "\n\\begin{thebibliography}{" +
      references.length +
      "}\n" +
      references
        .map(
          ref =>
            "\\bibitem{" +
            keys.get(ref.citeKey) +
            "} " +
            escapeTex([ref.authors, ref.title, ref.journal, ref.year, ref.doi].filter(Boolean).join(". ")),
        )
        .join("\n") +
      "\n\\end{thebibliography}\n"
    : "";
  const text = doc.text;
  // Parse math from original source so Markdown cannot remove TeX escapes.
  function render(n: TexNode): string {
    if (n.type === "text") return cited(n.value ?? "");
    if (n.type === "math" || n.type === "inlineMath") {
      const value = n.value ?? "";
      if (!displayFormula(text, n)) return "\\(" + math(value) + "\\)";
      const tag = /\\tag\{([1-9]\d{0,6})\}\s*$/.exec(value);
      const expression = tag ? math(value.slice(0, tag.index)) : math(value);
      return "\\[" + expression + (tag ? "\\tag{" + tag[1] + "}" : "") + "\\]";
    }
    if (n.type === "table") {
      // A gfm table always has `align` (one entry per column) and rows.
      const align = n.align ?? [];
      const layout = align.map(a => (a === "right" ? "r" : a === "center" ? "c" : "l")).join("");
      const rows = (n.children ?? []).map(
        (row, i) =>
          align
            .map((_, j) => {
              const node = row.children?.[j];
              const cell = node ? render(node) : "";
              return i === 0 ? "\\textbf{" + cell + "}" : cell;
            })
            .join(" & ") +
          " \\\\" +
          (i === 0 ? " \\hline" : ""),
      );
      // A tabular is unbreakable. Keep short groups together, repeat headings
      // and allow TeX to choose a column/page break between groups.
      const count = Math.max(1, Math.ceil((rows.length - 1) / 16));
      const stride = Math.ceil((rows.length - 1) / count);
      return Array.from({ length: count }, (_, i) => {
        const body = [rows[0], ...rows.slice(1 + i * stride, 1 + (i + 1) * stride)].join("\n");
        const grid = "\\begin{tabular}{" + layout + "}\n" + body + "\n\\end{tabular}";
        return (
          "\\par\\smallskip\\noindent\\sbox{\\adeptMarkdownTable}{" +
          grid +
          "}" +
          "\\ifdim\\wd\\adeptMarkdownTable>\\linewidth\\resizebox{\\linewidth}{!}{\\usebox{\\adeptMarkdownTable}}" +
          "\\else\\usebox{\\adeptMarkdownTable}\\fi\\par\\smallskip\n"
        );
      }).join("\\allowbreak\n");
    }
    const body = n.children?.map(render).join("") ?? escapeTex(n.value ?? "");
    switch (n.type) {
      case "heading":
        return (
          "\\" +
          ["section", "subsection", "subsubsection", "paragraph"][Math.min((n.depth ?? 1) - 1, 3)] +
          "{" +
          body +
          "}\n"
        );
      case "paragraph":
        return body + "\n\n";
      case "strong":
        return "\\textbf{" + body + "}";
      case "emphasis":
        return "\\emph{" + body + "}";
      case "inlineCode":
      case "code":
        return "\\texttt{" + body + "}";
      case "list":
      case "blockquote": {
        const env = n.type === "blockquote" ? "quote" : n.ordered ? "enumerate" : "itemize";
        return "\\begin{" + env + "}\n" + body + "\\end{" + env + "}\n";
      }
      case "listItem":
        return "\\item " + body;
      default:
        return body;
    }
  }
  const meta = "\\title{" + escapeTex(doc.title) + "}\n\\author{" + escapeTex(doc.authors) + "}\n";
  const front =
    doc.template === "elsevier" ? "\\begin{frontmatter}\n" + meta + "\\end{frontmatter}" : meta + "\\maketitle";
  return (
    "\\documentclass" +
    classes[doc.template] +
    "\n" +
    "\\usepackage{amsmath,graphicx,fontspec}\n" +
    "\\IfFileExists{PT_Serif-Web-Regular.ttf}{\\setmainfont{PT_Serif-Web-Regular.ttf}[BoldFont=PT_Serif-Web-Bold.ttf,ItalicFont=PT_Serif-Web-Italic.ttf,BoldItalicFont=PT_Serif-Web-BoldItalic.ttf]}{}\n" +
    "\\newsavebox{\\adeptMarkdownTable}\n" +
    (doc.template === "springer" ? "\\newsavebox{\\adeptTable}\n" : "") +
    "\\begin{document}\n" +
    (doc.language === "ru"
      ? "\\def\\figurename{Рисунок}\\def\\tablename{Таблица}\\def\\refname{Литература}\\def\\bibname{Литература}\n"
      : "") +
    (doc.template === "article" || doc.template === "report" ? "\\date{}\n" : "") +
    front +
    "\n" +
    escapeTex(warning) +
    render(manuscriptTree(text)) +
    assets +
    "\n" +
    bibliography +
    "\\end{document}\n"
  );
}
