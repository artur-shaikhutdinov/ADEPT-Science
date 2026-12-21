// Run with node test/v063e-library-benchmark.ts. This measures the host query
// with a synthetic event projection and real on-disk CAS reads, excluding IPC,
// rendering, journal append and generation of the 10,000 fixture objects.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { prepareLibrarySearch } from "../apps/server/src/librarySearch.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import { Project } from "../packages/storage/src/index.ts";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-search-"));
const store = new Project(root);
try {
  const events = Array.from({ length: 10000 }, (_, i) => {
    const id = "source" + i;
    const record = {
      citationId: id,
      citeKey: id,
      revision: 1,
      title: "Synthetic source number " + i,
      authors: "QA Example",
      doi: "",
      journal: "Test",
      year: "2026",
    };
    return {
      type: "CitationRevisionRecorded",
      data: { kind: "citation", digest: store.json(record), data: { logicalId: id, revision: 1 } },
    };
  });
  const project = {
    assertHealthy: () => store.assertHealthy(),
    bytes: (digest: string) => store.bytes(digest),
    events,
  } as unknown as Project;
  const start = performance.now();
  const first = paperRpc(project, "library.search", { search: "", offset: 0, limit: 25 });
  const firstPageMs = performance.now() - start;
  assert.equal(first.items.length, 25);
  assert.equal(first.total, events.length);
  await prepareLibrarySearch(project);
  const firstPageAndIndexMs = performance.now() - start;
  const samples: number[] = [];
  for (let i = -3; i < 30; i++) {
    const search = "source" + (9876 + i);
    const t = performance.now();
    await prepareLibrarySearch(project);
    const data = paperRpc(project, "library.search", { limit: 25, search });
    const elapsed = performance.now() - t;
    assert.equal(data.items.length, 1);
    assert.equal(data.items[0].citationId, search);
    if (i >= 0) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  console.log(
    JSON.stringify({
      records: events.length,
      firstPageMs,
      firstPageAndIndexMs,
      medianMs: (samples[14]! + samples[15]!) / 2,
      p95Ms: samples[28],
      samples,
    }),
  );
} finally {
  store.close();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
