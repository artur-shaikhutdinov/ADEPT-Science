import React from "react";
import type {} from "mdast-util-math";
import katex from "katex";
import { manuscriptTree, displayFormula } from "../../../../packages/contracts/src/paper.ts";
import "./papers.css";

type MdRoot = ReturnType<typeof manuscriptTree>;
type MdNode = MdRoot | MdRoot["children"][number];
type MdRow = Extract<MdNode, { type: "table" }>["children"][number];
export const Preview = React.memo(function Preview({ source }: { source: string }) {
  function render(n: MdNode, i: number): React.ReactNode {
    if (n.type === "math" || n.type === "inlineMath")
      return (
        <span
          key={i}
          dangerouslySetInnerHTML={{
            __html: katex.renderToString(n.value, {
              trust: false,
              throwOnError: false,
              displayMode: displayFormula(source, n),
              maxExpand: 300,
              maxSize: 10,
            }),
          }}
        />
      );
    if (n.type === "table") {
      const cells = (r: MdRow, header: boolean) =>
        n.align?.map((align, j) =>
          React.createElement(
            header ? "th" : "td",
            { key: j, scope: header ? "col" : undefined, style: { textAlign: align ?? "left" } },
            r.children[j]?.children.map(render),
          ),
        );
      return (
        <table key={i}>
          <thead>
            <tr>{cells(n.children[0], true)}</tr>
          </thead>
          <tbody>
            {n.children.slice(1).map((r, k) => (
              <tr key={k}>{cells(r, false)}</tr>
            ))}
          </tbody>
        </table>
      );
    }
    const tag =
      (
        {
          root: "div",
          paragraph: "p",
          heading: "h" + (n.type === "heading" ? n.depth : ""),
          emphasis: "em",
          strong: "strong",
          list: n.type === "list" && n.ordered ? "ol" : "ul",
          listItem: "li",
          blockquote: "blockquote",
          code: "pre",
          inlineCode: "code",
          break: "br",
        } as Record<string, string>
      )[n.type] || "span";
    const content = "children" in n ? n.children.map(render) : "value" in n ? n.value : "alt" in n ? n.alt : undefined;
    return React.createElement(tag, { key: i }, content);
  }
  try {
    return <div className="p-preview">{render(manuscriptTree(source), 0)}</div>;
  } catch {
    return <pre className="p-preview">{source}</pre>;
  }
});
