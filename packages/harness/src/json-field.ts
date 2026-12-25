// Untrusted JSON (vendor CLI output and the files vendor CLIs write), read without `any`: a value stays `unknown`
// until a check narrows it. Vendor formats change between versions, so nothing here rejects a value: a missing or
// differently typed field reads as undefined, as optional chaining did.

/** A JSON object: not null and not an array. */
export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * A nested field, like `value?.a?.b`: undefined as soon as a step is not an object. On parsed JSON this is what
 * optional chaining gave for the field names the harness reads, since a string, a number or an array has none of
 * them; unlike `value.a.b`, it never throws on null.
 */
export function field(value: unknown, ...path: string[]): unknown {
  let v = value;
  for (const key of path) v = isRecord(v) ? v[key] : undefined;
  return v;
}

/** The value if it is an array, with `unknown` items (`Array.isArray` alone narrows to `any[]`). */
export function arrayOrNull(v: unknown): unknown[] | null {
  return Array.isArray(v) ? v : null;
}

/**
 * `String(value)` for any JSON value. `String` throws on an object with a field `toString` that is no function, and on
 * an array with such an item; that object reads as every other does: "[object Object]".
 */
export function textOf(value: unknown): string {
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}
