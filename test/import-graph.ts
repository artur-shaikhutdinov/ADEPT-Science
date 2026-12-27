// What the sources import, read from their text: the purity tests use it, and it needs no dependency.
import * as fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";

/** Every name after `from`, `import`, `import(` or `require(`, also of types and of `export * from`. */
function importNames(file: string): string[] {
  const source = fs.readFileSync(file, "utf8");
  return [...source.matchAll(/\b(?:from|import|import\(|require\()\s*["']([^"']+)["']/g)].map(([, name]) => name);
}

/** The Node modules that the file imports, with or without `node:`. */
export function nodeImports(file: string): string[] {
  return importNames(file).filter(isBuiltin);
}

function importedFiles(file: string): string[] {
  return importNames(file)
    .filter(name => name.startsWith("."))
    .map(name => path.resolve(path.dirname(file), name));
}

/** The file and every file that it takes in, directly or through another one. */
export function withImports(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file)) return seen;
  seen.add(file);
  for (const imported of importedFiles(file)) withImports(imported, seen);
  return seen;
}

/** The files of the first import cycle in their order, with the first one again at the end. Empty if there is none. */
export function findImportCycle(files: string[]): string[] {
  const done = new Set<string>();
  const visit = (file: string, importers: string[]): string[] => {
    if (importers.includes(file)) return [...importers.slice(importers.indexOf(file)), file];
    if (done.has(file)) return [];
    for (const imported of importedFiles(file)) {
      const cycle = visit(imported, [...importers, file]);
      if (cycle.length) return cycle;
    }
    done.add(file);
    return [];
  };
  for (const file of files) {
    const cycle = visit(file, []);
    if (cycle.length) return cycle;
  }
  return [];
}
