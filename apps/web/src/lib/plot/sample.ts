// Each finite run is sampled independently. Keep its endpoints and envelope.
export function sample<P extends readonly number[]>(points: P[], budget: number) {
  if (points.length <= budget) return points;
  const indices = new Set([0, points.length - 1]);
  const step = (points.length - 2) / Math.max(1, Math.floor(budget / 3));
  let last = 0;
  for (let k = 0; 1 + Math.floor(k * step) < points.length - 1; k++) {
    const a = 1 + Math.floor(k * step),
      b = Math.min(points.length - 1, 1 + Math.floor((k + 1) * step)),
      end = Math.min(points.length, 1 + Math.floor((k + 2) * step));
    let x = 0,
      y = 0;
    for (let j = b; j < end; j++) {
      x += points[j][0];
      y += points[j][1];
    }
    x /= end - b;
    y /= end - b;
    let best = a,
      lo = a,
      hi = a,
      area = -1;
    const [u, v] = points[last];
    for (let i = a; i < b; i++) {
      const [s, t] = points[i],
        value = Math.abs((u - x) * (t - v) - (u - s) * (y - v));
      if (value > area) {
        area = value;
        best = i;
      }
      if (t < points[lo][1]) lo = i;
      if (t > points[hi][1]) hi = i;
    }
    indices.add(best).add(lo).add(hi);
    last = best;
  }
  return Array.from(indices)
    .sort((a, b) => a - b)
    .map(i => points[i]);
}
export function extent(values: number[]): [number, number] {
  let lo = Infinity,
    hi = -Infinity;
  for (const v of values)
    if (Number.isFinite(v)) {
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
  if (!Number.isFinite(lo)) return [0, 1];
  const pad = lo === hi ? Math.max(1, Math.abs(lo) * 0.05) : (hi - lo) * 0.05;
  return [lo - pad, hi + pad];
}
export function save(file: string, b: Blob) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(b);
  a.download = file;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}
export async function sha(blob: Blob) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", await blob.arrayBuffer())))
    .map(x => x.toString(16).padStart(2, "0"))
    .join("");
}
