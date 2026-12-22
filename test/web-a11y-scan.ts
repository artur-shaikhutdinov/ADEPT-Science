// UX-03 (#81): a small static scanner for JSX accessibility names. No dependency: it walks the source text.
//
// Limits (the rendered a11yScan in v05 covers what it can reach on the main screen):
// - A name from an expression (`aria-label={label}`) counts as a name even if it is undefined at run time, as in a
//   helper called without its label argument. Spread props are trusted.
// - Button content is judged only when it is plain text, icons (self-closing components, <svg>), lowercase elements,
//   or simple expressions: a string, `cond ? a : b` and `cond && a` with strings or icons as branches. Anything else
//   (a call such as {t("…")}, a variable, a .map) is taken as text the scanner cannot see, and passes.
// - Only <button> and components named *Button are scanned; other wrappers and role="button" elements are not.
import fs from "node:fs";
import path from "node:path";

export type JsxTag = { file: string; line: number; name: string; attrs: string; body: string; start: number };

/** Every .tsx file under `dir`. */
export function tsxFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...tsxFiles(full));
    else if (entry.name.endsWith(".tsx")) out.push(full);
  }
  return out.sort();
}

/** The index just past the `>` that closes the opening tag starting at `from` (`<name ...>`), skipping {...} and strings. */
function openTagEnd(src: string, from: number): number {
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < src.length; i++) {
    const c = src[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '"' || c === "'" || c === "`") quote = c;
    else if (c === "{") depth++;
    else if (c === "}") depth--;
    else if (c === ">" && depth === 0) return i + 1;
  }
  return -1;
}

/** Opening tags `<name ...>` (and their body up to `</name>`, when not self-closing) in one file. */
export function findTags(file: string, name: string): JsxTag[] {
  const src = fs.readFileSync(file, "utf8");
  const tags: JsxTag[] = [];
  const re = new RegExp(`<${name}(?=[\\s>/])`, "g");
  for (let m = re.exec(src); m; m = re.exec(src)) {
    const end = openTagEnd(src, m.index + 1);
    if (end < 0) continue;
    const attrs = src.slice(m.index + name.length + 1, end - 1);
    const selfClosing = attrs.trimEnd().endsWith("/");
    const close = selfClosing ? end : src.indexOf(`</${name}>`, end);
    tags.push({
      file,
      line: src.slice(0, m.index).split("\n").length,
      name,
      attrs,
      body: selfClosing || close < 0 ? "" : src.slice(end, close),
      start: m.index,
    });
  }
  return tags;
}

/** The attribute text with every {...} expression and string blanked out, so only top-level names remain. */
function topLevel(attrs: string): string {
  let out = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < attrs.length; i++) {
    const c = attrs[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === quote) quote = null;
      out += " ";
      continue;
    }
    if (depth === 0 && (c === '"' || c === "'" || c === "`")) quote = c;
    if (c === "{") {
      // Keep the marker of a top-level spread ({...props}) before blanking the expression.
      if (depth === 0 && /^\{\s*\.\.\./.test(attrs.slice(i))) out += "{...";
      depth++;
    } else if (c === "}") depth--;
    else if (depth === 0 && !quote) out += c;
  }
  return out;
}

const hasAttr = (attrs: string, attr: string) => new RegExp(`(^|\\s)${attr}=`).test(topLevel(attrs));
/** The attribute is there and not empty: `aria-label=""`, `{""}`, `{undefined}` and `{null}` name nothing. */
const hasName = (attrs: string, attr: string) =>
  hasAttr(attrs, attr) &&
  !new RegExp("(^|\\s)" + attr + "=(\"\"|''|\\{\\s*(\"\"|''|``|undefined|null)\\s*\\})").test(attrs);
/** A spread may carry the name; the scanner cannot tell, so it trusts it. */
const hasSpread = (attrs: string) => topLevel(attrs).includes("{...");

/** True when the tag starting at `start` sits inside an open <label>...</label>. */
function insideLabel(src: string, start: number): boolean {
  const before = src.slice(0, start);
  return before.lastIndexOf("<label") > before.lastIndexOf("</label>");
}

/** <select> elements with no aria-label, aria-labelledby, spread props or enclosing <label>. */
export function unnamedSelects(files: string[]): JsxTag[] {
  const out: JsxTag[] = [];
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    for (const tag of findTags(file, "select")) {
      if (hasName(tag.attrs, "aria-label") || hasName(tag.attrs, "aria-labelledby") || hasSpread(tag.attrs)) continue;
      if (insideLabel(src, tag.start)) continue;
      out.push(tag);
    }
  }
  return out;
}

const STRING = /(["'`])((?:(?!\1)[^\\]|\\.)*)\1/g;

/**
 * The text one {expression} shows in the worst case, "" for an icon or nothing, or null when the scanner cannot judge
 * it. Icons inside it were already removed, so `busy && <Spin />` arrives as `busy &&`.
 */
function expressionText(expr: string): string | null {
  const strings: string[] = [];
  const shape = expr.replace(STRING, (_, _q, text) => (strings.push(text), " S ")).trim();
  const branch = /^(S|)$/;
  const cond = /^[!\w.$\s()]+$/;
  const ternary = shape.match(/^([^?:]+)\?\s*(S|)\s*:\s*(S|)$/);
  const and = shape.match(/^([^?:&|]+)&&\s*(S|)$/);
  if (branch.test(shape)) return strings.join("");
  if (ternary && cond.test(ternary[1])) {
    // Each branch is shown on its own; the one without a letter or digit decides.
    return strings.find(t => !/[\p{L}\p{N}]/u.test(t)) ?? (strings.length < 2 ? "" : strings[0]);
  }
  if (and && cond.test(and[1])) return ""; // when the condition is false nothing is shown
  return null;
}

/**
 * The text a button shows once icons and markup are removed, or null when it shows something the scanner cannot
 * judge (see the limits at the top of the file).
 */
function visibleText(body: string): string | null {
  let text = body.replace(/\{\s*\/\*[^]*?\*\/\s*\}/g, "");
  text = text.replace(/<svg\b[^]*?<\/svg>/g, "");
  text = text.replace(/<[A-Z][\w.]*(\s[^]*?)?\/>/g, "");
  text = text.replace(/<\/?[a-z][\w-]*(\s[^<>{}]*)?\/?>/g, "");
  let unknown = false;
  text = text.replace(/\{([^{}]*)\}/g, (_, expr) => {
    const shown = expressionText(expr);
    if (shown === null) unknown = true;
    return shown ?? "";
  });
  if (unknown || /[{<]/.test(text)) return null;
  return text.replace(/\s+/g, "");
}

/**
 * <button> elements, and components named *Button with children, whose content is only icons or symbols (no letter or
 * digit) and that have no non-empty aria-label, aria-labelledby or title.
 */
export function unnamedIconButtons(files: string[]): JsxTag[] {
  const out: JsxTag[] = [];
  for (const file of files) {
    const src = fs.readFileSync(file, "utf8");
    const wrappers = [...new Set([...src.matchAll(/<([A-Z]\w*Button)(?=[\s>])/g)].map(m => m[1]))];
    for (const tag of ["button", ...wrappers].flatMap(name => findTags(file, name))) {
      if (["aria-label", "aria-labelledby", "title"].some(a => hasName(tag.attrs, a)) || hasSpread(tag.attrs)) continue;
      if (tag.name !== "button" && !tag.body) continue;
      const text = visibleText(tag.body);
      if (text !== null && !/[\p{L}\p{N}]/u.test(text)) out.push(tag);
    }
  }
  return out;
}

if (import.meta.main) {
  const files = tsxFiles(path.join(import.meta.dirname, "../apps/web/src"));
  const show = (t: JsxTag) => `${path.relative(process.cwd(), t.file)}:${t.line}`;
  console.log("selects:", unnamedSelects(files).map(show));
  console.log(
    "buttons:",
    unnamedIconButtons(files).map(t => show(t) + " " + t.body.trim().slice(0, 40)),
  );
}
