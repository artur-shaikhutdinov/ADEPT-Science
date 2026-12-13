export function projectBaseName(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.at(-1) || p;
}

export function formatProjectDisplayName(
  root: string,
  allProjects: Array<{ projectId: string; root: string }>,
): string {
  const base = projectBaseName(root);
  const duplicates = allProjects.filter(p => projectBaseName(p.root) === base);
  if (duplicates.length <= 1) return base;
  const parts = root.replace(/\\/g, "/").split("/").filter(Boolean);
  const parent = parts.length >= 2 ? parts[parts.length - 2] : "";
  return parent ? `${parent}/${base}` : root;
}
