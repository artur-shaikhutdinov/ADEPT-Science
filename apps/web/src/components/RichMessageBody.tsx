import React from "react";
import type { Translate } from "../i18n/index.ts";
import { MathBlock } from "./MathBlock.tsx";

type Props = {
  t: Translate;
  text: string;
  onOpenEvidence?: (attemptId: string) => void;
};

type Block =
  | { kind: "code"; lang: string; content: string }
  | { kind: "math"; tex: string }
  | { kind: "heading"; level: number; content: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "paragraph"; content: string };

function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n/g, "\n").split("\n");
  const blocks: Block[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // Fenced code block ```lang
    const fence = line.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
    if (fence) {
      const lang = fence[1] || "";
      const buf: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith("```")) {
        buf.push(lines[i]);
        i++;
      }
      if (i < lines.length) i++;
      blocks.push({ kind: "code", lang, content: buf.join("\n") });
      continue;
    }

    // Display math block $$...$$ or \[...\]
    const trimmed = line.trim();
    if (trimmed.startsWith("$$")) {
      if (trimmed.length > 4 && trimmed.endsWith("$$")) {
        blocks.push({ kind: "math", tex: trimmed.slice(2, -2).trim() });
        i++;
        continue;
      }
      const buf: string[] = [trimmed.slice(2)];
      i++;
      while (i < lines.length) {
        const cur = lines[i];
        const endIdx = cur.indexOf("$$");
        if (endIdx >= 0) {
          buf.push(cur.slice(0, endIdx));
          i++;
          break;
        }
        buf.push(cur);
        i++;
      }
      blocks.push({ kind: "math", tex: buf.join("\n").trim() });
      continue;
    }

    if (trimmed.startsWith("\\[")) {
      if (trimmed.endsWith("\\]") && trimmed.length > 4) {
        blocks.push({ kind: "math", tex: trimmed.slice(2, -2).trim() });
        i++;
        continue;
      }
      const buf: string[] = [trimmed.slice(2)];
      i++;
      while (i < lines.length) {
        const cur = lines[i];
        const endIdx = cur.indexOf("\\]");
        if (endIdx >= 0) {
          buf.push(cur.slice(0, endIdx));
          i++;
          break;
        }
        buf.push(cur);
        i++;
      }
      blocks.push({ kind: "math", tex: buf.join("\n").trim() });
      continue;
    }

    if (!trimmed) {
      i++;
      continue;
    }

    // Heading
    const heading = line.match(/^(#{1,4})\s+(.+)$/);
    if (heading) {
      blocks.push({ kind: "heading", level: heading[1].length, content: heading[2].trim() });
      i++;
      continue;
    }

    // Unordered or ordered list
    if (/^\s*[-*]\s+/.test(line) || /^\s*\d+\.\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items: string[] = [];
      while (i < lines.length) {
        const m = ordered ? lines[i].match(/^\s*\d+\.\s+(.+)$/) : lines[i].match(/^\s*[-*]\s+(.+)$/);
        if (!m) break;
        items.push(m[1]);
        i++;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    // Paragraph until blank line or next block marker
    const para: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !lines[i].startsWith("```") &&
      !lines[i].trim().startsWith("$$") &&
      !lines[i].trim().startsWith("\\[") &&
      !/^#{1,4}\s+/.test(lines[i]) &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    blocks.push({ kind: "paragraph", content: para.join("\n") });
  }

  return blocks;
}

const INLINE_RE =
  /(`[^`\n]+`)|(\\\$)|(\$(?!\s)([^$\n]+?)(?<!\s)\$)|(\\\((.+?)\\\))|(<run:([A-Za-z0-9._-]+)\/>)|(<run\s+id="([^"]+)"[^>]*\/>)|(<file\s+path="([^"]+)"(?:\s+lines="([^"]+)")?[^>]*\/>)|(<claim:([A-Za-z0-9._-]+)\/>)|(<binding:([A-Za-z0-9._:/-]+)\/>)|(\*\*([^*\n]+)\*\*)|(\*([^*\n]+)\*)/g;

function renderInline(text: string, t: Translate, onOpenEvidence?: (attemptId: string) => void): React.ReactNode[] {
  const out: React.ReactNode[] = [];
  let last = 0;
  let key = 0;

  INLINE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = INLINE_RE.exec(text)) !== null) {
    if (m.index > last) {
      out.push(text.slice(last, m.index));
    }
    if (m[1]) {
      out.push(
        <code key={key++} className="rich-inline-code">
          {m[1].slice(1, -1)}
        </code>,
      );
    } else if (m[2]) {
      out.push("$");
    } else if (m[4]) {
      out.push(<MathBlock key={key++} tex={m[4]} display={false} />);
    } else if (m[6]) {
      out.push(<MathBlock key={key++} tex={m[6]} display={false} />);
    } else if (m[8] || m[10]) {
      const runId = m[8] || m[10];
      out.push(
        <button
          key={key++}
          type="button"
          className="pill accent rich-pill"
          data-testid={`inline-run-pill-${runId}`}
          title={`<run:${runId}/>`}
          onClick={() => onOpenEvidence?.(runId)}
        >
          {t("ref.run", { id: runId })}
        </button>,
      );
    } else if (m[12]) {
      const fpath = m[12];
      const flines = m[13];
      out.push(
        <span key={key++} className="pill mono rich-pill">
          {flines ? `${fpath}:${flines}` : fpath}
        </span>,
      );
    } else if (m[15]) {
      out.push(
        <span key={key++} className="pill accent rich-pill" title={`<claim:${m[15]}/>`}>
          {t("ref.claim", { id: m[15] })}
        </span>,
      );
    } else if (m[17]) {
      out.push(
        <span key={key++} className="pill rich-pill" title={`<binding:${m[17]}/>`}>
          {t("ref.binding", { id: m[17] })}
        </span>,
      );
    } else if (m[19]) {
      out.push(<strong key={key++}>{m[19]}</strong>);
    } else if (m[21]) {
      out.push(<em key={key++}>{m[21]}</em>);
    }
    last = INLINE_RE.lastIndex;
  }
  if (last < text.length) {
    out.push(text.slice(last));
  }
  return out;
}

export function RichMessageBody({ t, text, onOpenEvidence }: Props) {
  const blocks = React.useMemo(() => parseBlocks(text), [text]);
  if (!text) return null;

  return (
    <div className="rich-body">
      {blocks.map((b, idx) => {
        if (b.kind === "code") {
          return (
            <pre key={idx} className="rich-code">
              {b.lang && <div className="rich-code-lang">{b.lang}</div>}
              <code>{b.content}</code>
            </pre>
          );
        }
        if (b.kind === "math") {
          return <MathBlock key={idx} tex={b.tex} display />;
        }
        if (b.kind === "heading") {
          return (
            <div key={idx} className={`rich-heading h${b.level}`}>
              {renderInline(b.content, t, onOpenEvidence)}
            </div>
          );
        }
        if (b.kind === "list") {
          const Tag = b.ordered ? "ol" : "ul";
          return (
            <Tag key={idx} className="rich-list">
              {b.items.map((item, j) => (
                <li key={j}>{renderInline(item, t, onOpenEvidence)}</li>
              ))}
            </Tag>
          );
        }
        return (
          <p key={idx} className="rich-p">
            {renderInline(b.content, t, onOpenEvidence)}
          </p>
        );
      })}
    </div>
  );
}
