// The codes of the errors of Zotero (R3, #63). A client decides by the code what to do next, above all whether a write can
// have reached Zotero, so each error has a row here: how it comes, its code and its message. Zotero is replaced by a
// function: nothing here asks the network, the keychain or a Zotero of this computer.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { paperRpc } from "../apps/server/src/paper.ts";
import { Zotero } from "../apps/server/src/zotero.ts";
import { answerOf } from "../apps/desktop/src/desktop-answer.ts";
import { desktopLibrary } from "../apps/web/src/lib/desktopLibrary.ts";
import { nothingWritten } from "../apps/web/src/lib/zoteroBatch.ts";
import { ClientRpcError } from "../apps/web/src/transport/client.ts";
import {
  failureOf,
  RPC_COMMON_ERRORS,
  rpcMethods,
  ServiceError,
  type RpcMethod,
} from "../packages/contracts/src/index.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/keychain.ts";
import { Project } from "../packages/storage/src/index.ts";

const WEB = { channel: "web", library: "users/1" };
const DESKTOP = { channel: "desktop", library: "users/0" };
const KEY = "ABCD2345";
const PLAN = "00000000-0000-4000-8000-000000000000";
/** The key of the web service, and the one that the desktop program gives. No failure may have either. */
const SECRET = "s3cretWeb".repeat(3);
const DESKTOP_SECRET = "s3cretDesktop".repeat(2);

/** A project with the source `s`, and a Zotero with the record KEY. A row changes what this Zotero answers. */
function library(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-zotero-errors-"));
  const project = new Project(path.join(dir, "project"));
  const remote = {
    /** The status of the answers, by the method of the request. */
    status: { GET: 200, PATCH: 204, POST: 200 } as Record<string, number>,
    /** Instead of an answer: the connection is lost. */
    lost: "",
    server: "S" as string | null,
    version: 7,
    data: { itemType: "journalArticle", title: "Z", DOI: "10.0000/z" } as Record<string, unknown>,
    /** The answer to a new record. */
    created: (sent: { key: string }): object => ({ successful: { 0: { key: sent.key, version: 8 } } }),
    /** The answers to other routes. */
    routes: [] as [route: RegExp, answer: () => Response][],
  };
  const http: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/")) {
      if (remote.lost === "status") throw new TypeError("fetch failed");
      const headers = { "Zotero-API-Version": "3", ...(remote.server ? { "Zotero-Server-ID": remote.server } : {}) };
      return new Response("", { headers });
    }
    if (url.endsWith("/local/authorize")) return Response.json({ key: DESKTOP_SECRET, remember: true });
    if (remote.lost === method) throw new TypeError("fetch failed");
    const status = remote.status[method];
    if (status >= 300) return new Response(null, { status });
    const special = remote.routes.find(([route]) => route.test(url));
    if (special) return special[1]();
    if (method === "PATCH") return new Response(null, { status, headers: { "Last-Modified-Version": "8" } });
    if (method === "POST") return Response.json(remote.created(JSON.parse(String(init!.body))[0]));
    return Response.json({ key: KEY, version: remote.version, data: remote.data });
  };
  const keys = new InMemoryKeychainBackend();
  const zotero = new Zotero(keys, http);
  t.after(() => {
    zotero.close();
    project.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  keys.set("WEB", SECRET);
  const source = { citeKey: "s", title: "Source", doi: "10.0000/s" };
  paperRpc(project, "citation.create", { citationId: "s", expectedRevision: 0, source }, "create");
  const rpc = (method: string, params: object, requestId?: string) =>
    zotero.rpc(project, `zotero.${method}`, params, requestId);
  const preview = (more: object = {}) =>
    rpc("sync.preview", { connection: WEB, citationId: "s", direction: "send", key: KEY, ...more });
  const apply = async (planned: Promise<{ planId: string }>, more: object = { resolveConflicts: true }) => {
    const { planId } = await planned;
    return rpc("sync.apply", { planId, ...more }, `zotero-${planId}`);
  };
  /** Another revision of the source. */
  const edit = (title: string) =>
    paperRpc(
      project,
      "citation.update",
      {
        citationId: "s",
        expectedRevision: paperRpc(project, "citation.get", { citationId: "s" }).revision,
        source: { ...source, title },
      },
      `edit-${title}`,
    );
  /** The writes to Zotero whose outcome the host does not know. */
  const open = () => {
    const { receipts } = zotero as unknown as { receipts: DatabaseSync };
    return receipts.prepare("SELECT planId FROM sync_patch_checks").all().length;
  };
  return { remote, keys, zotero, rpc, preview, apply, edit, open };
}
type Library = ReturnType<typeof library>;
type Row = [
  label: string,
  method: RpcMethod,
  /** Makes the state and sends the request that fails. */
  run: (library: Library) => Promise<unknown>,
  code: string,
  message: string,
];

const search = ({ rpc }: Library, connection = WEB) => rpc("search", { connection });
/** A search while Zotero answers with `status`. */
const searchWith = (status: number) => (l: Library) => {
  l.remote.status.GET = status;
  return search(l);
};
/** Sends the source to Zotero, which answers the write with `status`. */
const writeWith =
  (status: number, more: object = {}) =>
  async (l: Library) => {
    const planned = await l.preview(more);
    l.remote.status.PATCH = l.remote.status.POST = status;
    return l.apply(planned);
  };
const note = { kind: "note", parent: "PARENT23", expectedVersion: 7, server: "web" };
const noteData = { itemType: "note", parentItem: "PARENT23", note: "N" };
const pdf = {
  connection: WEB,
  parent: "PARENT23",
  key: KEY,
  server: "web",
  version: 7,
  citationId: "s",
  expectedRevision: 1,
};
const pdfData = {
  parentItem: "PARENT23",
  itemType: "attachment",
  contentType: "application/pdf",
  linkMode: "imported_file",
};
const importPdf =
  (more: object, answer?: () => Response, requestId: string | undefined = "pdf") =>
  (l: Library) => {
    l.remote.data = pdfData;
    if (answer) l.remote.routes.push([/\/file(\/view\/url)?$/, answer]);
    return l.rpc("pdf.import", { ...pdf, ...more }, requestId);
  };
const versions = (answer: () => Response): Library["remote"]["routes"][number] => [/format=versions/, answer];
const at7 = { headers: { "Last-Modified-Version": "7" } };

const READS: Row[] = [
  [
    "no key for the web",
    "zotero.search",
    l => (l.keys.delete("WEB"), search(l)),
    "UNAUTHORIZED",
    "Zotero Web key required",
  ],
  ["the key is not valid any more", "zotero.search", searchWith(401), "UNAUTHORIZED", "Zotero HTTP 401"],
  ["the key may not do this", "zotero.search", searchWith(403), "UNAUTHORIZED", "Zotero HTTP 403"],
  ["Zotero does not take the request", "zotero.search", searchWith(400), "INVALID_REQUEST", "Zotero HTTP 400"],
  ["no such library", "zotero.search", searchWith(404), "SERVICE_ERROR", "Zotero HTTP 404"],
  ["a failure of Zotero", "zotero.search", searchWith(500), "SERVICE_ERROR", "Zotero HTTP 500"],
  ["too many requests", "zotero.search", searchWith(429), "RESOURCE_LIMIT_EXCEEDED", "Zotero HTTP 429"],
  [
    "Zotero asked for a pause",
    "zotero.search",
    async l => {
      await searchWith(429)(l).catch(() => {});
      l.remote.status.GET = 200;
      return search(l);
    },
    "RESOURCE_LIMIT_EXCEEDED",
    "Zotero Backoff",
  ],
  [
    "no Zotero on this computer",
    "zotero.search",
    l => ((l.remote.lost = "status"), search(l, DESKTOP)),
    "SERVICE_ERROR",
    "fetch failed",
  ],
  [
    "a Zotero that is too old",
    "zotero.search",
    l => ((l.remote.server = null), search(l, DESKTOP)),
    "CAPABILITY_UNSUPPORTED",
    "Zotero Desktop server ID required",
  ],
  [
    "the versions of the library without that of the library",
    "zotero.changes",
    l => (l.remote.routes.push(versions(() => Response.json({}))), l.rpc("changes", { connection: WEB })),
    "SERVICE_ERROR",
    "Missing Zotero library version",
  ],
  [
    "versions that cannot be",
    "zotero.changes",
    l => (
      l.remote.routes.push(versions(() => Response.json({ [KEY]: 9 }, at7))),
      l.rpc("changes", { connection: WEB })
    ),
    "SERVICE_ERROR",
    "Incomplete or inconsistent Zotero version index",
  ],
  [
    "a record that has gone since the versions were read",
    "zotero.changes",
    l => {
      l.remote.routes.push(
        versions(() => Response.json({ [KEY]: 7 }, at7)),
        [/itemKey=/, () => Response.json([])],
      );
      return l.rpc("changes", { connection: WEB });
    },
    "REVIEW_CONFLICT",
    "Zotero items changed. Run a full rescan.",
  ],
  [
    "another scan was faster",
    "zotero.changes",
    l => {
      let scans = 0;
      l.remote.routes.push([/itemKey=/, () => Response.json([{ key: KEY, version: 7, data: {} }])]);
      const scan = () => l.rpc("changes", { connection: WEB });
      // The second scan starts and ends while the first one waits for its answer.
      const { routes } = l.remote;
      const answer = () => Response.json({ [KEY]: 7 }, at7);
      routes.unshift(
        versions(() => {
          if (scans++) return answer();
          const response = answer();
          response.json = async () => (await scan(), { [KEY]: 7 });
          return response;
        }),
      );
      return scan();
    },
    "REVIEW_CONFLICT",
    "Zotero cursor changed. Refresh.",
  ],
  [
    "another server than in the list",
    "zotero.pdf.import",
    importPdf({ server: "S" }),
    "REVIEW_CONFLICT",
    "Expired attachment selection",
  ],
  [
    "a PDF without a request ID",
    "zotero.pdf.import",
    l => l.rpc("pdf.import", pdf),
    "INVALID_REQUEST",
    "Expired attachment selection",
  ],
  [
    "a PDF for an old revision",
    "zotero.pdf.import",
    importPdf({ expectedRevision: 2 }),
    "REVIEW_CONFLICT",
    "Citation changed",
  ],
  [
    "a PDF that has changed",
    "zotero.pdf.import",
    importPdf({ version: 6 }),
    "REVIEW_CONFLICT",
    "Zotero attachment changed",
  ],
  [
    "a PDF that Zotero sends from elsewhere",
    "zotero.pdf.import",
    importPdf({}, () => Response.redirect("https://example.com/x.pdf", 302)),
    "SERVICE_ERROR",
    "Unexpected Zotero download host",
  ],
  [
    "a PDF that does not come",
    "zotero.pdf.import",
    importPdf({}, () => new Response(null, { status: 404 })),
    "SERVICE_ERROR",
    "PDF download failed",
  ],
  [
    "a PDF that is not a file of this computer",
    "zotero.pdf.import",
    importPdf({ connection: DESKTOP, server: "S" }, () => new Response("https://example.com/x.pdf")),
    "INVALID_REQUEST",
    "Local Zotero PDF required",
  ],
  [
    "a PDF that Zotero does not keep itself",
    "zotero.pdf.import",
    importPdf({ connection: DESKTOP, server: "S" }, () => new Response(pathToFileURL(path.resolve("x.pdf")).href)),
    "INVALID_REQUEST",
    "Use the file picker for external Zotero PDFs",
  ],
];

const PREVIEWS: Row[] = [
  [
    "an answer that is no record",
    "zotero.sync.preview",
    l => (l.remote.routes.push([/items/, () => Response.json({})]), l.preview()),
    "SERVICE_ERROR",
    "Invalid Zotero object",
  ],
  [
    "a note as a source",
    "zotero.sync.preview",
    l => ((l.remote.data = noteData), l.preview({ direction: "import" })),
    "INVALID_REQUEST",
    "Expected bibliographic record",
  ],
  [
    "no record to import",
    "zotero.sync.preview",
    l => l.preview({ direction: "import", key: undefined }),
    "INVALID_REQUEST",
    "Select a Zotero record",
  ],
  [
    "no source to send",
    "zotero.sync.preview",
    l => l.preview({ citationId: "none" }),
    "INVALID_REQUEST",
    "Select a project citation",
  ],
  [
    "a collection for a record that is there",
    "zotero.sync.preview",
    l => l.preview({ collection: KEY }),
    "INVALID_REQUEST",
    "Select a collection only for new items",
  ],
  [
    "a record that is linked with another source",
    "zotero.sync.preview",
    async l => {
      await l.apply(l.preview({ direction: "import" }));
      return l.preview({ direction: "import", citationId: "t" });
    },
    "REVIEW_CONFLICT",
    "Already linked. Select the existing ADEPT source: s",
  ],
  [
    "a note that has changed since the list",
    "zotero.sync.preview",
    l => ((l.remote.data = noteData), l.preview({ ...note, direction: "import", expectedVersion: 6 })),
    "REVIEW_CONFLICT",
    "Zotero material changed. Reload the list.",
  ],
  [
    "a note of another record",
    "zotero.sync.preview",
    l => ((l.remote.data = { ...noteData, parentItem: KEY }), l.preview({ ...note, direction: "import" })),
    "REVIEW_CONFLICT",
    "Zotero parent or material changed",
  ],
  [
    "a highlight to Zotero",
    "zotero.sync.preview",
    l => (
      (l.remote.data = { ...noteData, itemType: "annotation" }),
      l.preview({ ...note, kind: "annotation", text: "x" })
    ),
    "INVALID_REQUEST",
    "Only selected nonempty notes can be sent",
  ],
  [
    "no note to import",
    "zotero.sync.preview",
    l => l.preview({ ...note, key: undefined, direction: "import" }),
    "INVALID_REQUEST",
    "Select a Zotero material",
  ],
  [
    "an annotation that is no highlight",
    "zotero.sync.preview",
    l => (
      (l.remote.data = { ...noteData, itemType: "annotation", annotationType: "ink" }),
      l.preview({ ...note, kind: "annotation", direction: "import" })
    ),
    "INVALID_REQUEST",
    "Expected a highlight",
  ],
  [
    "a revision that was sent",
    "zotero.sync.preview",
    async l => (await l.apply(l.preview()), l.preview()),
    "REVIEW_CONFLICT",
    "Zotero citation revision already sent. Refresh the linked record.",
  ],
  [
    "a revision whose write has no answer",
    "zotero.sync.preview",
    async l => (await writeWith(500)(l).catch(() => {}), l.preview()),
    "ATTEMPT_UNCERTAIN",
    "Zotero write awaiting reconciliation. Check receipt first.",
  ],
];

/** The failures after which nothing is written, in the project or in Zotero. */
const REFUSED: Row[] = [
  [
    "no request ID",
    "zotero.sync.apply",
    l => l.rpc("sync.apply", { planId: PLAN }),
    "INVALID_REQUEST",
    "Missing Zotero request ID",
  ],
  [
    "a plan that has ended",
    "zotero.sync.apply",
    l => l.rpc("sync.apply", { planId: PLAN }, "r"),
    "REVIEW_CONFLICT",
    "Expired Zotero plan",
  ],
  [
    "conflicts that nobody has reviewed",
    "zotero.sync.apply",
    l => l.apply(l.preview(), {}),
    "REVIEW_CONFLICT",
    "Review Zotero field conflicts",
  ],
  [
    "nothing to send",
    "zotero.sync.apply",
    l => ((l.remote.data = { itemType: "journalArticle", title: "Source", DOI: "10.0000/s" }), l.apply(l.preview())),
    "INVALID_REQUEST",
    "No Zotero changes to send",
  ],
  [
    "another Zotero than in the preview",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ connection: DESKTOP });
      l.remote.server = "T";
      return l.apply(planned);
    },
    "REVIEW_CONFLICT",
    "Zotero instance changed",
  ],
  [
    "no key for the web any more",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview();
      l.keys.delete("WEB");
      return l.apply(planned);
    },
    "UNAUTHORIZED",
    "Zotero Web key required",
  ],
  [
    "a record that has changed since the preview",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ direction: "import" });
      l.remote.version = 8;
      return l.apply(planned);
    },
    "REVIEW_CONFLICT",
    "Zotero conflict",
  ],
  [
    "a note that has changed without a new version",
    "zotero.sync.apply",
    async l => {
      l.remote.data = noteData;
      const planned = await l.preview({ ...note, direction: "import" });
      l.remote.data = { ...noteData, note: "M" };
      return l.apply(planned);
    },
    "REVIEW_CONFLICT",
    "Zotero material changed",
  ],
  [
    "a note for a source that has changed",
    "zotero.sync.apply",
    async l => {
      l.remote.data = noteData;
      const planned = await l.preview({ ...note, direction: "import" });
      l.edit("New");
      return l.apply(planned);
    },
    "REVIEW_CONFLICT",
    "Citation changed",
  ],
  ...(["import", "send"] as const).map((direction): Row => [
    `a source that has changed since the preview: ${direction}`,
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ direction });
      l.edit("New");
      return l.apply(planned);
    },
    "REVIEW_CONFLICT",
    "Citation changed",
  ]),
  [
    "a record that another plan has linked",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ direction: "import", citationId: "t" });
      await l.apply(l.preview({ direction: "import" }));
      return l.apply(planned);
    },
    "REVIEW_CONFLICT",
    "Already linked. Refresh Zotero search",
  ],
  [
    "a revision that another plan sends now",
    "zotero.sync.apply",
    async l => {
      const plans = [await l.preview(), await l.preview()];
      const first = l.apply(plans[0]);
      await Promise.resolve();
      return Promise.all([l.apply(plans[1]), first]);
    },
    "ATTEMPT_ACTIVE",
    "Zotero citation send in progress",
  ],
  [
    "a revision that another plan has sent",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview();
      await l.apply(l.preview());
      return l.apply(planned);
    },
    "REVIEW_CONFLICT",
    "Zotero citation revision already sent. Refresh the linked record.",
  ],
  ["Zotero does not take the write", "zotero.sync.apply", writeWith(400), "INVALID_REQUEST", "Zotero HTTP 400"],
  ["the key is not valid any more", "zotero.sync.apply", writeWith(401), "UNAUTHORIZED", "Zotero HTTP 401"],
  ["the key may only read", "zotero.sync.apply", writeWith(403), "UNAUTHORIZED", "Zotero HTTP 403"],
  ["the record has another version", "zotero.sync.apply", writeWith(412), "REVIEW_CONFLICT", "Zotero HTTP 412"],
  ["too many requests", "zotero.sync.apply", writeWith(429), "RESOURCE_LIMIT_EXCEEDED", "Zotero HTTP 429"],
  [
    "Zotero does not take the new record",
    "zotero.sync.apply",
    l => {
      l.remote.created = () => ({ successful: {}, failed: { 0: { code: 400, message: "No" } } });
      return l.apply(l.preview({ key: undefined }));
    },
    "INVALID_REQUEST",
    "Zotero rejected creation",
  ],
];

/** The failures after which the write may be in Zotero. */
const UNCERTAIN: Row[] = [
  ["a failure of Zotero", "zotero.sync.apply", writeWith(500), "ATTEMPT_UNCERTAIN", "Zotero HTTP 500"],
  ["an unknown answer", "zotero.sync.apply", writeWith(404), "ATTEMPT_UNCERTAIN", "Zotero HTTP 404"],
  ...["PATCH", "POST"].map((lost): Row => [
    `the connection ends during the ${lost}`,
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview(lost === "POST" ? { key: undefined } : {});
      l.remote.lost = lost;
      return l.apply(planned);
    },
    "ATTEMPT_UNCERTAIN",
    "fetch failed",
  ]),
  [
    "a new record without a word about it",
    "zotero.sync.apply",
    l => ((l.remote.created = () => ({})), l.apply(l.preview({ key: undefined }))),
    "ATTEMPT_UNCERTAIN",
    "Zotero did not confirm creation",
  ],
  [
    "the same plan again",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview();
      l.remote.status.PATCH = 500;
      await l.apply(planned).catch(() => {});
      return l.apply(planned);
    },
    "ATTEMPT_UNCERTAIN",
    "Zotero patch awaiting reconciliation",
  ],
  [
    "another plan for the same revision",
    "zotero.sync.apply",
    async l => {
      const other = await l.preview();
      await writeWith(500)(l).catch(() => {});
      return l.apply(other);
    },
    "ATTEMPT_UNCERTAIN",
    "Zotero write awaiting reconciliation. Check receipt first.",
  ],
];

const OTHERS: Row[] = [
  [
    "a request ID of another plan",
    "zotero.sync.apply",
    async l => {
      const [first, second] = [await l.preview(), await l.preview()];
      await l.rpc("sync.apply", { planId: first.planId, resolveConflicts: true }, "same");
      return l.rpc("sync.apply", { planId: second.planId, resolveConflicts: true }, "same");
    },
    "REQUEST_ID_REUSED",
    "Zotero request ID reused for a different preview",
  ],
  [
    "a request ID that is in the journal",
    "zotero.sync.apply",
    async l => l.rpc("sync.apply", { planId: (await l.preview()).planId }, "create"),
    "REQUEST_ID_REUSED",
    "Zotero request ID already committed",
  ],
  [
    "no request ID",
    "zotero.sync.cancel",
    l => l.rpc("sync.cancel", { planId: PLAN }),
    "INVALID_REQUEST",
    "Missing Zotero request ID",
  ],
  [
    "a plan that has ended",
    "zotero.sync.cancel",
    l => l.rpc("sync.cancel", { planId: PLAN }, "r"),
    "REVIEW_CONFLICT",
    "Expired Zotero plan",
  ],
  [
    "the record is not as it was sent",
    "zotero.sync.receipt",
    async l => {
      const planned = await l.preview();
      l.remote.lost = "PATCH";
      await l.apply(planned).catch(() => {});
      return l.rpc("sync.receipt", { planId: planned.planId });
    },
    "REVIEW_CONFLICT",
    "Zotero conflict. Review the remote record before retrying.",
  ],
  [
    "a receipt from another Zotero",
    "zotero.sync.receipt",
    async l => {
      const planned = await l.preview({ connection: DESKTOP });
      l.remote.lost = "PATCH";
      await l.apply(planned).catch(() => {});
      l.remote.server = "T";
      return l.rpc("sync.receipt", { planId: planned.planId });
    },
    "REVIEW_CONFLICT",
    "Zotero instance changed",
  ],
];

/** Sends the request of a row and compares its failure. Returns the library as the request left it. */
async function check(t: TestContext, [label, method, run, code, message]: Row) {
  const l = library(t);
  const failure = await run(l).then(
    () => assert.fail(`${method} must fail: ${label}`),
    (error: unknown) => failureOf(error),
  );
  assert.deepEqual([failure.code, failure.message], [code, message], `${method}: ${label}`);
  const declared: string[] = [...RPC_COMMON_ERRORS, ...rpcMethods[method].errors];
  assert.ok(declared.includes(code), `${method} does not declare ${code}`);
  assert.doesNotMatch(JSON.stringify(failure), /s3cret/, label);
  return { open: l.open(), certain: nothingWritten(new ClientRpcError(failure)) };
}

test("Zotero: what fails while it is read", async t => {
  for (const row of READS) await check(t, row);
});

test("Zotero: what fails in a preview", async t => {
  for (const row of PREVIEWS) await check(t, row);
});

test("Zotero: what fails before anything is written", async t => {
  // The window gives up the plan, and the host does not wait for an outcome either.
  for (const row of REFUSED) assert.deepEqual(await check(t, row), { open: 0, certain: true }, row[0]);
});

test("Zotero: what fails when the write may have been made", async t => {
  for (const row of UNCERTAIN) assert.deepEqual(await check(t, row), { open: 1, certain: false }, row[0]);
});

test("Zotero: request IDs, cancelled plans and receipts", async t => {
  for (const row of OTHERS) await check(t, row);
});

test("the desktop app gives the window the code and the details of a failure, and a good answer as it is", async t => {
  const { window } = globalThis as { window?: unknown };
  t.after(() => Object.assign(globalThis, { window }));
  const calls: unknown[][] = [];
  let work = async (): Promise<unknown> => null;
  // Electron copies what goes to the window. Of an error it would keep only the message.
  const bridge = async (...args: unknown[]) => (calls.push(args), structuredClone(await answerOf(work)));
  Object.assign(globalThis, { window: { adeptDesktop: { library: bridge } } });

  work = async () => ({ key: KEY });
  assert.deepEqual(await desktopLibrary("p", "sync.apply", { planId: PLAN }), { key: KEY });
  assert.deepEqual(calls, [["p", "sync.apply", { planId: PLAN }]]);
  // The user has closed the dialog.
  work = async () => null;
  assert.equal(await desktopLibrary("p", "attach"), null);

  const failed = () =>
    desktopLibrary("p", "status").then(
      () => assert.fail("must fail"),
      (error: unknown) => (assert.ok(error instanceof ClientRpcError), [error.message, error.failure]),
    );
  const { failure } = new ServiceError("REVIEW_CONFLICT", "Zotero conflict", { version: 8 });
  work = () => Promise.reject(new ServiceError("REVIEW_CONFLICT", "Zotero conflict", { version: 8 }));
  assert.deepEqual(await failed(), ["Zotero conflict", failure]);
  work = () => Promise.reject(Error("Choose a new publication folder"));
  const plain = { version: 1, code: "SERVICE_ERROR", message: "Choose a new publication folder" };
  assert.deepEqual(await failed(), [plain.message, plain]);
});
