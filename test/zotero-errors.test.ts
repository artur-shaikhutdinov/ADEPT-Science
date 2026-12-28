// The codes of the errors of Zotero (R3, #63). A client decides by the code what to do next, above all whether a write can
// have reached Zotero, so each error has a row here: how it comes, its code and its message. Zotero is replaced by a
// function: nothing here asks the network, the keychain or a Zotero of this computer.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { paperRpc } from "../apps/server/src/paper.ts";
import { Zotero } from "../apps/server/src/zotero.ts";
import { answerOf } from "../apps/desktop/src/desktop-answer.ts";
import { desktopLibrary } from "../apps/web/src/lib/desktopLibrary.ts";
import { changedRecord, nothingWritten, planToCheck } from "../apps/web/src/lib/zoteroBatch.ts";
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

/** What `fetch` throws, as Node makes it. The test with a real connection below has the same errors. */
const fetchFailed = (code: string, more: object = {}) =>
  new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code, ...more }) });
/** Nobody listens at the address. `localhost` has two of them, and then `fetch` has an error for each. */
const refused = () => {
  const one = (address: string) =>
    Object.assign(new Error(`connect ECONNREFUSED ${address}`), { code: "ECONNREFUSED", syscall: "connect", address });
  const cause = Object.assign(new AggregateError([one("::1"), one("127.0.0.1")]), { code: "ECONNREFUSED" });
  return new TypeError("fetch failed", { cause });
};
const unknownName = () => fetchFailed("ENOTFOUND", { syscall: "getaddrinfo" });
/** The connection was there and has ended. */
const reset = () => fetchFailed("ECONNRESET", { syscall: "read" });
const timeLimit = () => new DOMException("The operation was aborted due to timeout", "TimeoutError");
/** The answer has begun and ends early. */
const cutShort = () => {
  const cut = new ReadableStream({
    pull: controller =>
      controller.error(
        new TypeError("terminated", {
          cause: Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" }),
        }),
      ),
  });
  return new Response(cut, { headers: { "Last-Modified-Version": "7" } });
};

/** A project with the source `s`, and a Zotero with the record KEY. A row changes what this Zotero answers. */
function library(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-zotero-errors-"));
  const project = new Project(path.join(dir, "project"));
  const remote = {
    /** The status of the answers, by the method of the request. */
    status: { GET: 200, PATCH: 204, POST: 200 } as Record<string, number>,
    /** Instead of an answer, by the method of the request: `fetch` fails. `status` and `authorize` are for the desktop. */
    lost: {} as Record<string, (() => Error) | undefined>,
    server: "S" as string | null,
    version: 7,
    data: { itemType: "journalArticle", title: "Z", DOI: "10.0000/z" } as Record<string, unknown>,
    /** The answer to a new record. */
    created: (sent: { key: string }): object => ({ successful: { 0: { key: sent.key, version: 8 } } }),
    /** The new records that Zotero was asked for. */
    posted: [] as { key: string }[],
    /** The versions that the changes of the record were for. */
    patched: [] as string[],
    /** The answers to other routes. */
    routes: [] as [route: RegExp, answer: () => Response][],
  };
  const stand: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url.endsWith("/api/")) {
      if (remote.lost.status) throw remote.lost.status();
      const headers = { "Zotero-API-Version": "3", ...(remote.server ? { "Zotero-Server-ID": remote.server } : {}) };
      return new Response("", { headers });
    }
    if (url.endsWith("/local/authorize")) {
      if (remote.lost.authorize) throw remote.lost.authorize();
      return Response.json({ key: DESKTOP_SECRET, remember: true });
    }
    if (url.endsWith("/keys/current") && !remote.lost.GET) return Response.json({ userID: 1, access: {} });
    if (method === "PATCH") remote.patched.push(new Headers(init!.headers).get("If-Unmodified-Since-Version")!);
    if (method === "POST") remote.posted.push(JSON.parse(String(init!.body))[0]);
    if (remote.lost[method]) throw remote.lost[method]();
    const status = remote.status[method];
    if (status >= 300) return new Response(null, { status });
    const special = remote.routes.find(([route]) => route.test(url));
    if (special) return special[1]();
    if (method === "PATCH") return new Response(null, { status, headers: { "Last-Modified-Version": "8" } });
    if (method === "POST") return Response.json(remote.created(JSON.parse(String(init!.body))[0]));
    return Response.json({ key: KEY, version: remote.version, data: remote.data });
  };
  const keys = new InMemoryKeychainBackend();
  const startZotero = () => new Zotero(keys, stand, path.join(dir, "host.sqlite"));
  let zotero = startZotero();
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
  /** A field that is undefined in `more` is left out, as in a request. */
  const preview = (more: object = {}) => {
    const params = { connection: WEB, citationId: "s", direction: "send", key: KEY, ...more };
    return rpc("sync.preview", JSON.parse(JSON.stringify(params)));
  };
  const apply = async (planned: Promise<{ planId: string }>, more: object = { resolveConflicts: true }) => {
    const { planId } = await planned;
    return rpc("sync.apply", { planId, ...more }, `zotero-${planId}`);
  };
  /** Another source. */
  const add = (citationId: string) =>
    paperRpc(
      project,
      "citation.create",
      { citationId, expectedRevision: 0, source: { citeKey: citationId, title: citationId } },
      `create-${citationId}`,
    );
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
  const restart = () => (zotero.close(), (zotero = startZotero()));
  return { remote, keys, zotero, rpc, preview, apply, add, edit, open, restart };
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
/** A search that does not get an answer. */
const searchLost = (error: () => Error) => (l: Library) => {
  l.remote.lost.GET = error;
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
/** Sends the source to Zotero, whose answer to the write does not come. */
const writeLost = (method: string, error: () => Error) => async (l: Library) => {
  const planned = await l.preview(method === "POST" ? { key: undefined } : {});
  l.remote.lost[method] = error;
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
  ["Zotero is overloaded", "zotero.search", searchWith(503), "SERVICE_ERROR", "Zotero HTTP 503"],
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
    l => ((l.remote.lost.status = refused), search(l, DESKTOP)),
    "TRANSPORT_ERROR",
    "Zotero Desktop is not running or cannot be reached (ECONNREFUSED)",
  ],
  [
    "no Zotero on this computer",
    "zotero.status",
    l => ((l.remote.lost.status = refused), l.zotero.status()),
    "TRANSPORT_ERROR",
    "Zotero Desktop is not running or cannot be reached (ECONNREFUSED)",
  ],
  [
    "no internet",
    "zotero.search",
    searchLost(unknownName),
    "TRANSPORT_ERROR",
    "The Zotero web service cannot be reached (ENOTFOUND)",
  ],
  [
    "no internet",
    "zotero.connect",
    l => ((l.remote.lost.GET = unknownName), l.zotero.connect(SECRET)),
    "TRANSPORT_ERROR",
    "The Zotero web service cannot be reached (ENOTFOUND)",
  ],
  [
    "the connection ends",
    "zotero.search",
    searchLost(reset),
    "TRANSPORT_ERROR",
    "The Zotero web service did not answer (ECONNRESET)",
  ],
  [
    "no answer in time",
    "zotero.search",
    searchLost(timeLimit),
    "TRANSPORT_ERROR",
    "The Zotero web service did not answer (TimeoutError)",
  ],
  [
    "an answer that ends early",
    "zotero.search",
    l => (l.remote.routes.push([/items/, cutShort]), search(l)),
    "TRANSPORT_ERROR",
    "The Zotero web service did not answer (UND_ERR_SOCKET)",
  ],
  [
    "an answer that ends early",
    "zotero.changes",
    l => (l.remote.routes.push(versions(cutShort)), l.rpc("changes", { connection: WEB })),
    "TRANSPORT_ERROR",
    "The Zotero web service did not answer (UND_ERR_SOCKET)",
  ],
  // An answer, though not one of Zotero: `fetch` has no code for it.
  [
    "a redirect",
    "zotero.search",
    searchLost(() => new TypeError("fetch failed", { cause: new Error("unexpected redirect") })),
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
    "a PDF whose server is not there",
    "zotero.pdf.import",
    importPdf({}, () => {
      throw unknownName();
    }),
    "TRANSPORT_ERROR",
    "The Zotero web service cannot be reached (ENOTFOUND)",
  ],
  [
    "a PDF that ends early",
    "zotero.pdf.import",
    importPdf({}, cutShort),
    "TRANSPORT_ERROR",
    "The Zotero web service did not answer (UND_ERR_SOCKET)",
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
  [
    "the record has gone",
    "zotero.sync.apply",
    writeWith(404),
    "REVIEW_CONFLICT",
    "Zotero HTTP 404: the record or the library is not there any more",
  ],
  [
    "the library has gone",
    "zotero.sync.apply",
    writeWith(404, { key: undefined }),
    "REVIEW_CONFLICT",
    "Zotero HTTP 404: the record or the library is not there any more",
  ],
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

/**
 * The failures while the host reads from Zotero before it writes, or has no connection for the write. Nothing is written,
 * in the project or in Zotero.
 */
const NOT_YET: Row[] = [
  ...(["send", "import"] as const).map((direction): Row => [
    `Zotero has been closed since the preview: ${direction}`,
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ connection: DESKTOP, direction });
      l.remote.lost.status = refused;
      return l.apply(planned);
    },
    "TRANSPORT_ERROR",
    "Zotero Desktop is not running or cannot be reached (ECONNREFUSED)",
  ]),
  [
    "nobody has answered the question of Zotero in time",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ connection: DESKTOP });
      l.remote.lost.authorize = timeLimit;
      return l.apply(planned);
    },
    "TRANSPORT_ERROR",
    "Zotero Desktop did not answer (TimeoutError)",
  ],
  [
    "the connection ends while the record is read again",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ direction: "import" });
      l.remote.lost.GET = reset;
      return l.apply(planned);
    },
    "TRANSPORT_ERROR",
    "The Zotero web service did not answer (ECONNRESET)",
  ],
  [
    "the record ends early when it is read again",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ direction: "import" });
      l.remote.routes.push([/items/, cutShort]);
      return l.apply(planned);
    },
    "TRANSPORT_ERROR",
    "The Zotero web service did not answer (UND_ERR_SOCKET)",
  ],
  [
    "the record has gone since the preview",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ direction: "import" });
      l.remote.status.GET = 404;
      return l.apply(planned);
    },
    "REVIEW_CONFLICT",
    "Zotero HTTP 404: the record or the library is not there any more",
  ],
  ...["PATCH", "POST"].flatMap((method): Row[] => [
    [
      `no connection for the ${method}`,
      "zotero.sync.apply",
      writeLost(method, refused),
      "TRANSPORT_ERROR",
      "The Zotero web service cannot be reached (ECONNREFUSED)",
    ],
    [
      `the name is unknown for the ${method}`,
      "zotero.sync.apply",
      writeLost(method, unknownName),
      "TRANSPORT_ERROR",
      "The Zotero web service cannot be reached (ENOTFOUND)",
    ],
    [
      `no connection in time for the ${method}`,
      "zotero.sync.apply",
      writeLost(method, () => fetchFailed("UND_ERR_CONNECT_TIMEOUT")),
      "TRANSPORT_ERROR",
      "The Zotero web service cannot be reached (UND_ERR_CONNECT_TIMEOUT)",
    ],
  ]),
];

/** The failures after which the write may be in Zotero. */
const UNCERTAIN: Row[] = [
  ...[500, 502, 503, 504].map((status): Row => [
    `HTTP ${status}`,
    "zotero.sync.apply",
    writeWith(status),
    "ATTEMPT_UNCERTAIN",
    `Zotero HTTP ${status}`,
  ]),
  ...["PATCH", "POST"].flatMap((method): Row[] => [
    [
      `the connection ends during the ${method}`,
      "zotero.sync.apply",
      writeLost(method, reset),
      "ATTEMPT_UNCERTAIN",
      "The Zotero web service did not answer (ECONNRESET)",
    ],
    [
      `no answer to the ${method} in time`,
      "zotero.sync.apply",
      writeLost(method, timeLimit),
      "ATTEMPT_UNCERTAIN",
      "The Zotero web service did not answer (TimeoutError)",
    ],
    [
      `an unknown error during the ${method}`,
      "zotero.sync.apply",
      writeLost(method, () => new TypeError("fetch failed")),
      "ATTEMPT_UNCERTAIN",
      "fetch failed",
    ],
  ]),
  [
    "one of the two addresses has taken the connection",
    "zotero.sync.apply",
    writeLost("PATCH", () => {
      const [first, second] = [refused().cause as AggregateError, reset().cause];
      return new TypeError("fetch failed", { cause: new AggregateError([first.errors[0], second]) });
    }),
    "ATTEMPT_UNCERTAIN",
    "The Zotero web service did not answer (ECONNREFUSED)",
  ],
  [
    "the answer to a new record ends early",
    "zotero.sync.apply",
    async l => {
      const planned = await l.preview({ key: undefined });
      l.remote.routes.push([/items$/, cutShort]);
      return l.apply(planned);
    },
    "ATTEMPT_UNCERTAIN",
    "The Zotero web service did not answer (UND_ERR_SOCKET)",
  ],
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
      l.remote.lost.PATCH = reset;
      await l.apply(planned).catch(() => {});
      l.remote.version = 8;
      return l.rpc("sync.receipt", { planId: planned.planId });
    },
    "REVIEW_CONFLICT",
    `Zotero conflict: the record ${KEY} has other contents than were sent. ADEPT does not wait for this write any more. ` +
      "Compare the record before a new preview.",
  ],
  [
    "the record is as it was sent, but has its old version",
    "zotero.sync.receipt",
    async l => {
      const planned = await l.preview();
      l.remote.lost.PATCH = reset;
      await l.apply(planned).catch(() => {});
      l.remote.data = { ...l.remote.data, title: "Source", DOI: "10.0000/s" };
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
      l.remote.lost.PATCH = reset;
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
  if (code === "TRANSPORT_ERROR") {
    // Without these details the client would think that the host is lost.
    const [zotero, sent] = [message.includes("Desktop") ? "desktop" : "web", message.includes("did not answer")];
    assert.deepEqual(failure.details, { zotero, sent }, label);
  }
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

test("Zotero: what fails before the write is sent", async t => {
  for (const row of NOT_YET) assert.deepEqual(await check(t, row), { open: 0, certain: true }, row[0]);
});

test("Zotero: what fails when the write may have been made", async t => {
  for (const row of UNCERTAIN) assert.deepEqual(await check(t, row), { open: 1, certain: false }, row[0]);
});

test("Zotero: request IDs, cancelled plans and receipts", async t => {
  for (const row of OTHERS) await check(t, row);
});

/** A Zotero on this computer that ends each request as `answer` says, asked with the `fetch` of Node. */
async function realZotero(t: TestContext, answer: http.RequestListener) {
  const l = library(t);
  const server = http.createServer(answer);
  await new Promise<void>(resolve => server.listen(0, "localhost", resolve));
  const { port } = server.address() as AddressInfo;
  const stop = () => new Promise<void>(resolve => (server.close(() => resolve()), server.closeAllConnections()));
  t.after(() => stop().catch(() => {}));
  const stand = (l.zotero as unknown as { http: typeof fetch }).http;
  /** From now on the requests with this method go over a connection. */
  const connect = (method: string) =>
    Object.assign(l.zotero, {
      http: ((input, init) =>
        (init?.method ?? "GET") === method
          ? fetch(`http://localhost:${port}/`, init)
          : stand(input, init)) satisfies typeof fetch,
    });
  return { ...l, connect, stop };
}

/** Loses the answer to a write, and gives its plan. */
async function loseWrite(l: Library, more: object = {}) {
  const { planId } = await l.preview(more);
  l.remote.lost = { PATCH: reset, POST: reset };
  const failure = failureOf(await l.apply(Promise.resolve({ planId })).catch((error: unknown) => error));
  l.remote.lost = {};
  assert.deepEqual([failure.code, (failure.details as { planId: string }).planId], ["ATTEMPT_UNCERTAIN", planId]);
  return planId;
}
const codeOf = async (work: Promise<unknown>) =>
  work.then(
    () => "ok",
    (error: unknown) => failureOf(error).code,
  );
/** Asks for the receipt of a write whose record is not in Zotero, or is there again afterwards. */
async function receiptWhileMissing(l: Library, planId: string) {
  l.remote.status.GET = 404;
  const receipt = await l.rpc("sync.receipt", { planId });
  l.remote.status.GET = 200;
  return receipt;
}

test("Zotero: a new record that has not arrived can be sent again, with the same key", async t => {
  const collection = { kind: "collection", key: undefined, citationId: undefined, name: "C" };
  const newNote = { kind: "note", parent: "PARENT23", key: undefined, text: "N" };
  for (const more of [{ key: undefined }, newNote, collection]) {
    const l = library(t);
    const planId = await loseWrite(l, more);
    const [{ key }] = l.remote.posted;
    assert.equal(l.open(), 1);
    assert.deepEqual(await receiptWhileMissing(l, planId), { key, written: false });
    assert.equal(l.open(), 0, "the host does not wait any more");
    assert.equal(await l.rpc("sync.receipt", { planId }), null);

    // Zotero refuses the next write, or does not get it. The first one may still arrive, also after a restart.
    l.remote.status.POST = 403;
    assert.equal(await codeOf(l.apply(l.preview(more))), "UNAUTHORIZED");
    l.restart();
    l.remote.lost.POST = refused;
    assert.equal(await codeOf(l.apply(l.preview(more))), "TRANSPORT_ERROR");
    l.remote.lost = {};
    l.remote.status.POST = 200;
    // It has arrived. Zotero does not make a second record with this key.
    const { created } = l.remote;
    l.remote.created = () => ({ successful: {}, failed: { 0: { code: 412, message: "Modified" } } });
    const there = failureOf(await l.apply(l.preview(more)).catch((error: unknown) => error));
    assert.deepEqual(
      [there.code, there.message],
      ["REVIEW_CONFLICT", `Zotero already has this record. Select it: ${key}`],
    );
    assert.equal(l.open(), 0);
    // Or it never has.
    l.remote.created = created;
    assert.equal((await l.apply(l.preview(more))).key, key);
    assert.deepEqual(
      l.remote.posted.map(record => record.key),
      Array(5).fill(key),
    );
  }
});

test("Zotero: the key of a new record that has not arrived stays with its source, and is used once", async t => {
  const l = library(t);
  await receiptWhileMissing(l, await loseWrite(l, { key: undefined }));
  // Another record is no matter of this key.
  await l.apply(l.preview({ kind: "collection", key: undefined, citationId: undefined, name: "C" }));
  l.edit("New");
  const again = await loseWrite(l, { key: undefined });
  const [key, other, second] = l.remote.posted.map(record => record.key);
  assert.notEqual(other, key);
  assert.equal(second, key);
  // The answer was lost once more, but the record is there now.
  l.remote.routes.push([
    new RegExp(`/items/${key}$`),
    () => Response.json({ key, version: 9, data: l.remote.posted[2] }),
  ]);
  assert.deepEqual(await l.rpc("sync.receipt", { planId: again }), { key, version: 9, reconciled: true });
  l.edit("Newer");
  await l.apply(l.preview({ key: undefined }));
  assert.notEqual(l.remote.posted.at(-1)!.key, key);
});

test("Zotero: the key of a new record that has not arrived is not for another record", async t => {
  const source = { key: undefined };
  const collection = { kind: "collection", key: undefined, citationId: undefined, name: "C" };
  const others: [lost: object, other: object][] = [
    [source, { ...source, citationId: "other" }],
    [source, { ...source, connection: { channel: "web", library: "groups/5" } }],
    [collection, { ...collection, name: "D" }],
    [collection, { ...collection, connection: { channel: "web", library: "groups/5" } }],
  ];
  for (const [lost, other] of others) {
    const l = library(t);
    l.add("other");
    await receiptWhileMissing(l, await loseWrite(l, lost));
    await l.apply(l.preview(other));
    await l.apply(l.preview(lost));
    const [key, another, again] = l.remote.posted.map(record => record.key);
    assert.notEqual(another, key, JSON.stringify(other));
    assert.equal(again, key, JSON.stringify(other));
  }
});

test("Zotero: a change that is not there can be sent again, and one that may be there cannot", async t => {
  const lost = async () => {
    const l = library(t);
    return { ...l, planId: await loseWrite(l) };
  };
  // The record is as it was before the write.
  let l = await lost();
  assert.deepEqual(await l.rpc("sync.receipt", { planId: l.planId }), { key: KEY, written: false });
  assert.equal(l.open(), 0);
  assert.equal((await l.apply(l.preview())).key, KEY);
  assert.equal(await codeOf(l.preview()), "REVIEW_CONFLICT", "the revision is sent now");

  // The record has been deleted. A new one gets a new key.
  l = await lost();
  assert.deepEqual(await receiptWhileMissing(l, l.planId), { key: KEY, written: false });
  assert.equal(l.open(), 0);
  await l.apply(l.preview({ key: undefined }));
  assert.notEqual(l.remote.posted[0].key, KEY);

  // The write may be there: the record has the fields that were sent, or an older version, or it cannot be read.
  const changes: ((l: Library) => void)[] = [
    ({ remote }) => (remote.version = 6),
    ({ remote }) => (remote.data = { itemType: "journalArticle", title: "Source", DOI: "10.0000/s" }),
    ({ remote }) => (remote.status.GET = 500),
    ({ remote }) => (remote.status.GET = 403),
    ({ remote }) => (remote.lost.GET = refused),
    ({ remote }) => remote.routes.push([/items/, () => Response.json({})]),
    ({ remote }) => remote.routes.push([/items/, () => Response.json({ key: KEY, version: 8 })]),
    ({ remote }) => remote.routes.push([/items/, () => Response.json({ key: "OTHER234", version: 8, data: {} })]),
  ];
  for (const change of changes) {
    l = await lost();
    change(l);
    assert.notEqual(await codeOf(l.rpc("sync.receipt", { planId: l.planId })), "ok", String(change));
    assert.equal(l.open(), 1, String(change));
  }
});

/** Asks for the receipt of a write whose record has other contents now. Returns the key that the failure names. */
async function receiptOfChanged(l: Library, planId: string) {
  const failure = failureOf(await l.rpc("sync.receipt", { planId }).catch((error: unknown) => error));
  assert.equal(failure.code, "REVIEW_CONFLICT");
  const error = new ClientRpcError(failure);
  assert.equal(planToCheck(error), undefined);
  return changedRecord(error);
}

test("Zotero: a change to a record that has other contents now no longer blocks its source", async t => {
  const l = library(t);
  const planId = await loseWrite(l);
  // Nobody can tell whether the change was made and then changed again, or was never made.
  l.remote.version = 9;
  l.remote.data = { itemType: "journalArticle", title: "Theirs", DOI: "10.0000/s" };
  l.restart();
  assert.equal(await codeOf(l.preview()), "ATTEMPT_UNCERTAIN");
  assert.equal(await receiptOfChanged(l, planId), KEY);
  assert.equal(l.open(), 0, "the host does not wait any more");
  assert.equal(await l.rpc("sync.receipt", { planId }), null);

  // The old plan is not sent again, also not with its request ID.
  assert.equal(await codeOf(l.apply(Promise.resolve({ planId }))), "REVIEW_CONFLICT");
  assert.deepEqual(l.remote.patched, ["7"]);

  // A new plan shows the difference to the record of now, and is for its version.
  const planned = await l.preview();
  assert.deepEqual([planned.version, planned.before, planned.change], [9, { title: "Theirs" }, { title: "Source" }]);
  assert.equal((await l.apply(Promise.resolve(planned))).key, KEY);
  assert.deepEqual(l.remote.patched, ["7", "9"]);
});

test("Zotero: a write that has arrived is known, though someone changed other fields of the record after it", async t => {
  const l = library(t);
  const planId = await loseWrite(l);
  l.remote.version = 12;
  l.remote.data = { itemType: "journalArticle", title: "Source", DOI: "10.0000/s", date: "2020", volume: "3" };
  assert.deepEqual(await l.rpc("sync.receipt", { planId }), { key: KEY, version: 12, reconciled: true });
  assert.equal(l.open(), 0);
  assert.equal(await codeOf(l.preview()), "REVIEW_CONFLICT", "the revision is sent now");
});

test("Zotero: a new record that has arrived and was changed after it is not made a second time", async t => {
  const collection = { kind: "collection", key: undefined, citationId: undefined, name: "C" };
  const newNote = { kind: "note", parent: "PARENT23", key: undefined, text: "N" };
  for (const more of [{ key: undefined }, newNote, collection]) {
    const l = library(t);
    const planId = await loseWrite(l, more);
    const [{ key }] = l.remote.posted;
    const data = { ...l.remote.posted[0], title: "Theirs", name: "Theirs", note: "Theirs" };
    l.remote.routes.push([new RegExp(`/${key}$`), () => Response.json({ key, version: 9, data })]);
    assert.equal(await receiptOfChanged(l, planId), key);
    assert.equal(l.open(), 0);
    // Zotero has this key, and the next write has it too, also after a restart.
    l.restart();
    l.remote.created = () => ({ successful: {}, failed: { 0: { code: 412, message: "Modified" } } });
    for (let i = 0; i < 2; i++) {
      const there = failureOf(await l.apply(l.preview(more)).catch((error: unknown) => error));
      assert.equal(there.message, `Zotero already has this record. Select it: ${key}`);
    }
    assert.deepEqual(
      l.remote.posted.map(record => record.key),
      Array(3).fill(key),
    );
  }
  // The source goes on with that record, and the difference is shown.
  const l = library(t);
  const planId = await loseWrite(l, { key: undefined });
  const [sent] = l.remote.posted;
  const data = { ...sent, title: "Theirs" };
  l.remote.routes.push([new RegExp(`/${sent.key}$`), () => Response.json({ key: sent.key, version: 9, data })]);
  await receiptOfChanged(l, planId);
  const planned = await l.preview({ key: sent.key });
  assert.deepEqual([planned.version, planned.before, planned.change], [9, { title: "Theirs" }, { title: "Source" }]);
});

test("Zotero: a source with an open write names the plan whose receipt has to be checked", async t => {
  const l = library(t);
  const other = await l.preview();
  const planId = await loseWrite(l);
  for (const work of [() => l.preview(), () => l.apply(Promise.resolve(other))]) {
    const failure = failureOf(await work().catch((error: unknown) => error));
    assert.equal(planToCheck(new ClientRpcError(failure)), planId);
    assert.equal(nothingWritten(new ClientRpcError(failure)), false);
  }
  assert.equal(l.open(), 1);
  // The other plan is still there, and goes on after the receipt.
  await l.rpc("sync.receipt", { planId });
  assert.equal((await l.apply(Promise.resolve(other))).key, KEY);
});

test("Zotero: how a real connection fails, and what that says about a write", async t => {
  // A write waits 15 seconds for its answer.
  const { timeout } = AbortSignal;
  t.mock.method(AbortSignal, "timeout", () => timeout.call(AbortSignal, 300));
  /** Loses a read and a write in this way. */
  const lose = async (answer: http.RequestListener | null) => {
    const l = await realZotero(t, answer ?? (() => {}));
    if (!answer) await l.stop();
    const planned = await l.preview({ key: undefined });
    l.connect("GET");
    const read = failureOf(await search(l).catch((error: unknown) => error));
    l.connect("POST");
    const write = failureOf(await l.apply(planned).catch((error: unknown) => error));
    return [read.code, read.message, write.code, write.message, l.open()];
  };
  const web = "The Zotero web service";
  /** The outcomes if the read and the write fail in the same way, and the write may be in Zotero. */
  const uncertain = (message: string) => ["TRANSPORT_ERROR", message, "ATTEMPT_UNCERTAIN", message, 1];
  const away = `${web} cannot be reached (ECONNREFUSED)`;
  assert.deepEqual(await lose(null), ["TRANSPORT_ERROR", away, "TRANSPORT_ERROR", away, 0]);
  assert.deepEqual(await lose(req => req.socket.destroy()), uncertain(`${web} did not answer (UND_ERR_SOCKET)`));
  assert.deepEqual(await lose(() => {}), uncertain(`${web} did not answer (TimeoutError)`));
  const half: http.RequestListener = (req, res) => {
    res.writeHead(200, { "Content-Length": 100 });
    res.write("[", () => req.socket.destroy());
  };
  assert.deepEqual(await lose(half), uncertain(`${web} did not answer (UND_ERR_SOCKET)`));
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
  assert.equal(await desktopLibrary("p", "attach", { citationId: "c", expectedRevision: 1 }), null);

  const failed = () =>
    desktopLibrary("p", "status", {}).then(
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
