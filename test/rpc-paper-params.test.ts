// The params of the methods of the library, of Zotero and of the manuscripts (R3, #63): what the window, the desktop app,
// the CLI (also its commands that take JSON) and the tests send, and odd input. A row is one request and its outcome: a
// part of the answer, or the failure code. What the methods do with good params is in host-library.test.ts,
// host-manuscript.test.ts and the tests they name. The TeX engine and Zotero are replaced: nothing here asks the network,
// the keychain or a Zotero of this computer.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import {
  canonical,
  digest,
  isRpcMethod,
  RPC_COMMON_ERRORS,
  rpcMethods,
  type ServiceError,
} from "../packages/contracts/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import type { Project } from "../packages/storage/src/index.ts";
import type { Client } from "./data-fixture.ts";
import { pdfFixture } from "./pdf-fixture.ts";
import type { Meta } from "./rpc-fixture.ts";
import { compiled } from "./tex-stub.ts";

registerHooks({
  resolve: (name, context, next) =>
    name.endsWith("/texRuntime.ts")
      ? next("./tex-stub.ts", { ...context, parentURL: import.meta.url })
      : next(name, context),
});
// Only now: the imports at the top of a file are resolved before its first line runs.
const { dataHost, quantity, seedResult } = await import("./data-fixture.ts");
const { Zotero } = await import("../apps/server/src/zotero.ts");

/** The params of a row are made just before it is sent if they are a function: a change needs a revision of its own. */
type Outcome = [label: string, params: unknown, expected: unknown];
const refused = "INVALID_REQUEST";
const conflict = "REVIEW_CONFLICT";
/** What a method answers for params that are no object. */
const noObject = (expected: unknown): Outcome[] => [
  ["params that are a text", "x", expected],
  ["params that are a list", [], expected],
];

let requests = 0;
/** Sends the rows in order, each with its own request ID. `show` picks what a row says of a good answer. */
async function check(
  { call }: Client,
  method: string,
  rows: Outcome[],
  show: (answer: RpcResult) => unknown = () => "ok",
  meta?: Meta,
) {
  for (const [label, given, expected] of rows) {
    const params = typeof given === "function" ? await given() : given;
    const actual = await call(method, params, { requestId: `row-${++requests}`, ...meta }).then(
      show,
      (err: ServiceError) => err.failure.code,
    );
    assert.deepEqual(actual, expected, `${method}: ${label}`);
    if (!isRpcMethod(method) || typeof expected !== "string" || !/^[A-Z_]{4,}$/.test(expected)) continue;
    const declared: string[] = [...RPC_COMMON_ERRORS, ...rpcMethods[method].errors];
    assert.ok(declared.includes(expected), `${method} does not declare ${expected}`);
  }
}

/** The digest that the journal keeps of a command. It stands for the params as they were sent, so it must never change. */
const commandDigest = (method: string, p: object) => digest(canonical({ method, p }));
const lastCommand = (project: Project) =>
  (project.events.at(-1)!.data.data as { commandDigest: string } | undefined)?.commandDigest;

/** Commits the accepted results `R1` and `R2`, both with the period `T`. `R2` is the current one. */
function seedAccepted(project: Project) {
  for (const [i, attempt] of ["R1", "R2"].entries()) {
    seedResult(project, attempt, [quantity(project, "T", 2 + i)]);
    project.commit({
      type: "Accepted",
      requestId: `accept-${attempt}`,
      data: { attempt, expectedTarget: project.target, expectedAccepted: project.accepted },
    });
  }
}

const SOURCE = { citeKey: "s", title: "Source", doi: "10.0000/s" };
const TEXT = "Of 12 samples, see [@s, p. 5].";

/** A project with two accepted results, the source `s` that its author has read, and new documents on request. */
async function paperHost(t: TestContext) {
  const host = await dataHost(t, seedAccepted);
  const { ipc } = host;
  await ipc.call("citation.create", { citationId: "s", expectedRevision: 0, source: SOURCE }, { requestId: "source" });
  const reading = { citationId: "s", expectedRevision: 1, locator: "p. 5" };
  await ipc.call("citation.confirmReading", reading, { requestId: "reading" });
  let documents = 0;
  /** A new document, as the params that name its revision. */
  const doc = async (text = TEXT) => {
    const manuscriptId = `m${++documents}`;
    const document = { title: "Study", text };
    const params = { manuscriptId, expectedRevision: 0, document };
    await ipc.call("manuscript.document.create", params, { requestId: `create-${manuscriptId}` });
    return at(manuscriptId);
  };
  const at = async (manuscriptId: string) => {
    const { revision, baseDigest } = await ipc.call("manuscript.document.get", { manuscriptId });
    return { manuscriptId, expectedRevision: revision, baseDigest };
  };
  /** The same with the older result bound under the keys `T` and `U`, so that there is an update for both. */
  const bound = async () => {
    let named = await doc();
    for (const key of ["T", "U"]) {
      const params = { ...named, binding: { key, attemptId: "R1", artifactId: "T" } };
      await ipc.call("manuscript.bind", params, { requestId: `bind-${key}-${named.manuscriptId}` });
      named = await at(named.manuscriptId);
    }
    return named;
  };
  /** The same after `manuscript.proposeUpdate` for both. */
  const proposed = async () => {
    const { manuscriptId, ...rest } = await bound();
    const params = { manuscriptId, ...rest, keys: ["T", "U"] };
    await ipc.call("manuscript.proposeUpdate", params, { requestId: `propose-${manuscriptId}` });
    return at(manuscriptId);
  };
  return { ...host, doc, at, bound, proposed };
}

/** `make()` with other fields, for a row. */
const but =
  (make: () => Promise<object>, more: object = {}) =>
  async () => ({ ...(await make()), ...more });

/** What every change of a document must name. */
const ofRevision = (make: () => Promise<object>): Outcome[] => [
  ["another revision", but(make, { expectedRevision: 99 }), conflict],
  ["another base digest", but(make, { baseDigest: "0".repeat(64) }), conflict],
  ["no revision", but(make, { expectedRevision: undefined }), conflict],
  ["a revision as text", but(make, { expectedRevision: "1" }), conflict],
  ["no base digest", but(make, { baseDigest: undefined }), conflict],
  ["an unknown document", but(make, { manuscriptId: "none" }), conflict],
  ["a document ID that is a number", but(make, { manuscriptId: 5 }), "SERVICE_ERROR"],
  ["a document ID with a slash", but(make, { manuscriptId: "a/b" }), "SERVICE_ERROR"],
  ...noObject("SERVICE_ERROR"),
];

test("citation.create, .import.apply, .update, .confirmReading: which source gets into the library", async t => {
  const { ws, project } = await paperHost(t);
  let sources = 0;
  const create = (more: object = {}, of: object = {}) => {
    const id = `c${++sources}`;
    return () => ({
      citationId: id,
      expectedRevision: 0,
      source: { citeKey: id, title: "Paper", ...of },
      ...more,
    });
  };
  // What `citation.import.preview` returns, and what the window and the CLI send back.
  const whole = { authors: "A, B", year: "2020", journal: "J", doi: "", url: "", arxiv: "", original: "@article{x}" };
  const rows: Outcome[] = [
    ["the smallest source", create(), 1],
    ["the form of the window", create({}, { authors: "", year: "", doi: "", arxiv: "" }), 1],
    ["an entry of a BibTeX file", create({}, { ...whole, resolvedBibTeX: "@article{x}" }), 1],
    ["another revision", create({ expectedRevision: 1 }), conflict],
    ["no revision", create({ expectedRevision: undefined }), conflict],
    ["a revision as text", create({ expectedRevision: "0" }), conflict],
    ["no source ID", create({ citationId: undefined }), "SERVICE_ERROR"],
    ["a source ID with a space", create({ citationId: "a b" }), "SERVICE_ERROR"],
    ["no source", create({ source: undefined }), "SERVICE_ERROR"],
    ["a source that is null", create({ source: null }), "SERVICE_ERROR"],
    ["an empty title", create({}, { title: "" }), "SERVICE_ERROR"],
    ["a year that is a number", create({}, { year: 2020 }), "SERVICE_ERROR"],
    ["a DOI that is null", create({}, { doi: null }), "SERVICE_ERROR"],
    ["an unknown field of the source", create({}, { publisher: "P" }), "SERVICE_ERROR"],
    ["the DOI of another source", create({}, { doi: "https://doi.org/10.0000/S" }), conflict],
    ["an unknown field", create({ note: "read it" }), 1],
    ...noObject("SERVICE_ERROR"),
  ];
  const revision = (c: { revision: number }) => c.revision;
  await check(ws, "citation.create", rows, revision);
  await check(
    ws,
    "citation.import.apply",
    rows.slice(0, -2).map(([label, make, expected]): Outcome => {
      const params = (make as () => { citationId?: string; source?: object })();
      const { citationId: id, source } = params;
      const again = {
        ...params,
        ...(id && { citationId: `i${id}` }),
        ...(source && { source: { ...source, citeKey: `i${id}` } }),
      };
      return [label, again, expected];
    }),
    revision,
  );

  // Each good row makes the next revision of `s`.
  let head = 2;
  const update = (more: object = {}) => ({ citationId: "s", expectedRevision: head, source: SOURCE, ...more });
  const next =
    (more: object = {}) =>
    () =>
      update(more);
  await check(
    ws,
    "citation.update",
    [
      ["another title", next({ source: { ...SOURCE, title: "New" } }), 3],
      ["an old revision", next({ expectedRevision: 1 }), conflict],
      ["no revision", next({ expectedRevision: undefined }), conflict],
      ["an unknown source", next({ citationId: "none" }), conflict],
      ["no source", next({ source: undefined }), "SERVICE_ERROR"],
      ["an unknown field", next({ locator: "p. 6" }), 4],
      ...noObject("SERVICE_ERROR"),
    ],
    c => (head = c.revision),
  );
  const reading =
    (more: object = {}) =>
    () => ({ citationId: "s", expectedRevision: head, locator: "p. 7", ...more });
  await check(
    ws,
    "citation.confirmReading",
    [
      ["a page", reading(), ["p. 7"]],
      ["a place with spaces around it", reading({ locator: " §5 " }), ["p. 7", "§5"]],
      ["an old revision", reading({ expectedRevision: 1 }), conflict],
      ["an empty place", reading({ locator: " " }), "SERVICE_ERROR"],
      ["no place", reading({ locator: undefined }), "SERVICE_ERROR"],
      ["a page that is a number", reading({ locator: 7 }), "SERVICE_ERROR"],
      ["an unknown source", reading({ citationId: "none" }), conflict],
      // The source in it is not saved.
      ["the source too", reading({ locator: "p. 8", source: { ...SOURCE, title: "Other" } }), ["p. 7", "§5", "p. 8"]],
      ...noObject("SERVICE_ERROR"),
    ],
    c => ((head = c.revision), c.read),
  );
  assert.equal((project.events.at(-1)!.data as { kind: string }).kind, "citation");
});

test("citation.get, .history, .list, .exportBibTeX, .import.preview and library.search: what is read", async t => {
  const { ws } = await paperHost(t);
  const named = (missing: string): Outcome[] => [
    ["an unknown source", { citationId: "none" }, missing],
    ["no source", {}, "SERVICE_ERROR"],
    ["a source that is a number", { citationId: 5 }, "SERVICE_ERROR"],
    ["a source ID with a slash", { citationId: "a/b" }, "SERVICE_ERROR"],
    ...noObject("SERVICE_ERROR"),
  ];
  const id: Outcome[] = [
    ["the ID", { citationId: "s" }, 2],
    ["more than the ID", { citationId: "s", expectedRevision: 0, source: SOURCE }, 2],
  ];
  await check(ws, "citation.get", [...id, ...named(refused)], c => c.revision);
  await check(ws, "citation.history", [...id, ...named(0 as unknown as string)], list => list.length);

  // A search without a limit gives a list, with a limit a page.
  const show = (found: { total?: number }) => (Array.isArray(found) ? `list of ${found.length}` : found.total);
  for (const method of ["library.search", "citation.list"]) {
    const page = (code: string) => (method === "library.search" ? refused : code);
    await check(
      ws,
      method,
      [
        ["nothing", {}, "list of 1"],
        ["the page of the window", { search: "", offset: 0, limit: 25 }, 1],
        ["what the editor completes", { search: "sour", limit: 25 }, 1],
        ["a search", { search: "none" }, "list of 0"],
        ["a search that is null", { search: null }, "list of 1"],
        ["a search with a number", { search: 5 }, "list of 0"],
        ["an offset without a limit", { offset: 3 }, "list of 1"],
        ["an unknown field without a limit", { serch: "none" }, "list of 1"],
        ["a long search without a limit", { search: "x".repeat(513) }, "list of 0"],
        ["a limit that is null", { limit: null }, page("SERVICE_ERROR")],
        ["a limit as text", { limit: "25" }, page("SERVICE_ERROR")],
        ["a limit of 0", { limit: 0 }, page("SERVICE_ERROR")],
        ["a limit of 101", { limit: 101 }, page("SERVICE_ERROR")],
        ["a negative offset", { limit: 1, offset: -1 }, page("SERVICE_ERROR")],
        ["a long search", { search: "x".repeat(513), limit: 1 }, page("SERVICE_ERROR")],
        ["a search that is null, with a limit", { search: null, limit: 1 }, page("SERVICE_ERROR")],
        ["an unknown field", { limit: 1, serch: "none" }, page("SERVICE_ERROR")],
        // A text has a `search` of its own, a function that finds nothing.
        ["params that are a text", "x", "list of 0"],
        ["params that are a list", [], "list of 1"],
      ],
      show,
    );
  }
  await check(ws, "library.search", [["the request ID of a change", {}, "REQUEST_ID_REUSED"]], show, {
    requestId: "source",
  });
  await check(
    ws,
    "citation.exportBibTeX",
    [["nothing", {}, 1], ["a selection, which the export does not have", { search: "none" }, 1], ...noObject(1)],
    text => text.match(/^@/gm).length,
  );
  await check(
    ws,
    "citation.import.preview",
    [
      ["a file", { text: "@article{x, title={T}, year={2020}}" }, ["x"]],
      ["an empty file", { text: "" }, []],
      ["no text", {}, "SERVICE_ERROR"],
      ["a list of texts", { text: ["@article{x, title={T}}"] }, "SERVICE_ERROR"],
      ["more than 4 000 000 characters", { text: " ".repeat(4_000_001) }, "SERVICE_ERROR"],
      ...noObject("SERVICE_ERROR"),
    ],
    list => list.map((c: { citeKey: string }) => c.citeKey),
  );
  await check(ws, "citation.verify", [
    ["no provider", { citationId: "s", expectedRevision: 2 }, refused],
    ["another provider", { citationId: "s", expectedRevision: 2, provider: "crossref" }, refused],
    ["a revision as text", { citationId: "s", expectedRevision: "2", provider: "arXiv" }, refused],
    ["an unknown field", { citationId: "s", expectedRevision: 2, provider: "arXiv", id: "x" }, refused],
    ["a source ID with a slash", { citationId: "a/b", expectedRevision: 2, provider: "arXiv" }, "SERVICE_ERROR"],
    ["an unknown source", { citationId: "none", expectedRevision: 2, provider: "arXiv" }, refused],
    ["an old revision", { citationId: "s", expectedRevision: 1, provider: "arXiv" }, refused],
    // It has no arXiv ID, so nothing is asked.
    ["a source without this identifier", { citationId: "s", expectedRevision: 2, provider: "arXiv" }, "SERVICE_ERROR"],
    ...noObject(refused),
  ]);
});

test("library.attachment.*: which PDF", async t => {
  const { base, ipc, ws } = await paperHost(t);
  const file = path.join(base, "paper.pdf");
  fs.writeFileSync(file, pdfFixture());
  const input = { citationId: "s", expectedRevision: 2, file };
  await check(
    ipc,
    "library.attachment.import",
    [
      ["what the desktop app and the CLI send", input, "s"],
      ["a folder", { ...input, file: base }, "SERVICE_ERROR"],
      ["a file that is not there", { ...input, file: file + "x" }, "SERVICE_ERROR"],
      ["no file", { ...input, file: undefined }, "SERVICE_ERROR"],
      ["a file that is a number", { ...input, file: 5 }, "SERVICE_ERROR"],
      ["an old revision", { ...input, expectedRevision: 1 }, conflict],
      ["a revision as text", { ...input, expectedRevision: "2" }, "SERVICE_ERROR"],
      ["no source", { ...input, citationId: undefined }, "SERVICE_ERROR"],
      ["an unknown source", { ...input, citationId: "none" }, refused],
      ["an unknown field", { ...input, title: "The PDF" }, "s"],
      ...noObject("SERVICE_ERROR"),
    ],
    record => record.citationId,
  );
  const [record] = await ws.call("library.attachment.list", { citationId: "s" });
  const { attachmentId, pdfDigest, size } = record;
  const ofSource = (show: unknown): Outcome[] => [
    ["a source", { citationId: "s" }, show],
    ["more", { ...record }, show],
  ];
  await check(
    ws,
    "library.attachment.list",
    [
      ...ofSource(1),
      ["an unknown source", { citationId: "none" }, 0],
      ["no source", {}, 0],
      ["a source that is a number", { citationId: 5 }, 0],
      ...noObject(0),
    ],
    list => list.length,
  );
  await check(
    ws,
    "library.attachment.materials",
    [
      ...ofSource(null),
      ["the page of the window", { citationId: "s", start: 0 }, null],
      ["a start that is null", { citationId: "s", start: null }, null],
      ["a start as text", { citationId: "s", start: "0" }, "SERVICE_ERROR"],
      ["a negative start", { citationId: "s", start: -1 }, "SERVICE_ERROR"],
      ["no source", {}, null],
      ...noObject(null),
    ],
    page => page.next,
  );
  const unknown = "SERVICE_ERROR";
  const named = (first: unknown): Outcome[] => [
    ["what the window sends", { attachmentId, pdfDigest, offset: 0 }, first],
    ["the whole record", record, first],
    ["an offset that is null", { attachmentId, pdfDigest, offset: null }, first],
    ["an offset as text", { attachmentId, pdfDigest, offset: "0" }, "SERVICE_ERROR"],
    ["an offset after the end", { attachmentId, pdfDigest, offset: size + 1 }, "SERVICE_ERROR"],
    ["another digest", { attachmentId, pdfDigest: "0".repeat(64) }, unknown],
    ["no digest", { attachmentId }, unknown],
    ["no attachment", { pdfDigest }, unknown],
    ["nothing", {}, unknown],
    ...noObject(unknown),
  ];
  await check(
    ws,
    "library.attachment.open",
    [...named(size), ["the end", { attachmentId, pdfDigest, offset: size }, size]],
    chunk => chunk.next,
  );
  await check(ws, "library.attachment.verify", named(true), answer => answer.verified);
});

test("graph.branch.create, graph.deadEnd.record and graph.epistemic.*: the research graph", async t => {
  const { ws, project } = await paperHost(t);
  const { call } = ws;
  await call("graph.epistemic.record", { nodeId: "h", kind: "hypothesis", label: "H" }, { requestId: "h" });
  let nodes = 0;
  const node =
    (from: string, more: object = {}) =>
    () => ({
      from,
      nodeId: `n${++nodes}`,
      title: "Node",
      reason: "Why",
      ...more,
    });
  const branch = (from: string): Outcome[] => [
    ["what the window sends", node(from), "Node"],
    ["a node that is not there", node("none"), refused],
    ["no node", node(from, { from: undefined }), refused],
    ["a node ID with a space", node(from, { nodeId: "a b" }), "SERVICE_ERROR"],
    ["no node ID", node(from, { nodeId: undefined }), "SERVICE_ERROR"],
    ["an empty title", node(from, { title: "" }), "SERVICE_ERROR"],
    ["a title that is a number", node(from, { title: 5 }), "SERVICE_ERROR"],
    ["an empty reason", node(from, { reason: " " }), "SERVICE_ERROR"],
    ["no reason", node(from, { reason: undefined }), "SERVICE_ERROR"],
    ["an unknown field", node(from, { label: "More" }), "Node"],
    ...noObject("SERVICE_ERROR"),
  ];
  await check(ws, "graph.deadEnd.record", branch("ep:h:1"), n => n.title);
  await check(ws, "graph.branch.create", branch("paper:dead_end:n1:1"), n => n.title);

  let records = 0;
  const record =
    (more: object = {}) =>
    () => ({ nodeId: `e${++records}`, kind: "claim", label: "C", ...more });
  await check(
    ws,
    "graph.epistemic.record",
    [
      ["the smallest record", record(), "claim"],
      [
        "all fields",
        record({
          expectedRevision: 0,
          data: { statement: "x", list: [1] },
          edges: [{ targetId: "ep:h:1", kind: "supports" }],
        }),
        "claim",
      ],
      ["fields that are null", record({ expectedRevision: null, data: null, edges: null }), "claim"],
      ["another revision", record({ expectedRevision: 1 }), conflict],
      ["a revision as text", record({ expectedRevision: "0" }), conflict],
      ["a fragment", record({ kind: "manuscript_fragment" }), refused],
      ["an unknown kind", record({ kind: "idea" }), "SERVICE_ERROR"],
      ["no kind", record({ kind: undefined }), "SERVICE_ERROR"],
      ["no label", record({ label: undefined }), "SERVICE_ERROR"],
      ["an empty label", record({ label: " " }), "SERVICE_ERROR"],
      ["a node ID with a colon", record({ nodeId: "a:b" }), refused],
      ["no node ID", record({ nodeId: undefined }), refused],
      ["an edge to a node that is not there", record({ edges: [{ targetId: "none", kind: "supports" }] }), refused],
      ["an edge of another kind", record({ edges: [{ targetId: "ep:h:1", kind: "verifies" }] }), "SERVICE_ERROR"],
      [
        "an edge with a field more",
        record({ edges: [{ targetId: "ep:h:1", kind: "cites", why: "" }] }),
        "SERVICE_ERROR",
      ],
      ["data that is a text", record({ data: "ab" }), "claim"],
      ["data that is a list", record({ data: ["ab"] }), "claim"],
      ["a misspelled field", record({ edge: [{ targetId: "ep:h:1", kind: "supports" }] }), "claim"],
      ...noObject(refused),
    ],
    n => n.kind,
  );
  await call(
    "graph.epistemic.record",
    { nodeId: "h", kind: "hypothesis", label: "H2", expectedRevision: 1 },
    { requestId: "h2" },
  );
  const total = project.events.filter(e => e.type === "EpistemicNodeRecorded").length;
  await check(
    ws,
    "graph.epistemic.list",
    [
      ["nothing", {}, total],
      ["a kind", { kind: "hypothesis" }, 2],
      ["filters that are empty", { kind: "", bindingId: "", freshness: "" }, total],
      ["filters that are null", { kind: null, bindingId: null, freshness: null }, total],
      ["a freshness", { freshness: "stale" }, 1],
      ["a binding", { bindingId: "none" }, 0],
      ["a kind that is a number", { kind: 5 }, 0],
      ["a misspelled filter", { kinds: "hypothesis" }, total],
      ["the ID of a document", { manuscriptId: "none" }, total],
      ...noObject(total),
    ],
    list => list.length,
  );
  const ofNode = (show: unknown): Outcome[] => [
    ["the ID", { nodeId: "h" }, show],
    ["one revision", { nodeId: "ep:h:1" }, show],
    ["with a filter", { nodeId: "h", kind: "hypothesis" }, show],
    ["no node", {}, refused],
    ["a node that is a number", { nodeId: 5 }, refused],
    ["a node ID with a space", { nodeId: "a b" }, refused],
    ["an unknown revision", { nodeId: "ep:none:1" }, refused],
    ...noObject(refused),
  ];
  await check(
    ws,
    "graph.epistemic.history",
    [...ofNode(2), ["an unknown node", { nodeId: "none" }, 0], ["another kind", { nodeId: "h", kind: "claim" }, 0]],
    list => list.length,
  );
  await check(
    ws,
    "graph.epistemic.get",
    [
      ...ofNode("hypothesis"),
      ["an unknown node", { nodeId: "none" }, refused],
      ["another kind", { nodeId: "h", kind: "claim" }, refused],
    ],
    n => n.kind,
  );
});

test("the fragments of the CLI: manuscript.bind, .get, .history, .list and the decisions about an update", async t => {
  const { ws } = await paperHost(t);
  const { call } = ws;
  let fragments = 0;
  const bind =
    (more: object = {}) =>
    () => ({ fragmentId: `f${++fragments}`, attemptId: "R2", artifactId: "T", ...more });
  const text = (f: { data: { text: string } }) => f.data.text;
  await check(
    ws,
    "manuscript.bind",
    [
      ["the smallest fragment", bind(), "3 s"],
      ["the example in the README", bind({ template: "T = {{result}}" }), "T = 3 s"],
      ["fields that are null", bind({ template: null, label: null, expectedRevision: null }), "3 s"],
      ["a historical one", bind({ attemptId: "R1", historical: true }), "2 s"],
      ["a historical one as text", bind({ attemptId: "R1", historical: "true" }), "CANDIDATE_INELIGIBLE"],
      ["the older result", bind({ attemptId: "R1" }), "CANDIDATE_INELIGIBLE"],
      ["a template without a place", bind({ template: "T" }), refused],
      ["a template that is a number", bind({ template: 5 }), refused],
      ["a label that is a number", bind({ label: 5 }), "3 s"],
      ["another revision", bind({ expectedRevision: 1 }), conflict],
      ["a revision as text", bind({ expectedRevision: "0" }), conflict],
      ["an unknown result", bind({ attemptId: "none" }), refused],
      ["no result", bind({ attemptId: undefined }), refused],
      ["no fragment ID", bind({ fragmentId: undefined }), refused],
      ["a fragment ID with a space", bind({ fragmentId: "a b" }), refused],
      ["a misspelled field", bind({ templates: "T = {{result}}" }), "3 s"],
      ["a binding, as a document has it", bind({ binding: { key: "T" } }), "3 s"],
      ...noObject(refused),
    ],
    text,
  );
  const ofFragment = (show: unknown): Outcome[] => [
    ["the ID", { fragmentId: "f1" }, show],
    ["no fragment", {}, refused],
    ["a fragment that is a number", { fragmentId: 1 }, refused],
    ...noObject(refused),
  ];
  await check(
    ws,
    "manuscript.get",
    [...ofFragment(1), ["an unknown one", { fragmentId: "none" }, refused]],
    f => f.revision,
  );
  await check(
    ws,
    "manuscript.history",
    [...ofFragment(1), ["an unknown one", { fragmentId: "none" }, 0]],
    list => list.length,
  );
  const { length } = await call("manuscript.list");
  await check(
    ws,
    "manuscript.list",
    [
      ["nothing", {}, length],
      ["the ID of a document", { manuscriptId: "none" }, conflict],
      ["an unknown field", { kind: "x" }, length],
      ...noObject(length),
    ],
    list => list.length,
  );

  /** A new fragment with the older result, which has an update. `propose` makes the proposal. */
  const older = async (propose = false) => {
    const { fragmentId, ...input } = bind({ attemptId: "R1", historical: true })();
    await call("manuscript.bind", { fragmentId, ...input }, { requestId: `bind-${fragmentId}` });
    if (!propose) return { fragmentId, expectedRevision: 1 };
    await call("manuscript.proposeUpdate", { fragmentId, expectedRevision: 1 }, { requestId: `propose-${fragmentId}` });
    return { fragmentId, expectedRevision: 2 };
  };
  const decisions = (make: () => Promise<object>): Outcome[] => [
    ["another revision", but(make, { expectedRevision: 9 }), conflict],
    ["no revision", but(make, { expectedRevision: undefined }), conflict],
    ["a revision as text", but(make, { expectedRevision: "1" }), conflict],
    ["an unknown fragment", but(make, { fragmentId: "none", expectedRevision: 0 }), refused],
    ["no fragment", but(make, { fragmentId: undefined }), refused],
    ...noObject(refused),
  ];
  const plain = () => older();
  const offered = () => older(true);
  await check(
    ws,
    "manuscript.proposeUpdate",
    [
      ["the README", plain, "3 s"],
      ["another template and label", but(plain, { template: "= {{result}}", label: "L" }), "= 3 s"],
      ["fields that are null", but(plain, { template: null, artifactId: null, label: null }), "3 s"],
      ["an unknown artifact", but(plain, { artifactId: "none" }), refused],
      ["a misspelled template", but(plain, { templat: "= {{result}}" }), "3 s"],
      ["the keys of a document", but(plain, { keys: ["T"] }), "3 s"],
      ...decisions(plain),
    ],
    f => f.data.proposal.text,
  );
  await check(
    ws,
    "manuscript.acceptUpdate",
    [
      ["the README", offered, "3 s"],
      ["no proposal", plain, conflict],
      ["another template, which the proposal has already", but(offered, { template: "= {{result}}" }), "3 s"],
      ...decisions(offered),
    ],
    text,
  );
  await check(ws, "manuscript.keepPrevious", [["the README", offered, "2 s"], ...decisions(offered)], text);
  await check(
    ws,
    "manuscript.markHistorical",
    [
      ["the README", plain, "2 s"],
      ["another template and label", but(plain, { template: "was {{result}}", label: "L" }), "was 2 s"],
      ["a reason, which only a document keeps", but(plain, { reason: "Old" }), "2 s"],
      ...decisions(plain),
    ],
    text,
  );
});

test("manuscript.document.*, .validate, .impact, .binding.list and .revision.*: which document", async t => {
  const { ws, doc, at } = await paperHost(t);
  let documents = 0;
  const create =
    (more: object = {}, of: object = {}) =>
    () => ({
      manuscriptId: `d${++documents}`,
      expectedRevision: 0,
      document: { title: "Study", text: "", ...of },
      ...more,
    });
  await check(
    ws,
    "manuscript.document.create",
    [
      ["what the CLI sends", create(), "Study"],
      ["what the window sends", create({}, { title: " New ", language: "ru", text: "# A\n" }), "New"],
      ["all fields", create({}, { authors: "A", template: "ieee", language: "en" }), "Study"],
      ["the document again", create({ manuscriptId: "d1" }), conflict],
      ["another revision", create({ expectedRevision: 1 }), conflict],
      ["no revision", create({ expectedRevision: undefined }), conflict],
      ["no document ID", create({ manuscriptId: undefined }), "SERVICE_ERROR"],
      ["no document", create({ document: undefined }), "SERVICE_ERROR"],
      ["an empty title", create({}, { title: " " }), "SERVICE_ERROR"],
      ["no text", create({}, { text: undefined }), "SERVICE_ERROR"],
      ["an unknown template", create({}, { template: "nature" }), "SERVICE_ERROR"],
      ["an unknown language", create({}, { language: "de" }), "SERVICE_ERROR"],
      ["an unknown field of the document", create({}, { abstract: "A" }), "SERVICE_ERROR"],
      ["an unknown field", create({ title: "Other" }), "Study"],
      ...noObject("SERVICE_ERROR"),
    ],
    d => d.title,
  );
  await check(
    ws,
    "manuscript.document.list",
    [["nothing", {}, true], ["the ID of a document", { manuscriptId: "d1" }, true], ...noObject(true)],
    list => list.length > 2,
  );
  const reads = (show: unknown): Outcome[] => [
    ["the ID", { manuscriptId: "d1" }, show],
    ["the revision too", () => at("d1"), show],
    ["no document", {}, "SERVICE_ERROR"],
    ["an unknown document", { manuscriptId: "none" }, conflict],
    ["a document ID that is a number", { manuscriptId: 5 }, "SERVICE_ERROR"],
    ["an empty document ID", { manuscriptId: "" }, "SERVICE_ERROR"],
    ...noObject("SERVICE_ERROR"),
  ];
  for (const method of ["document.get", "validate", "binding.list"])
    await check(ws, `manuscript.${method}`, reads("Study"), d => d.title);
  // Without a document it was a method of the fragments.
  const other = (rows: Outcome[], code: string) =>
    rows.map(([label, params, expected]): Outcome => {
      const { manuscriptId } = Object(params) as { manuscriptId?: unknown };
      return [label, params, manuscriptId || typeof params === "function" ? expected : code];
    });
  await check(ws, "manuscript.impact", other(reads("Study"), refused), d => d.title);

  const made = () => doc();
  const document = { title: "Changed", authors: "", template: "article", language: "en", text: "x" };
  const change = [
    ["the document of the window", but(made, { document }), "Changed"],
    ["the smallest document", but(made, { document: { title: "Changed", text: "" } }), "Changed"],
    ["no document", made, "SERVICE_ERROR"],
    ["an unknown field of the document", but(made, { document: { ...document, revision: 1 } }), "SERVICE_ERROR"],
    ["an unknown field", but(made, { document, title: "Other" }), "Changed"],
    ...ofRevision(but(made, { document })),
  ] satisfies Outcome[];
  await check(ws, "manuscript.document.update", change, d => d.title);
  await check(
    ws,
    "manuscript.revision.save",
    [
      ...change,
      ["no draft expected", but(made, { document, expectedDraft: null }), "Changed"],
      ["a draft that is not there", but(made, { document, expectedDraft: "0".repeat(64) }), conflict],
      ["a draft that is a number", but(made, { document, expectedDraft: 0 }), conflict],
    ],
    d => d.title,
  );
  for (const [method, archived] of [
    ["archive", true],
    ["restore", false],
  ] as const)
    await check(
      ws,
      `manuscript.document.${method}`,
      [
        ["what the window sends", made, archived],
        ["an unknown field", but(made, { title: "Other" }), archived],
        ...ofRevision(made),
      ],
      d => d.archived,
    );
  let copies = 0;
  const copy =
    (more: object = {}) =>
    async () => ({ ...(await doc()), newId: `copy${++copies}`, title: "Copy", ...more });
  await check(
    ws,
    "manuscript.document.duplicate",
    [
      ["what the window sends", copy(), "Copy"],
      ["the ID of another document", copy({ newId: "d1" }), conflict],
      ["no new ID", copy({ newId: undefined }), "SERVICE_ERROR"],
      ["no title", copy({ title: undefined }), "SERVICE_ERROR"],
      ["an empty title", copy({ title: " " }), "SERVICE_ERROR"],
      ["an unknown field", copy({ document }), "Copy"],
      ...ofRevision(copy()),
    ],
    d => d.title,
  );

  await check(
    ws,
    "manuscript.revision.list",
    [
      ["the ID", { manuscriptId: "d1" }, 1],
      ["what the window sends", () => at("d1"), 1],
      ["an unknown document", { manuscriptId: "none" }, 0],
      ["no document", {}, "SERVICE_ERROR"],
      ...noObject("SERVICE_ERROR"),
    ],
    list => list.length,
  );
  await check(
    ws,
    "manuscript.revision.get",
    [
      ["a revision", { manuscriptId: "d1", revision: 1 }, "Study"],
      ["a revision as text", { manuscriptId: "d1", revision: "1" }, "Study"],
      ["a revision that is not there", { manuscriptId: "d1", revision: 2 }, refused],
      ["revision 0", { manuscriptId: "d1", revision: 0 }, refused],
      ["half a revision", { manuscriptId: "d1", revision: 1.5 }, refused],
      ["no revision", { manuscriptId: "d1" }, refused],
      ["no document", { revision: 1 }, "SERVICE_ERROR"],
      ...noObject("SERVICE_ERROR"),
    ],
    d => d.title,
  );
  await check(
    ws,
    "manuscript.revision.diff",
    [
      ["what the CLI sends", { manuscriptId: "d1", a: 1, b: 1 }, ["Study", "Study"]],
      ["one that is not there", { manuscriptId: "d1", a: 1, b: 2 }, refused],
      ["only one", { manuscriptId: "d1", a: 1 }, refused],
      ["as text", { manuscriptId: "d1", a: "1", b: "1" }, ["Study", "Study"]],
      ["no document", { a: 1, b: 1 }, "SERVICE_ERROR"],
      ...noObject("SERVICE_ERROR"),
    ],
    ({ before, after }) => [before.title, after.title],
  );
  await check(
    ws,
    "manuscript.revision.restore",
    [
      ["what the window sends", but(made, { revision: 1 }), 2],
      ["a revision as text", but(made, { revision: "1" }), 2],
      ["a revision that is not there", but(made, { revision: 5 }), refused],
      ["no revision to restore", made, refused],
      ["an unknown field", but(made, { revision: 1, document }), 2],
      ...ofRevision(but(made, { revision: 1 })),
    ],
    d => d.revision,
  );
});

test("manuscript.draft.*: a draft is saved, read and given up, also one that an older version has saved", async t => {
  const { ipc, ws, doc, project } = await paperHost(t);
  const { call } = ws;
  const made = () => doc();
  const file = (manuscriptId: string) => path.join(project.dir, "drafts", digest(manuscriptId) + ".json");
  await check(
    ws,
    "manuscript.draft.save",
    [
      ["what the window sends first", but(made, { text: "a" }), "a"],
      ["an empty text", but(made, { text: "" }), ""],
      ["a draft before it that is not there", but(made, { text: "a", previous: "0".repeat(64) }), conflict],
      ["a draft before it that is null", but(made, { text: "a", previous: null }), conflict],
      ["no text", made, "SERVICE_ERROR"],
      ["a text that is a number", but(made, { text: 5 }), "SERVICE_ERROR"],
      ["more than 2 000 000 characters", but(made, { text: "x".repeat(2_000_001) }), "SERVICE_ERROR"],
      ["a misspelled field", but(made, { text: "a", previos: "x" }), "a"],
      ...ofRevision(but(made, { text: "a" })),
    ],
    d => d.text,
  );

  const named = await doc();
  const { manuscriptId } = named;
  assert.equal(await call("manuscript.draft.get", { manuscriptId }), null);
  const params = { ...named, text: "first" };
  const first = await call("manuscript.draft.save", params, { requestId: "draft-1" });
  assert.deepEqual(first, {
    text: "first",
    baseDigest: named.baseDigest,
    requestId: "draft-1",
    fp: commandDigest("manuscript.draft.save", params),
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(file(manuscriptId), "utf8")), first);
  // The same request again, from either client.
  for (const client of [ipc, ws])
    assert.deepEqual(await client.call("manuscript.draft.save", params, { requestId: "draft-1" }), first, client.name);
  await check(ws, "manuscript.draft.save", [["another ID", params, conflict]]);
  // A client may put the IDs into the params, and then they are a part of the command.
  const inParams = { ...named, text: "second", previous: first.fp, requestId: "draft-2" };
  const second = await call("manuscript.draft.save", inParams);
  assert.equal(second.fp, commandDigest("manuscript.draft.save", inParams));
  await check(
    ws,
    "manuscript.draft.get",
    [
      ["the ID", { manuscriptId }, "second"],
      ["more", named, "second"],
      ["no document", {}, "SERVICE_ERROR"],
      ["an unknown document", { manuscriptId: "none" }, conflict],
      ...noObject("SERVICE_ERROR"),
    ],
    d => d.text,
  );

  // A save says which draft it takes the place of; without the field nobody asks.
  const document = { title: "Study", text: "second" };
  await check(
    ws,
    "manuscript.revision.save",
    [
      ["no draft expected, but there is one", { ...named, document, expectedDraft: null }, conflict],
      ["the older draft", { ...named, document, expectedDraft: first.fp }, conflict],
      ["the draft", { ...named, document, expectedDraft: second.fp }, 2],
    ],
    d => d.revision,
  );
  const other = await doc();
  await call("manuscript.draft.save", { ...other, text: "x" }, { requestId: "draft-3" });
  await check(
    ws,
    "manuscript.revision.save",
    [["a draft that the client does not name", { ...other, document }, 2]],
    d => d.revision,
  );

  const drafted = async () => {
    const of = await doc();
    const { fp } = await call("manuscript.draft.save", { ...of, text: "x" }, { requestId: `d-${of.manuscriptId}` });
    return { ...of, previous: fp };
  };
  await check(
    ws,
    "manuscript.draft.discard",
    [
      ["the draft", drafted, true],
      ["no draft is there", made, true],
      ["another draft", but(drafted, { previous: "0".repeat(64) }), conflict],
      ["a draft that the client does not name", but(drafted, { previous: undefined }), conflict],
      ["a draft that is null", but(made, { previous: null }), conflict],
      ["a misspelled field", but(made, { previos: "x" }), true],
      ...ofRevision(drafted),
    ],
    done => done,
  );

  // A draft of an older version: the file is the same, whatever a later one checks.
  const old = await doc();
  const draft = { text: "old", baseDigest: old.baseDigest, requestId: "old", fp: "f".repeat(64) };
  fs.writeFileSync(file(old.manuscriptId), JSON.stringify(draft));
  assert.deepEqual(await call("manuscript.draft.get", { manuscriptId: old.manuscriptId }), draft);
  await check(
    ws,
    "manuscript.draft.save",
    [["after a draft of an older version", { ...old, text: "new", previous: draft.fp }, "new"]],
    d => d.text,
  );
});

test("the results, sources and numbers of a document: .bind, .rebind, the decisions, .classify", async t => {
  const { ws, doc, bound, proposed } = await paperHost(t);
  const made = () => doc();
  const binding = { key: "T", attemptId: "R2", artifactId: "T" };
  const bindings = (of: { bindings: { key: string; value: string }[] }) => of.bindings.map(b => `${b.key} ${b.value}`);
  const invalid = (make: () => Promise<object>): Outcome[] => [
    ["no binding", make, "SERVICE_ERROR"],
    ["an unknown result", but(make, { binding: { ...binding, attemptId: "none" } }), refused],
    ["a binding without a key", but(make, { binding: { ...binding, key: undefined } }), "SERVICE_ERROR"],
    ["digits as text", but(make, { binding: { ...binding, digits: "2" } }), "SERVICE_ERROR"],
    ["an unknown field of the binding", but(make, { binding: { ...binding, value: "9 s" } }), "SERVICE_ERROR"],
  ];
  await check(
    ws,
    "manuscript.bind",
    [
      ["what the window sends", but(made, { binding }), ["T 3 s"]],
      ["digits and a place", but(made, { binding: { ...binding, digits: 2 }, at: 0 }), ["T 3.00 s"]],
      ["a place that is null", but(made, { binding, at: null }), ["T 3 s"]],
      ["a place after the end", but(made, { binding, at: 999 }), "SERVICE_ERROR"],
      ["a place as text", but(made, { binding, at: "0" }), "SERVICE_ERROR"],
      ["a key that is there", but(bound, { binding }), conflict],
      ["the fields of a fragment too", but(made, { binding, template: "T = {{result}}" }), ["T 3 s"]],
      ...invalid(made),
      ...ofRevision(but(made, { binding })).slice(0, -2),
      ...noObject(refused),
    ],
    bindings,
  );
  await check(
    ws,
    "manuscript.rebind",
    [
      ["the newer result", but(bound, { binding }), ["T 3 s", "U 2 s"]],
      ["a key that is not there", but(bound, { binding: { ...binding, key: "none" } }), refused],
      ["an unknown field", but(bound, { binding, at: 5 }), ["T 3 s", "U 2 s"]],
      ...invalid(bound),
      ...ofRevision(but(bound, { binding })).slice(0, -2),
      ...noObject(refused),
    ],
    bindings,
  );
  await check(
    ws,
    "manuscript.binding.remove",
    [
      ["a key", but(bound, { key: "T" }), ["U 2 s"]],
      ["a key that is not there", but(bound, { key: "none" }), refused],
      ["no key", bound, refused],
      ["a list of keys", but(bound, { key: ["T"] }), refused],
      ["keys, which it does not know", but(bound, { key: "T", keys: ["T", "U"] }), ["U 2 s"]],
      ...ofRevision(but(bound, { key: "T" })),
    ],
    bindings,
  );

  const keys = (make: () => Promise<object>, one: unknown, both: unknown): Outcome[] => [
    ["one key", but(make, { key: "T" }), one],
    ["all keys", but(make, { keys: ["T", "U"] }), both],
    ["a key twice", but(make, { keys: ["T", "T"] }), one],
    ["keys that are null", but(make, { key: "T", keys: null }), one],
    ["a key and other keys", but(make, { key: "U", keys: ["T"] }), one],
    ["an unknown key", but(make, { key: "none" }), refused],
    ["no key", make, "SERVICE_ERROR"],
    ["an empty list of keys", but(make, { keys: [] }), "SERVICE_ERROR"],
    ["keys that are a text", but(make, { keys: "T" }), "SERVICE_ERROR"],
    ["a key that is a number", but(make, { key: 5 }), "SERVICE_ERROR"],
    ["an unknown field", but(make, { key: "T", fragmentId: "f" }), one],
    ...ofRevision(but(make, { key: "T" })).slice(0, -2),
    ...noObject(refused),
  ];
  const proposals = (of: { proposals: { key: string }[] }) => of.proposals.map(b => b.key);
  await check(ws, "manuscript.proposeUpdate", keys(bound, ["T"], ["T", "U"]), proposals);
  const accepted = keys(proposed, ["T 3 s", "U 2 s"], ["T 3 s", "U 3 s"]);
  await check(ws, "manuscript.acceptUpdate", accepted, bindings);
  await check(ws, "manuscript.applyChangeSet", accepted, bindings);
  await check(ws, "manuscript.keepPrevious", keys(proposed, ["U"], []), proposals);
  const historical = (of: { bindings: { historical?: string }[] }) => of.bindings.flatMap(b => b.historical ?? []);
  await check(
    ws,
    "manuscript.markHistorical",
    [
      ...keys(but(bound, { reason: "Old" }), ["Old"], ["Old", "Old"]),
      ["an empty reason", but(bound, { key: "T", reason: " " }), "SERVICE_ERROR"],
      ["no reason", but(bound, { key: "T" }), "SERVICE_ERROR"],
    ],
    historical,
  );

  const number = { at: TEXT.indexOf("12") };
  const citationAt = TEXT.indexOf("[@");
  const roles = (of: { exceptions: Record<string, { role: string }> }) => Object.values(of.exceptions).map(e => e.role);
  await check(
    ws,
    "manuscript.classify",
    [
      ["a role", but(made, { ...number, role: "constant" }), ["constant"]],
      ["the citation that it is from", but(made, { ...number, role: "citation", citationAt }), ["citation"]],
      ["no citation", but(made, { ...number, role: "citation" }), refused],
      ["a role and a citation", but(made, { ...number, role: "example", citationAt }), ["example"]],
      ["an unknown role", but(made, { ...number, role: "guess" }), "SERVICE_ERROR"],
      ["no role", but(made, number), "SERVICE_ERROR"],
      ["no number there", but(made, { at: 0, role: "constant" }), refused],
      ["a place as text", but(made, { at: String(number.at), role: "constant" }), refused],
      ["no place", but(made, { role: "constant" }), refused],
      ...ofRevision(but(made, { ...number, role: "constant" })).slice(0, -2),
      ...noObject(refused),
    ],
    roles,
  );
  await check(
    ws,
    "manuscript.citation.refresh",
    [
      ["what the window sends", but(made, { at: citationAt }), ["s"]],
      ["no citation there", but(made, { at: 0 }), refused],
      ["a place as text", but(made, { at: String(citationAt) }), refused],
      ["no place", made, refused],
      ["an unknown field", but(made, { at: citationAt, key: "s" }), ["s"]],
      ...ofRevision(but(made, { at: citationAt })).slice(0, -2),
      ...noObject(refused),
    ],
    d => Object.keys(d.sources),
  );
});

test("manuscript.export, .export.preview, .export.source, tex.* and publication.*: what is exported", async t => {
  const { base, ipc, ws, doc, project } = await paperHost(t);
  t.after(() => (compiled.length = 0));
  const clean = () => doc("See [@s, p. 5].");
  let folders = 0;
  const dest = () => path.join(base, `out-${++folders}`);
  const to =
    (make: () => Promise<object>, more: object = {}) =>
    async () => ({ ...(await make()), dest: dest(), ...more });
  const shown = (answer: { mode: string; publicationId?: string; hashes: Record<string, string> }) =>
    [
      answer.publicationId ? "document" : "fragments",
      answer.mode,
      ...Object.keys(answer.hashes).filter(f => /^manuscript\.(pdf|md)$/.test(f)),
    ].join(" ");
  await check(
    ipc,
    "manuscript.export",
    [
      ["what the desktop app sends", to(clean, { mode: "final", includePdf: false }), "document final manuscript.md"],
      ["with a PDF", to(clean, { mode: "final", includePdf: true }), "document final manuscript.md manuscript.pdf"],
      ["a draft", to(() => doc(), { mode: "draft" }), "document draft manuscript.md"],
      ["no mode", to(clean), "document final manuscript.md"],
      ["a mode that is null", to(clean, { mode: null }), "SERVICE_ERROR"],
      ["an unknown mode", to(clean, { mode: "--draft" }), "SERVICE_ERROR"],
      ["open issues", to(() => doc()), "CANDIDATE_INELIGIBLE"],
      ["includePdf as text", to(clean, { includePdf: "true" }), "SERVICE_ERROR"],
      ["includePdf that is null", to(clean, { includePdf: null }), "SERVICE_ERROR"],
      ["a folder that is there", to(clean, { dest: base }), refused],
      ["no folder", to(clean, { dest: undefined }), "SERVICE_ERROR"],
      ["an empty folder name", to(clean, { dest: "" }), "SERVICE_ERROR"],
      ["a misspelled field", to(clean, { includePDF: true }), "document final manuscript.md"],
      ["a format, which only fragments have", to(clean, { format: "latex" }), "document final manuscript.md"],
      ...ofRevision(to(clean)).slice(0, -2),
    ],
    shown,
  );
  const bind = { fragmentId: "f", attemptId: "R2", artifactId: "T" };
  await ipc.call("manuscript.bind", bind, { requestId: "fragment" });
  const none = async () => ({});
  await check(
    ipc,
    "manuscript.export",
    [
      ["fragments", to(none), "fragments final manuscript.md"],
      ["the README", to(none, { mode: "final", format: "both" }), "fragments final manuscript.md"],
      ["one format", to(none, { mode: "draft", format: "latex" }), "fragments draft"],
      ["fields that are null", to(none, { mode: null, format: null }), "fragments final manuscript.md"],
      ["an unknown format", to(none, { format: "pdf" }), refused],
      ["an unknown mode", to(none, { mode: "last" }), refused],
      ["no folder", {}, refused],
      ["a folder that is a number", { dest: 5 }, refused],
      ["an option of another command", to(none, { encoding: "utf8" }), "fragments final manuscript.md"],
      // These export something else than the client meant.
      ["a PDF, which fragments do not have", to(none, { includePdf: true }), "fragments final manuscript.md"],
      ["a document that is null", to(none, { manuscriptId: null }), "fragments final manuscript.md"],
      ["a document that is empty", to(none, { manuscriptId: "" }), "fragments final manuscript.md"],
      ...noObject(refused),
    ],
    shown,
  );

  await check(
    ws,
    "manuscript.export.preview",
    [
      ["fragments", {}, "fragments final both"],
      ["what the CLI sends", { mode: "draft", format: "latex" }, "fragments draft latex"],
      ["fields that are null", { mode: null, format: null }, "fragments final both"],
      ["an unknown mode", { mode: "last" }, refused],
      ["a misspelled mode", { mod: "draft" }, "fragments final both"],
      ["a document", async () => ({ manuscriptId: (await clean()).manuscriptId }), "document Study"],
      ["a document with its revision", clean, "document Study"],
      ["a document that is null", { manuscriptId: null }, "fragments final both"],
      ["an unknown document", { manuscriptId: "none" }, conflict],
      ...noObject("fragments final both"),
    ],
    a => (a.title ? `document ${a.title}` : `fragments ${a.mode} ${a.format}`),
  );
  await check(
    ws,
    "manuscript.export.source",
    [
      ...["md", "tex", "bib"].map((format): Outcome => [format, but(clean, { format, mode: "final" }), format]),
      ["a draft", but(() => doc(), { format: "md", mode: "draft" }), "md"],
      ["open issues", but(() => doc(), { format: "md", mode: "final" }), "CANDIDATE_INELIGIBLE"],
      ["no mode", but(clean, { format: "md" }), "SERVICE_ERROR"],
      ["no format", but(clean, { mode: "final" }), "SERVICE_ERROR"],
      ["an unknown format", but(clean, { mode: "final", format: "latex" }), "SERVICE_ERROR"],
      ["an unknown field", but(clean, { format: "md", mode: "final", dest: "x" }), "md"],
      ...ofRevision(but(clean, { format: "md", mode: "final" })).slice(0, -2),
      ...noObject(refused),
    ],
    a => a.format,
  );
  await check(
    ws,
    "tex.compile",
    [
      ["what the window and the CLI send", but(clean, { mode: "final" }), 1],
      ["a draft", but(() => doc(), { mode: "draft" }), 1],
      ["no mode", clean, 1],
      ["a mode that is null", but(clean, { mode: null }), 1],
      ["an unknown mode", but(clean, { mode: "none" }), "SERVICE_ERROR"],
      ["open issues", () => doc(), "CANDIDATE_INELIGIBLE"],
      ["a folder, which it does not write", but(clean, { dest: "x" }), 1],
      ...ofRevision(clean),
    ],
    a => a.revision,
  );
  await check(
    ws,
    "tex.cancel",
    [["nothing", {}, false], ["whatever else", { mode: 5, runId: ["x"], requestId: 5 }, false], ...noObject(false)],
    a => a.cancelled,
  );
  await check(
    ws,
    "tex.status",
    [["nothing", {}, true], ["more", { mode: 5 }, true], ...noObject(true)],
    a => a.available,
  );

  const list = await ws.call("publication.list");
  await check(
    ws,
    "publication.list",
    [["nothing", {}, list.length], ["more", { mode: "draft" }, list.length], ...noObject(list.length)],
    l => l.length,
  );
  const [{ publicationId }] = list;
  await check(
    ws,
    "publication.get",
    [
      ["the ID", { publicationId }, publicationId],
      ["the whole record", list[0], publicationId],
      ["an unknown one", { publicationId: "none" }, refused],
      ["no ID", {}, refused],
      ["an ID that is a number", { publicationId: 5 }, refused],
      ...noObject(refused),
    ],
    p => p.publicationId,
  );
  assert.equal(project.events.filter(e => e.type === "PublicationExported").length, list.length);
});

const CONNECTION = { channel: "desktop", library: "users/0" };
const KEY = "ABCD2345";
const PLAN = "00000000-0000-4000-8000-000000000000";

/** A host whose Zotero answers from here. `asked` gets the route of each request to it. */
async function zoteroHost(t: TestContext) {
  const host = await paperHost(t);
  const asked: string[] = [];
  const parts = Zotero.prototype as unknown as Record<"access" | "request", () => unknown>;
  t.mock.method(parts, "access", async () => ({ headers: {}, base: "http://localhost:23119/api/", server: "S" }));
  const item = (key: string, data: object) => ({ key, version: 7, data: { parentItem: KEY, ...data } });
  const pdf = { itemType: "attachment", contentType: "application/pdf", linkMode: "imported_file" };
  const answers: [route: RegExp, answer: unknown][] = [
    [/children\?itemType=note/, [item("NOTE2345", { itemType: "note", note: "N" })]],
    [/children\?itemType=annotation/, []],
    [/children\?itemType=attachment/, [item("FILE2345", pdf)]],
    [/items\/NOTE2345/, item("NOTE2345", { itemType: "note", note: "N" })],
    [/items\/FILE2345/, { ...item("FILE2345", pdf), version: 8 }],
    [/collections\//, item(KEY, { name: "C" })],
    [/collections\?/, [item(KEY, { name: "C" })]],
    [/items\/top\?format=versions/, { [KEY]: 7 }],
    [/items\/ABCD2345/, item(KEY, { itemType: "journalArticle", title: "Z", DOI: "10.0000/z" })],
    [/items\/top/, [item(KEY, { title: "Z" })]],
  ];
  t.mock.method(parts, "request", async (...[, route]: unknown[] | [string, string]) => {
    asked.push(String(route));
    const [, answer] = answers.find(([pattern]) => pattern.test(String(route)))!;
    return Response.json(answer, { headers: { "Last-Modified-Version": "7" } });
  });
  return { ...host, asked };
}

test("zotero.*: what the panel, the batch and the CLI ask", async t => {
  const { ipc, asked } = await zoteroHost(t);
  const connection = CONNECTION;
  /** Rows for a method that reads from a library. */
  const reads = (valid: object, show: unknown): Outcome[] => [
    ["what the window sends", { connection, ...valid }, show],
    ["the web", { ...valid, connection: { channel: "web", library: "groups/12" } }, show],
    ["no connection", valid, "SERVICE_ERROR"],
    ["an unknown channel", { ...valid, connection: { ...connection, channel: "cloud" } }, "SERVICE_ERROR"],
    ["no library", { ...valid, connection: { ...connection, library: "" } }, "SERVICE_ERROR"],
    [
      "another library in the path",
      { ...valid, connection: { ...connection, library: "users/0/../1" } },
      "SERVICE_ERROR",
    ],
    ["an unknown field of the connection", { ...valid, connection: { ...connection, key: "k" } }, "SERVICE_ERROR"],
    ...noObject("SERVICE_ERROR"),
  ];
  const keys = (list: { key: string }[]) => list.map(i => i.key).join();
  const pages: Outcome[] = [
    ["a start that is null", { connection, start: null, query: null }, KEY],
    ["a start as text", { connection, start: "0" }, "SERVICE_ERROR"],
    ["a negative start", { connection, start: -50 }, "SERVICE_ERROR"],
    ["a query that is a number", { connection, query: 5 }, "SERVICE_ERROR"],
    ["a long query", { connection, query: "x".repeat(257) }, "SERVICE_ERROR"],
    ["a misspelled query", { connection, qery: "none" }, KEY],
  ];
  await check(ipc, "zotero.search", [...reads({ query: "z", start: 0 }, KEY), ...pages], keys);
  await check(ipc, "zotero.collections", [...reads({ query: "" }, KEY), ...pages], keys);
  await check(
    ipc,
    "zotero.changes",
    [
      ...reads({ start: 0, rescan: false }, 1),
      ["only the connection", { connection }, 1],
      ["a full rescan", { connection, start: 50, rescan: true }, 1],
      ["a start that is null", { connection, start: null }, "SERVICE_ERROR"],
      ["rescan as text", { connection, rescan: "true" }, "SERVICE_ERROR"],
      ["a misspelled rescan", { connection, reScan: true }, 1],
    ],
    a => a.count,
  );
  await check(
    ipc,
    "zotero.material.list",
    [
      ...reads({ kind: "note", parent: KEY, start: 0 }, 1),
      ["highlights", { connection, kind: "annotation", parent: KEY }, 0],
      ["a start that is null", { connection, kind: "note", parent: KEY, start: null }, 1],
      ["an unknown kind", { connection, kind: "tag", parent: KEY }, "SERVICE_ERROR"],
      ["no kind", { connection, parent: KEY }, "SERVICE_ERROR"],
      ["a parent with a slash", { connection, kind: "note", parent: "../../X" }, "SERVICE_ERROR"],
      ["no parent", { connection, kind: "note" }, "SERVICE_ERROR"],
    ],
    a => a.items.length,
  );
  await check(
    ipc,
    "zotero.pdf.list",
    [
      ...reads({ parent: KEY }, "FILE2345"),
      ["no parent", { connection }, "SERVICE_ERROR"],
      ["a key in small letters", { connection, parent: "abcd2345" }, "SERVICE_ERROR"],
    ],
    keys,
  );
  // The PDF has changed since the list, so nothing is read from this computer.
  const file = {
    connection,
    parent: KEY,
    key: "FILE2345",
    server: "S",
    version: 7,
    citationId: "s",
    expectedRevision: 2,
  };
  asked.length = 0;
  await check(ipc, "zotero.pdf.import", [
    ["what the window sends", file, "SERVICE_ERROR"],
    ["another server", { ...file, server: "T" }, "SERVICE_ERROR"],
    ["an old revision", { ...file, expectedRevision: 1 }, "SERVICE_ERROR"],
    ["no revision", { ...file, expectedRevision: undefined }, "SERVICE_ERROR"],
    ["no version", { ...file, version: undefined }, "SERVICE_ERROR"],
    ["no key", { ...file, key: undefined }, "SERVICE_ERROR"],
    ["an unknown field", { ...file, title: "PDF" }, "SERVICE_ERROR"],
    ["no connection", { ...file, connection: undefined }, "SERVICE_ERROR"],
    ...noObject("SERVICE_ERROR"),
  ]);
  assert.deepEqual(asked, Array(3).fill("users/0/items/FILE2345"));

  const imported = { citationId: "z-1", direction: "import", key: KEY };
  const record = { connection, ...imported };
  const material = {
    connection,
    kind: "note",
    parent: KEY,
    citationId: "s",
    direction: "import",
    key: "NOTE2345",
    expectedVersion: 7,
    server: "S",
  };
  const collection = { connection, kind: "collection", direction: "send", name: "C2" };
  await check(
    ipc,
    "zotero.sync.preview",
    [
      ...reads(imported, "title Z"),
      ["a new record in Zotero", { connection, citationId: "s", direction: "send" }, "title Source"],
      ["in a collection", { connection, citationId: "s", direction: "send", collection: KEY }, "collections ABCD2345"],
      ["a note", material, "note N"],
      [
        "a new note",
        { connection, kind: "note", parent: KEY, citationId: "s", direction: "send", text: "x" },
        "note <p>x</p>",
      ],
      ["a note that has changed", { ...material, expectedVersion: 6 }, "SERVICE_ERROR"],
      ["a new collection", collection, "name C2"],
      ["a name with spaces around it", { ...collection, name: " C2 " }, "name C2"],
      ["another name for a collection", { ...collection, key: KEY }, "name C2"],
      ["a collection without a name", { ...collection, name: " " }, "SERVICE_ERROR"],
      ["a collection from Zotero", { ...collection, direction: "import" }, "SERVICE_ERROR"],
      ["an unknown kind", { ...record, kind: "tag" }, "SERVICE_ERROR"],
      ["an unknown direction", { ...record, direction: "both" }, "SERVICE_ERROR"],
      ["no direction", { ...record, direction: undefined }, "SERVICE_ERROR"],
      ["no source", { ...record, citationId: undefined }, "SERVICE_ERROR"],
      ["a key that is empty", { ...record, key: "" }, "SERVICE_ERROR"],
      ["a key that is null", { ...record, key: null }, "SERVICE_ERROR"],
      ["an unknown field", { ...record, resolveConflicts: true }, "SERVICE_ERROR"],
      ["the text of a note without its kind", { ...record, text: "x" }, "SERVICE_ERROR"],
    ],
    ({ change }) => {
      const field = ["collections", "title", "note", "name"].find(name => change[name])!;
      return `${field} ${change[field]}`;
    },
  );

  let title = 0;
  const plan =
    (more: object = {}) =>
    async () => {
      const { planId } = await ipc.call("zotero.sync.preview", { ...record, citationId: `z-${++title}` });
      return { planId, ...more };
    };
  const wrong: Outcome[] = [
    ["an unknown plan", { planId: PLAN }, "SERVICE_ERROR"],
    ["a plan that is no UUID", { planId: "x" }, "SERVICE_ERROR"],
    ["no plan", {}, "SERVICE_ERROR"],
    ...noObject("SERVICE_ERROR"),
  ];
  await check(ipc, "zotero.sync.cancel", [["what the window sends", plan(), true], ...wrong], done => done);
  await check(
    ipc,
    "zotero.sync.receipt",
    [["no receipt yet", { planId: PLAN }, null], ...wrong.slice(1)],
    receipt => receipt,
  );
  await check(
    ipc,
    "zotero.sync.apply",
    [["what the window sends", plan({ resolveConflicts: false }), 1], ...wrong],
    c => c.revision,
  );
});

test("zotero.sync.apply: conflicts are only overwritten if the client says true", async t => {
  const { ipc } = await zoteroHost(t);
  const conflicting =
    (more: object = {}) =>
    async () => {
      const params = { connection: CONNECTION, citationId: "s", direction: "send", key: KEY };
      const { planId, conflicts } = await ipc.call("zotero.sync.preview", params);
      assert.ok(conflicts.length > 0);
      return { planId, ...more };
    };
  await check(
    ipc,
    "zotero.sync.apply",
    [
      ["nothing said", conflicting(), "SERVICE_ERROR"],
      ["false", conflicting({ resolveConflicts: false }), "SERVICE_ERROR"],
      ["null", conflicting({ resolveConflicts: null }), "SERVICE_ERROR"],
      ["true as text", conflicting({ resolveConflicts: "true" }), "SERVICE_ERROR"],
      ["a misspelled field", conflicting({ resolveConflict: true }), "SERVICE_ERROR"],
      ["true", conflicting({ resolveConflicts: true }), "7"],
    ],
    c => c.version,
  );
});

test("zotero.connect: a wrong key is refused before it is used, and no answer repeats it", async t => {
  const { ipc } = await paperHost(t);
  const secret = "s3cret-with-a-dash-in-it";
  const answers: string[] = [];
  const connect = (params: unknown) =>
    ipc.call("zotero.connect", params as object).then(
      () => "ok",
      (err: ServiceError) => {
        answers.push(JSON.stringify(err.failure));
        return err.failure.code;
      },
    );
  for (const params of [{ key: secret }, { key: [secret] }, { key: { secret } }, { Key: secret }, {}, secret, [secret]])
    assert.equal(await connect(params), "SERVICE_ERROR");
  assert.ok(
    answers.every(answer => !answer.includes(secret)),
    answers.join(),
  );
  const calls: unknown[][] = [];
  t.mock.method(Zotero.prototype, "connect", async (...args: unknown[]) => void calls.push(args));
  const key = "aB3".repeat(8);
  assert.equal(await connect({ key }), "ok");
  assert.deepEqual(calls, [[key]]);
  t.mock.method(Zotero.prototype, "status", async () => ({ available: true }));
  await check(
    ipc,
    "zotero.status",
    [["nothing", {}, true], ["more", { key: 5 }, true], ...noObject(true)],
    a => a.available,
  );
});

test("zotero.sync.apply and zotero.pdf.import: the project stays open until they end", async t => {
  const { ipc, projectId } = await paperHost(t);
  const file = { connection: CONNECTION, parent: KEY, key: KEY, server: "S", version: 7, citationId: "s" };
  const requests: [method: string, params: object][] = [
    ["zotero.sync.apply", { planId: PLAN }],
    ["zotero.pdf.import", { ...file, expectedRevision: 2 }],
  ];
  let started = () => {};
  let answer = (_: unknown) => {};
  t.mock.method(Zotero.prototype, "rpc", () => (started(), new Promise(resolve => (answer = resolve))));
  for (const [method, params] of requests) {
    const running = new Promise<void>(resolve => (started = resolve));
    const pending = ipc.call(method, params, { requestId: method });
    await running;
    const closing = await ipc.refused("host.projects.close", { projectId });
    assert.match(closing[1], /Active runs or harness turns must finish/, method);
    answer({ done: method });
    assert.deepEqual(await pending, { done: method });
  }
  await ipc.call("host.projects.close", { projectId });
});

test("the journal keeps the digest of a command as it was sent, and a repeated one gets its first answer", async t => {
  const { ws, ipc, project, doc, bound } = await paperHost(t);
  const h = { nodeId: "h", kind: "hypothesis", label: " H ", data: { b: 1, a: [null] }, edges: null };
  const named = await doc();
  const again = await bound();
  const changes: [method: string, params: object][] = [
    ["graph.epistemic.record", h],
    ["graph.deadEnd.record", { nodeId: "end", title: " End ", reason: " Why ", from: "ep:h:1" }],
    ["citation.import.apply", { citationId: "i", expectedRevision: 0, source: { title: "I", citeKey: "i" } }],
    ["citation.update", { citationId: "s", expectedRevision: 2, source: SOURCE }],
    ["citation.confirmReading", { citationId: "s", expectedRevision: 3, locator: " с. 9 " }],
    ["manuscript.bind", { fragmentId: "f", attemptId: "R2", artifactId: "T", template: null, label: "L" }],
    ["manuscript.document.create", { manuscriptId: "n", expectedRevision: 0, document: { title: " T ", text: "" } }],
    ["manuscript.revision.save", { ...named, document: { title: " T ", text: "x" }, expectedDraft: null }],
    ["manuscript.proposeUpdate", { ...again, keys: ["U", "T"] }],
    ["manuscript.document.duplicate", { ...named, expectedRevision: 2, newId: "copy", title: " Copy " }],
  ];
  // The IDs are a part of the command if the client puts them into the params, as `adept epistemic-record` does with JSON.
  const ids = [{}, { requestId: "in the params" }, { projectId: project.projectId }];
  for (const [i, [method, given]] of changes.entries()) {
    const base = (given as { baseDigest?: string }).baseDigest;
    const { manuscriptId, expectedRevision } = given as { manuscriptId: string; expectedRevision: number };
    // The base digest of a revision that another row has made.
    const head = base && expectedRevision === 2 && manuscriptId === named.manuscriptId;
    const baseDigest = head ? (await ws.call("manuscript.document.get", { manuscriptId })).baseDigest : base;
    const params = { ...given, ...(base && { baseDigest }), ...ids[i % ids.length] };
    const meta = { requestId: `command-${i}` };
    const answer = await ws.call(method, params, meta);
    assert.equal(lastCommand(project), commandDigest(method, params), method);
    const events = project.events.length;
    const repeated = await ipc.call(method, params, meta);
    assert.deepEqual(repeated.nodeId ?? repeated, answer.nodeId ?? answer, method);
    const { [Object.keys(given).at(-1)!]: _, ...less } = params as Record<string, unknown>;
    const changed = { ...params, ...(i % ids.length ? less : {}), projectId: "in the params too" };
    assert.deepEqual(await ws.refused(method, changed, meta), ["REQUEST_ID_REUSED", "Different request"], method);
    assert.equal(project.events.length, events, method);
  }
});

test("a command that an older version has recorded gets its answer", async t => {
  const { ws, project } = await paperHost(t);
  // What the host recorded before its params had a schema, as text: the digests do not follow a change of the code.
  const recorded: [method: string, params: object, digest: string][] = [
    [
      "citation.create",
      { citationId: "old", expectedRevision: 0, source: { citeKey: "o", title: "Old" } },
      "a590bf486c76dfbea37e2aa15aff2b70f41035048b40c7b4e0d51e494ef5f9ea",
    ],
    [
      "manuscript.document.create",
      { manuscriptId: "old", expectedRevision: 0, document: { title: "Old", text: "" } },
      "555d9b87ca323b1fc7fb97b84135f0a456e6a0c8a37c2bd090794648cddb405e",
    ],
    [
      "manuscript.bind",
      { fragmentId: "old", attemptId: "R2", artifactId: "T", requestId: "x" },
      "c36c84737bf842389ce3e9fcb080d2d40f3f26967e5340e6e1822d9903b1e13e",
    ],
  ];
  for (const [i, [method, params, command]] of recorded.entries()) {
    assert.equal(commandDigest(method, params), command, method);
    const stored = { revision: 1, title: `Stored ${i}` };
    project.commit({
      requestId: `old-${i}`,
      type: "ManuscriptCreated",
      data: {
        kind: "manuscript_fragment",
        label: "Old",
        nodeId: `paper:manuscript_fragment:stored-${i}:1`,
        digest: project.json(stored),
        data: { logicalId: `stored-${i}`, revision: 1, commandDigest: command },
        edges: [],
      },
    });
    const events = project.events.length;
    const answer = await ws.call(method, params, { requestId: `old-${i}` });
    assert.deepEqual(answer.nodeId ? answer.data.logicalId : answer, answer.nodeId ? `stored-${i}` : stored, method);
    assert.equal(project.events.length, events, method);
  }
});
