/** What the user has chosen in this window before, or `fallback`. */
export function readSaved<T extends string | null>(key: string, fallback: T): T {
  try {
    const v = window.localStorage.getItem(key);
    return (v as T) || fallback;
  } catch {
    return fallback;
  }
}
