import type { SampleKind } from "../../../../packages/contracts/src/browser.ts";
import type { MessageKey, Translate } from "../i18n/index.ts";

/** The folders of the tutorial projects have technical names, so they are called as on their cards on the first screen. */
export const SAMPLE_NAMES: Record<SampleKind, MessageKey> = {
  oscillator: "welcome.sampleOscillatorTitle",
  gallery: "stand.ScientificWorkbench",
  manuscript: "welcome.paperTitle",
};

export function projectBaseName(p: string): string {
  const parts = p.replace(/\\/g, "/").split("/").filter(Boolean);
  return parts.at(-1) || p;
}

/** The name of a project of the user is that of its folder, with the folder above it if two have the same. */
export function formatProjectDisplayName(
  t: Translate,
  root: string,
  allProjects: ReadonlyArray<{ projectId: string; root: string; sampleKind?: SampleKind }>,
): string {
  const kind = allProjects.find(p => p.root === root)?.sampleKind;
  if (kind) return t(SAMPLE_NAMES[kind]);
  const base = projectBaseName(root);
  const duplicates = allProjects.filter(p => projectBaseName(p.root) === base);
  if (duplicates.length <= 1) return base;
  const parts = root.replace(/\\/g, "/").split("/").filter(Boolean);
  const parent = parts.length >= 2 ? parts[parts.length - 2] : "";
  return parent ? `${parent}/${base}` : root;
}
