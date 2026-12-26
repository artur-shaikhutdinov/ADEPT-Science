// What stands in for apps/server/src/texRuntime.ts in host-manuscript.test.ts. The real one starts a pinned engine in the
// Windows sandbox, and only if `pnpm build` was given a TeX kit; v063e-tex-acceptance.ts runs it.
import { digest } from "../packages/contracts/src/index.ts";

type Runtime = typeof import("../apps/server/src/texRuntime.ts");
type Compiled = Awaited<ReturnType<Runtime["compilePaper"]>>;

export const KIT = { engineHash: "e".repeat(64), noticesHash: "a".repeat(64), bundleHash: "b".repeat(64), files: 1 };
export const PDF = Buffer.from("%PDF-1.7\n%%EOF\n");

/** What the engine got: one entry for each document. */
export const compiled: { source: string; signal: AbortSignal }[] = [];
/** What happens while the engine works; a test sets it. */
export const engine: { work: () => unknown } = { work: () => {} };

export async function compilePaper(source: string, signal: AbortSignal): Promise<Compiled> {
  compiled.push({ source, signal });
  await engine.work();
  return { kit: KIT, log: "", bytes: PDF, hash: digest(PDF) };
}

export const texStatus = async () => ({ available: true, reason: "stub" });
