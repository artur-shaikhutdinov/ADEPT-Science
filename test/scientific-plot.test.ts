import test from "node:test";
import assert from "node:assert/strict";
import { extent, sample } from "../apps/web/src/lib/plot/sample.ts";
import { sourceLine } from "../apps/web/src/lib/plot/plotSource.ts";
test("LTTB retains endpoints and isolated peaks without modifying measurements [US-050][US-092]", () => {
  for (const n of [801, 10000, 100000, 1000000]) {
    const xs = Array.from({ length: n }, (_, i) => [i, i === 513 ? 300 : Math.sin(i)]);
    const reduced = sample(xs, 2000);
    assert.equal(reduced[0], xs[0]);
    assert.equal(reduced.at(-1), xs.at(-1));
    assert.ok(reduced.includes(xs[513]));
    assert.ok(reduced.length <= 2002);
    assert.equal(xs.length, n);
  }
  assert.ok(extent([0])[0] < 0);
});
test("A saved figure names its result or its dataset, also for a table and for two sides", () => {
  assert.equal(sourceLine({ attemptId: "R1", artifactId: "fig" }), "R1");
  // The plot of a table: the source is one field of the request.
  assert.equal(sourceLine({ source: { attemptId: "R2" }, x: "t", y: "v" }), "R2");
  assert.equal(sourceLine({ source: { datasetId: "D1" }, x: "t", y: "v" }), "D1");
  assert.equal(sourceLine({ refs: [{ attemptId: "R1" }, { attemptId: "R2" }] }), "R1 ↔ R2");
  assert.equal(sourceLine({}), "");
});
