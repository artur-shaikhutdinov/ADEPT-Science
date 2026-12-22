// JSON-RPC lines as the mock agents read them. Every field stays `unknown` until a check reads it.

export type WireMessage = { id: unknown; method: unknown; params: unknown; result: unknown };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One line from the harness, or null for a line that is not a JSON object (the mocks ignore those). */
export function parseWireLine(line: string): WireMessage | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  if (!isObject(raw)) return null;
  return { id: raw.id, method: raw.method, params: raw.params, result: raw.result };
}

/** A nested field, like `value?.a?.[0]?.b`: undefined as soon as a step is not an object (or an array, for an index). */
export function field(value: unknown, ...path: Array<string | number>): unknown {
  let v = value;
  for (const key of path) {
    if (typeof key === "number") v = Array.isArray(v) ? v[key] : undefined;
    else v = isObject(v) ? v[key] : undefined;
  }
  return v;
}
