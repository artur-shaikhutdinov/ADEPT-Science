import { z } from "zod";

const multiline = z.union([z.string(), z.array(z.string())]);
const metadata = z.record(z.string(), z.unknown());
const cell = z.object({
  id: z
    .string()
    .regex(/^[a-zA-Z0-9_-]{1,64}$/)
    .optional(),
  cell_type: z.string().min(1),
  metadata,
  source: multiline,
  outputs: z
    .array(z.object({ output_type: z.string(), text: z.unknown().optional(), data: z.unknown().optional() }))
    .optional(),
});
const notebook = z.object({
  nbformat: z.literal(4),
  nbformat_minor: z.number().int().nonnegative(),
  cells: z.array(cell),
  metadata,
});
function text(value: unknown) {
  const result = multiline.safeParse(value);
  return result.success ? (typeof result.data === "string" ? result.data : result.data.join("")) : undefined;
}

// Never pass an imported MIME bundle or notebook metadata to a renderer as trusted content.
export function inspectNotebook(bytes: Uint8Array) {
  const original = new Uint8Array(bytes);
  const raw = new TextDecoder("utf-8", { fatal: true }).decode(original);
  const document = notebook.parse(JSON.parse(raw));
  const ids = new Set<string>();
  const cells = document.cells.map((entry, index) => {
    if (entry.id && ids.has(entry.id)) throw new Error("Duplicate notebook cell ID");
    if (entry.id) ids.add(entry.id);
    return {
      index,
      id: entry.id,
      kind: entry.cell_type,
      source: text(entry.source)!,
      provenance: "unknown" as const,
      outputs: (entry.outputs ?? []).map(output => {
        if (output.output_type === "stream") return text(output.text);
        if (output.output_type === "display_data" || output.output_type === "execute_result") {
          const data = metadata.safeParse(output.data);
          if (data.success) return text(data.data["text/plain"]);
        }
        return undefined;
      }),
    };
  });
  return { cells, exportOriginal: () => original.slice() };
}
