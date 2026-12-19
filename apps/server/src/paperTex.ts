import { fromMarkdown } from "mdast-util-from-markdown";
import type { ManuscriptDocument } from "../../../packages/contracts/src/paper.ts";

export const escapeTex = (s: string) =>
  s.replace(
    /[\\{}%$#&_~^]/g,
    (c) =>
      ({
        "\\": "\\textbackslash{}",
        "~": "\\textasciitilde{}",
        "^": "\\textasciicircum{}",
      })[c] ?? "\\" + c,
  );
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
  const tail = s.replace(/\\([a-zA-Z]+)/g, (cmd, key) =>
    commands.has(key) ? "" : cmd,
  );
  if (
    s.includes("^^") ||
    depth ||
    !/^[\p{L}\p{N}\s.,:+*/()=<>^_{}|\[\]-]*$/u.test(tail)
  )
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
export function paperTex(
  doc: ManuscriptDocument,
  warning = "",
  references: Reference[] = [],
  assets = "",
) {
  const keys = new Map(
    references.map((ref, i) => [ref.citeKey, "source" + (i + 1)]),
  );
  function cited(s: string) {
    let text = "",
      start = 0;
    for (const match of s.matchAll(
      /\[@([\p{L}\p{N}_.-]+)(?:,\s*([^\]\n]+))?\]/gu,
    )) {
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
          (ref) =>
            "\\bibitem{" +
            keys.get(ref.citeKey) +
            "} " +
            escapeTex(
              [ref.authors, ref.title, ref.journal, ref.year, ref.doi]
                .filter(Boolean)
                .join(". "),
            ),
        )
        .join("\n") +
      "\n\\end{thebibliography}\n"
    : "";
  const text = doc.text;
  // Parse math from original source so Markdown cannot remove TeX escapes.
  function render(n: any): string {
    const raw = text.slice(n.position.start.offset, n.position.end.offset);
    if (n.type === "text") {
      let start = 0,
        result = "";
      for (const m of raw.matchAll(/(\${1,2})([^$]+?)\1/g)) {
        result += cited(raw.slice(start, m.index));
        result +=
          m[1] === "$$"
            ? "\\[" + math(m[2]) + "\\]"
            : "\\(" + math(m[2]) + "\\)";
        start = m.index + m[0].length;
      }
      return result + cited(raw.slice(start));
    }
    const body = n.children?.map(render).join("") ?? escapeTex(n.value ?? "");
    switch (n.type) {
      case "heading":
        return (
          "\\" +
          ["section", "subsection", "subsubsection", "paragraph"][
            Math.min(n.depth - 1, 3)
          ] +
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
        const env =
          n.type === "blockquote"
            ? "quote"
            : n.ordered
              ? "enumerate"
              : "itemize";
        return "\\begin{" + env + "}\n" + body + "\\end{" + env + "}\n";
      }
      case "listItem":
        return "\\item " + body;
      default:
        return body;
    }
  }
  const meta =
    "\\title{" +
    escapeTex(doc.title) +
    "}\n\\author{" +
    escapeTex(doc.authors) +
    "}\n";
  const front =
    doc.template === "elsevier"
      ? "\\begin{frontmatter}\n" + meta + "\\end{frontmatter}"
      : meta + "\\maketitle";
  return (
    "\\documentclass" +
    classes[doc.template] +
    "\n" +
    "\\usepackage{amsmath,graphicx,fontspec}\n" +
    "\\IfFileExists{PT_Serif-Web-Regular.ttf}{\\setmainfont{PT_Serif-Web-Regular.ttf}[BoldFont=PT_Serif-Web-Bold.ttf,ItalicFont=PT_Serif-Web-Italic.ttf,BoldItalicFont=PT_Serif-Web-BoldItalic.ttf]}{}\n" +
    (doc.template === "springer" ? "\\newsavebox{\\adeptTable}\n" : "") +
    "\\begin{document}\n" +
    (doc.language === "ru"
      ? "\\def\\figurename{Рисунок}\\def\\tablename{Таблица}\\def\\refname{Литература}\\def\\bibname{Литература}\n"
      : "") +
    (doc.template === "article" || doc.template === "report"
      ? "\\date{}\n"
      : "") +
    front +
    "\n" +
    escapeTex(warning) +
    render(fromMarkdown(text)) +
    assets +
    "\n" +
    bibliography +
    "\\end{document}\n"
  );
}
