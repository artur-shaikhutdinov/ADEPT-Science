// Preserve each input entry alongside Citation.js's resolved, standalone export.
// A file may use @string macros shared by several entries.
export function originalRecords(text: string) {
  const records = new Map<string, string>();
  const start = /@([A-Za-z]+)\s*([({])/g;
  let match: RegExpExecArray | null;
  while ((match = start.exec(text))) {
    const pos = start.lastIndex;
    const close = match[2] === "(" ? ")" : "}";
    let braces = 0,
      quoted = false,
      i = pos;
    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === "{") {
        braces++;
        continue;
      }
      if (ch === "}" && braces) {
        braces--;
        continue;
      }
      if (!braces && ch === '"') quoted = !quoted;
      if (!braces && !quoted && ch === close) break;
    }
    if (i === text.length) break;
    start.lastIndex = i + 1;
    if (/^(?:string|preamble|comment)$/i.test(match[1])) continue;
    const comma = text.indexOf(",", pos);
    if (comma < pos || comma > i) continue;
    const key = text.slice(pos, comma).trim();
    if (records.has(key)) throw Error("Duplicate BibTeX key " + key);
    records.set(key, text.slice(match.index, i + 1));
  }
  return records;
}
