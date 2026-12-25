/**
 * What a Windows notification of an approval says (#111). The text of the agent is not trusted: it stands in quotes
 * under a label of ours, on one paragraph, and the user is offered to allow a request only if all of it can be read.
 */
export type ToastAction = "allow-once" | "allow-session" | "deny" | "open";
export type ToastButton = { action: ToastAction; label: string };
export type ToastLine = { label: string; text: string };

/**
 * Windows 11 shows twelve lines of the text below the project, however long that is, and cuts off the rest. In its
 * notification list it keeps the line breaks of the banner, but shows only the left 91 % of each line: the ends of the
 * lines are missing there without a mark. So the text gets a column of 88 %, with 35 or more narrow letters in a line
 * (measured with real notifications, 2026-12). We stay below that, because it is not promised anywhere: seven lines of
 * the agent, and two of ours, which are the labels of tool and request, or the label of the request and the kind.
 */
const COLUMN = 88;
const LINES = 7;
const LINE_UNITS = 32;
const TOOL_LINES = 2;

const NARROW = /[ a-ln-vx-z0-9!"'(),./:;?[\]^`{|}*\\$#_а-еийклнопрстухчьэяё-]/;
/** 1 for a letter as wide as "n" at most, 2 for the others up to "W" and "漢", 3 for an emoji. */
const units = (char: string) => (NARROW.test(char) ? 1 : char.length > 1 ? 3 : 2);

/** On how many lines the text comes, if a word that does not fit goes to the next one. */
export function lineCount(text: string, lineUnits = LINE_UNITS): number {
  let lines = 1;
  let used = 0;
  for (const word of text.split(/(?<= )/)) {
    let width = 0;
    for (const char of word) width += units(char);
    if (used && used + width > lineUnits) {
      lines++;
      used = 0;
    }
    for (; width > lineUnits; width -= lineUnits) lines++;
    used += width;
  }
  return lines;
}

/**
 * The text on one paragraph, a line break as "⏎". Not `exact` if something in it is not shown as it is: control,
 * direction and invisible characters, odd spaces, or several spaces in a row, which could push a text to a new line.
 */
export function readable(raw: string): { text: string; exact: boolean } {
  const marked = raw.replace(/\r?\n/g, " ⏎ ");
  const text = marked
    .replace(/[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu, " ")
    .replace(/\p{Zs}+/gu, " ")
    .trim();
  return { text, exact: !!text && text === marked && !raw.includes("⏎") };
}

function fit(text: string, lines: number, lineUnits: number): { text: string; whole: boolean } {
  if (lineCount(`“${text}”`, lineUnits) <= lines) return { text: `“${text}”`, whole: true };
  const chars = [...text];
  let low = 0;
  let high = chars.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (lineCount(`“${chars.slice(0, middle).join("")}”…`, lineUnits) <= lines) low = middle;
    else high = middle - 1;
  }
  return { text: `“${chars.slice(0, low).join("").trimEnd()}”…`, whole: false };
}

/**
 * Tool and request as they are shown, and whether that is all of them. An ACP agent gives one text as both, the host puts
 * at most a mark like "[Plan Gate]" before it; then there is no `tool` of its own, and the kind is
 * shown. `textScale`: the text size of Windows.
 */
export function approvalToast(raw: { tool: string; summary: string; kind?: string | null }, textScale = 1) {
  const scale = Math.max(1, textScale);
  const lines = Math.max(2, Math.floor(LINES / scale));
  const lineUnits = Math.floor(LINE_UNITS / scale);
  const tool = readable(raw.tool);
  const summary = readable(raw.summary);
  const twice = summary.text.replace(/^\[[\w ]+\] /, "") === tool.text;
  const shownTool = twice ? null : fit(tool.text, Math.min(TOOL_LINES, lines - 1), lineUnits);
  const request = fit(summary.text, lines - (shownTool ? lineCount(shownTool.text, lineUnits) : 0), lineUnits);
  return {
    tool: shownTool?.text ?? null,
    request: request.text,
    kind: (twice && raw.kind) || null,
    complete: tool.exact && summary.exact && (shownTool?.whole ?? true) && request.whole,
  };
}

const xml = (text: string) =>
  text
    .replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`)
    .replace(/[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, " ");

const STYLES: Partial<Record<ToastAction, string>> = { "allow-once": "Success", deny: "Critical" };

/** https://learn.microsoft.com/windows/apps/design/shell/tiles-and-notifications/toast-schema */
export function toastXml(
  token: string,
  toast: { title: string; body: string; lines?: readonly ToastLine[]; kind?: string | null; reason?: string },
  buttons: readonly ToastButton[],
): string {
  const details = (toast.lines ?? []).map(
    line =>
      `<text hint-style="captionSubtle">${xml(line.label)}</text><text hint-style="body" hint-wrap="true">${xml(line.text)}</text>`,
  );
  // The last line, without a wrap: if Windows shows less than we count on, it is this line that goes, not the request.
  if (toast.kind) details.push(`<text hint-style="captionSubtle">${xml(toast.kind)}</text>`);
  const actions = buttons.map(({ action, label }) => {
    const style = STYLES[action] ? ` hint-buttonStyle="${STYLES[action]}"` : "";
    // Electron hands on only arguments that say "type=action".
    return `<action content="${xml(label)}" arguments="type=action&amp;action=${action}&amp;tag=${token}"${style}/>`;
  });
  return [
    `<toast launch="type=click&amp;tag=${token}" useButtonStyle="true"><visual><binding template="ToastGeneric">`,
    `<text>${xml(toast.title)}</text>`,
    toast.body && `<text>${xml(toast.body)}</text>`,
    details.length &&
      `<group><subgroup hint-weight="${COLUMN}">${details.join("")}</subgroup><subgroup hint-weight="${100 - COLUMN}"/></group>`,
    `</binding></visual>`,
    actions.length && "<actions>",
    actions.length && toast.reason && `<input id="reason" type="text" placeHolderContent="${xml(toast.reason)}"/>`,
    ...actions,
    actions.length && "</actions>",
    "</toast>",
  ]
    .filter(Boolean)
    .join("");
}
