import path from "node:path";

/**
 * Whether `place` is `root` itself or something in it. It compares the texts, so the caller resolves links first where
 * they matter. A name may start with two dots (`..data`): only the name `..` leads out.
 */
export function isInside(root: string, place: string, paths: typeof path.posix = path): boolean {
  const rel = paths.relative(root, place);
  // Another drive or share has no relative path on Windows: the full path comes back.
  return rel !== ".." && !rel.startsWith(".." + paths.sep) && !paths.isAbsolute(rel);
}
