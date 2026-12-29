import type { LineChange } from "../../../packages/contracts/src/worktrees.ts";

// Byte-exact UTF-8, retaining the BOM, original line endings and missing final newline.
function lines(source: string) {
  return source.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}
export function differences(primary: Buffer, experiment: Buffer, budget: { cells: number }) {
  for (const bytes of [primary, experiment]) {
    if (
      !Buffer.from(bytes.toString("utf8")).equals(bytes) ||
      /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(bytes.toString("utf8"))
    )
      return;
  }
  const a = lines(primary.toString()),
    b = lines(experiment.toString());
  let first = 0,
    end = a.length,
    other = b.length;
  while (first < end && first < other && a[first] === b[first]) first++;
  while (end > first && other > first && a[end - 1] === b[other - 1]) {
    end--;
    other--;
  }
  // Bound the dynamic programming matrix across the entire diff request.
  const width = other - first + 1;
  const size = (end - first + 1) * width;
  if (size > budget.cells) return;
  budget.cells -= size;
  const matrix = new Uint32Array(size);
  const at = (i: number, j: number) => (i - first) * width + j - first;
  for (let i = end - 1; i >= first; i--)
    for (let j = other - 1; j >= first; j--) {
      matrix[at(i, j)] =
        a[i] === b[j] ? 1 + matrix[at(i + 1, j + 1)] : Math.max(matrix[at(i + 1, j)], matrix[at(i, j + 1)]);
    }
  const result: LineChange[] = [];
  let i = first,
    j = first;
  while (i < end || j < other) {
    if (i < end && j < other && a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    const start = i,
      from = j;
    while (i < end || j < other) {
      if (i < end && j < other && a[i] === b[j]) break;
      if (i === end || (j < other && matrix[at(i, j + 1)] > matrix[at(i + 1, j)])) j++;
      else i++;
    }
    result.push({ start, before: a.slice(start, i).join(""), after: b.slice(from, j).join("") });
    if (result.length > 512) return;
  }
  return result.length ? result : undefined;
}

export function applyLines(primary: Buffer, hunks: LineChange[], selected: number[]) {
  if (!selected.length || selected.some(i => !hunks[i])) throw Error("Invalid hunk selection");
  const source = lines(primary.toString());
  const result: string[] = [];
  let cursor = 0;
  for (const index of [...selected].sort((a, b) => a - b)) {
    const { start, before, after } = hunks[index];
    const end = start + lines(before).length;
    if (start < cursor || source.slice(start, end).join("") !== before) throw Error("Line mismatch");
    result.push(source.slice(cursor, start).join(""), after);
    cursor = end;
  }
  return Buffer.from(result.join("") + source.slice(cursor).join(""));
}
