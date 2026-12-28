import { ZoteroChanges, syncScope } from "./zoteroChanges.ts";
import { DatabaseSync } from "node:sqlite";
import { findCitation } from "./librarySearch.ts";
import { citationPatch, mergeCitation, type SyncBase } from "./zoteroMerge.ts";
import { materialChange, registerMaterial } from "./zoteroMaterials.ts";
import { importPdf } from "./libraryFiles.ts";
import { createReadStream } from "node:fs";
import { realpath } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { randomInt, randomUUID } from "node:crypto";
import { z } from "zod";
import type { KeychainBackend } from "../../../packages/harness/src/keychain.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import {
  canonical,
  digest,
  ServiceError,
  failureOf,
  type FailureCode,
  type ZoteroRecordChanged,
  type ZoteroUncertain,
  type ZoteroConflicts,
  type ZoteroUnreachable,
} from "../../../packages/contracts/src/index.ts";
import { sourceInput, logical } from "../../../packages/contracts/src/paper.ts";
import {
  citationPreview,
  collectionPreview,
  materialPreview,
  zoteroConnection as config,
  zoteroKey,
  type ZoteroConnection as Connection,
} from "../../../packages/contracts/src/zoteroInput.ts";
import { paperRpc } from "./paper.ts";
import type { RpcParams, RpcResult } from "./rpc-params.ts";

// A Zotero Web API object (item or collection), as the Zotero server returns it. Its fields are checked where they
// are read; `data` is read as the code below always did, as present.
type ZoteroObject = { key?: unknown; version?: unknown; data: Record<string, unknown> };
// A creator of a Zotero item (`data.creators`).
type ZoteroCreator = { creatorType?: unknown; name?: string; lastName?: string; firstName?: string };

function linkId(projectId: string, connection: Connection, server: string, citationId: string, key: string) {
  return digest(canonical([projectId, connection, server, citationId, key]));
}
function newObjectKey() {
  const alphabet = "23456789BCDFGHJKLMNPQRSTVWXYZ";
  return Array.from({ length: 8 }, () => alphabet[randomInt(alphabet.length)]).join("");
}
const objectKey = zoteroKey("key");
const preview = z.union([materialPreview, collectionPreview, citationPreview]);
type Plan = {
  input: z.infer<typeof preview>;
  projectId: string;
  server: string;
  version: number;
  revision: number;
  change: Record<string, unknown>;
  expires: number;
  dispatch?: { scope: string; destination: string };
  baseline?: SyncBase;
  conflicts?: string[];
};
const local = "http://localhost:23119/api/";
const cloud = "https://api.zotero.org/";
/**
 * What the client can do about an HTTP status of Zotero: send another request, use another key, load the record again, or
 * wait. Any other status is a failure of Zotero itself.
 */
const HTTP_FAILURES: Partial<Record<number, FailureCode>> = {
  400: "INVALID_REQUEST",
  401: "UNAUTHORIZED",
  403: "UNAUTHORIZED",
  412: "REVIEW_CONFLICT",
  429: "RESOURCE_LIMIT_EXCEEDED",
};
/** If the request that writes fails with one of these, Zotero has refused it. */
const REFUSED: ReadonlySet<FailureCode | undefined> = new Set(Object.values(HTTP_FAILURES));
/** The errors behind a failed `fetch`. `localhost` can have two addresses, and then there is one for each. */
function causesOf(error: unknown): NodeJS.ErrnoException[] {
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof AggregateError) return cause.errors;
  return cause instanceof Error ? [cause] : [];
}
/** Whether there was no connection at all, so that nothing of the request can have left this computer. */
function neverSent(error: unknown) {
  const causes = causesOf(error);
  return (
    causes.length > 0 &&
    causes.every(
      ({ code, syscall }) => syscall === "connect" || syscall === "getaddrinfo" || code === "UND_ERR_CONNECT_TIMEOUT",
    )
  );
}
/**
 * The error for a request to Zotero without an answer, or with one that ends early. Any other error stays as it is, also
 * an answer that Zotero should not give: Zotero is there then.
 */
function noAnswer(base: string, error: unknown) {
  const late = error instanceof DOMException && error.name === "TimeoutError";
  const code = late ? error.name : causesOf(error).find(cause => cause.code)?.code;
  if (!code) return error;
  const sent = !neverSent(error);
  const desktop = base === local;
  const problem = sent ? "did not answer" : desktop ? "is not running or cannot be reached" : "cannot be reached";
  const details: ZoteroUnreachable = { zotero: desktop ? "desktop" : "web", sent };
  const name = desktop ? "Zotero Desktop" : "The Zotero web service";
  return new ServiceError("TRANSPORT_ERROR", `${name} ${problem} (${code})`, details);
}
/** Whether Zotero has refused the write that failed with `error`, or cannot have got it. Otherwise it may have written. */
function nothingSent(error: unknown) {
  const { code, details } = failureOf(error);
  return REFUSED.has(code) || (code === "TRANSPORT_ERROR" && !(details as ZoteroUnreachable).sent);
}
const isMissing = (error: unknown) => (failureOf(error).details as { status?: number } | undefined)?.status === 404;
/** For a request of a plan 404 says that its record or its library has gone since the preview. Zotero has refused it. */
const missingIsConflict = (error: unknown) =>
  isMissing(error)
    ? new ServiceError("REVIEW_CONFLICT", "Zotero HTTP 404: the record or the library is not there any more")
    : error;
/** A write to Zotero with an unknown outcome. `planId` is the plan whose receipt has to be checked. */
const uncertain = (message: string, planId: unknown, details?: object) =>
  new ServiceError("ATTEMPT_UNCERTAIN", message, { ...details, planId } as ZoteroUncertain);
/** What a write to Zotero was meant to do: enough to find out later whether it did. */
type Probe = {
  connection: Connection;
  server: string;
  key: string;
  collection: boolean;
  /** Of the record before the write. 0 for a new one. */
  version: number;
  dispatch?: Plan["dispatch"];
  citationId?: string;
  baseline?: SyncBase;
  fields: string[];
  expected: string;
};
/** Names what a write creates, whichever plan does it: a source in a library, or a note or a collection with this content. */
function creationId(projectId: string, { connection, server, dispatch, citationId, expected }: Omit<Probe, "key">) {
  const { library } = connection;
  const personal = library.startsWith("users/") ? "personal" : library;
  return digest(canonical(dispatch ? [projectId, citationId, personal] : [projectId, connection, server, expected]));
}
const keySchema = z.string().regex(/^[A-Za-z0-9]{16,128}$/);
export class Zotero {
  private plans = new Map<string, Plan>();
  private keys: KeychainBackend;
  private http: typeof fetch;
  private backoff = new Map<string, number>();
  private changes: ZoteroChanges;
  private receipts: DatabaseSync;
  private running = new Map<string, { planId: string; result: Promise<unknown> }>();
  constructor(keys: KeychainBackend, http: typeof fetch = fetch, database = ":memory:") {
    this.receipts = new DatabaseSync(database);
    this.changes = new ZoteroChanges(this.receipts);
    this.receipts.exec(`CREATE TABLE IF NOT EXISTS sync_receipts (
      operation TEXT PRIMARY KEY, planId TEXT NOT NULL, receipt TEXT NOT NULL
    )`);
    this.receipts.exec(`CREATE TABLE IF NOT EXISTS sync_bases (
      link TEXT PRIMARY KEY, remoteVersion INTEGER, fields TEXT NOT NULL
    )`);
    this.receipts.exec(`CREATE TABLE IF NOT EXISTS sync_targets (
      remote TEXT PRIMARY KEY, citationId TEXT NOT NULL
    )`);
    this.receipts.exec(`CREATE TABLE IF NOT EXISTS sync_dispatches (
      scope TEXT NOT NULL, destination TEXT NOT NULL, channel TEXT NOT NULL,
      PRIMARY KEY (scope, destination)
    )`);
    this.receipts.exec(`CREATE TABLE IF NOT EXISTS sync_patch_checks (
      operation TEXT PRIMARY KEY, planId TEXT NOT NULL, probe TEXT NOT NULL
    )`);
    // Keys of new records that were not in Zotero when their receipt was checked, though the write may still arrive.
    this.receipts.exec("CREATE TABLE IF NOT EXISTS sync_open_keys (creation TEXT PRIMARY KEY, key TEXT NOT NULL)");
    this.keys = keys;
    this.http = http;
  }
  close() {
    this.receipts.close();
  }

  private linked(project: Project, connection: Connection, server: string, key: unknown) {
    const remote = digest(canonical([project.projectId, connection, server, key]));
    const target = this.receipts.prepare("SELECT citationId FROM sync_targets WHERE remote=?").get(remote);
    return { remote, citationId: target?.citationId };
  }

  // Desktop uses users/0 even when the Web user has a numeric ID.
  // A personal library cannot be disambiguated across channels, so fail closed.
  // Named Web libraries and different group IDs remain independent.
  private sending = new Set<string>();
  private checkDispatch(dispatch: NonNullable<Plan["dispatch"]>, channel: Connection["channel"]) {
    if (this.sending.has(dispatch.scope)) throw new ServiceError("ATTEMPT_ACTIVE", "Zotero citation send in progress");
    const open = this.receipts
      .prepare("SELECT planId FROM sync_patch_checks WHERE json_extract(probe,'$.dispatch.scope')=?")
      .get(dispatch.scope);
    if (open) throw uncertain("Zotero write awaiting reconciliation. Check receipt first.", open.planId);
    if (
      this.receipts
        .prepare("SELECT 1 FROM sync_dispatches WHERE scope=? AND (channel<>? OR destination=?)")
        .get(dispatch.scope, channel, dispatch.destination)
    )
      throw new ServiceError("REVIEW_CONFLICT", "Zotero citation revision already sent. Refresh the linked record.");
  }

  private reserveKey(creation: string, key: string) {
    this.receipts.prepare("INSERT OR REPLACE INTO sync_open_keys VALUES (?, ?)").run(creation, key);
  }

  // A lost response can be reconciled by reading an existing object. This
  // confirms its state, not who edited it. Never infer identity from a title.
  private async checkWrite(project: Project, operation: string, planId: string) {
    const row = this.receipts.prepare("SELECT planId,probe FROM sync_patch_checks WHERE operation=?").get(operation);
    if (!row) return null;
    if (row.planId !== planId)
      throw new ServiceError("REQUEST_ID_REUSED", "Zotero request ID reused for a different preview");
    const probe: Probe = JSON.parse(String(row.probe));
    const connection = config.parse(probe.connection);
    const key = objectKey.parse(probe.key);
    const { base, headers, server } = await this.access(connection);
    if (server !== probe.server) throw new ServiceError("REVIEW_CONFLICT", "Zotero instance changed");
    const route = connection.library + (probe.collection ? "/collections/" : "/items/") + key;
    const remote = await this.json(base, route, headers).catch(error => {
      if (isMissing(error)) return null;
      throw error;
    });
    const asSent =
      remote?.data &&
      probe.fields.every(k => Object.hasOwn(remote.data, k)) &&
      digest(canonical(Object.fromEntries(probe.fields.map(k => [k, remote.data[k]])))) === probe.expected;
    const known = remote?.key === key && Number.isSafeInteger(remote.version);
    const unchanged = known && probe.version > 0 && remote.version === probe.version && !asSent;
    if (!remote || unchanged) {
      // The write is not there, and the user may send the change again. Even if the first request still arrives, it does
      // nothing twice: a change is only for the version before it, and a new record gets the same key again.
      if (!probe.version) this.reserveKey(creationId(project.projectId, probe), key);
      this.receipts.prepare("DELETE FROM sync_patch_checks WHERE operation=?").run(operation);
      return { key, written: false };
    }
    if (known && remote.data && remote.version > probe.version && !asSent) {
      // A change was only for the version before it, so it cannot be made any more. If it was made, someone has changed the
      // same fields since then; Zotero does not tell. A new record is there, and its key keeps the next plan from a second one.
      if (!probe.version) this.reserveKey(creationId(project.projectId, probe), key);
      this.receipts.prepare("DELETE FROM sync_patch_checks WHERE operation=?").run(operation);
      const details: ZoteroRecordChanged = { changedRecord: key };
      throw new ServiceError(
        "REVIEW_CONFLICT",
        `Zotero conflict: the record ${key} has other contents than were sent. ADEPT does not wait for this write any more. ` +
          "Compare the record before a new preview.",
        details,
      );
    }
    if (!known || !asSent || remote.version <= probe.version)
      throw new ServiceError("REVIEW_CONFLICT", "Zotero conflict. Review the remote record before retrying.");
    const receipt = { key, version: remote.version, reconciled: true };
    this.receipts.exec("BEGIN IMMEDIATE");
    try {
      if (probe.citationId && probe.baseline) {
        const target = this.linked(project, connection, server, key);
        if (target.citationId && target.citationId !== probe.citationId)
          throw new ServiceError("REVIEW_CONFLICT", "Zotero target changed");
        const link = linkId(project.projectId, connection, server, probe.citationId, key);
        this.receipts.prepare("INSERT OR IGNORE INTO sync_targets VALUES (?, ?)").run(target.remote, probe.citationId);
        this.receipts
          .prepare(
            "INSERT INTO sync_bases VALUES (?, ?, ?) ON CONFLICT(link) DO UPDATE SET remoteVersion=excluded.remoteVersion, fields=excluded.fields WHERE sync_bases.remoteVersion IS NULL OR sync_bases.remoteVersion<=excluded.remoteVersion",
          )
          .run(link, remote.version, JSON.stringify(probe.baseline));
      }
      if (probe.dispatch)
        this.receipts
          .prepare("INSERT OR IGNORE INTO sync_dispatches VALUES (?, ?, ?)")
          .run(probe.dispatch.scope, probe.dispatch.destination, connection.channel);
      this.receipts
        .prepare("INSERT OR IGNORE INTO sync_receipts VALUES (?, ?, ?)")
        .run(operation, planId, JSON.stringify(receipt));
      this.receipts.prepare("DELETE FROM sync_patch_checks WHERE operation=?").run(operation);
      this.receipts.exec("COMMIT");
    } catch (error) {
      this.receipts.exec("ROLLBACK");
      throw error;
    }
    return receipt;
  }

  // Keep only a remote key/version or a reference to a committed citation.
  // The host database stays outside the portable project and contains no API keys.
  private async applyOnce(
    project: Project,
    planId: string,
    requestId: string,
    lookupOnly = false,
    resolveConflicts = false,
  ) {
    const operation = digest(canonical([project.projectId, requestId]));
    const running = this.running.get(operation);
    const previous = this.receipts
      .prepare("SELECT planId, receipt FROM sync_receipts WHERE operation = ?")
      .get(operation);
    if ((previous && previous.planId !== planId) || (running && running.planId !== planId))
      throw new ServiceError("REQUEST_ID_REUSED", "Zotero request ID reused for a different preview");
    if (running) return running.result;
    if (previous) {
      const receipt = JSON.parse(String(previous.receipt));
      if (receipt.materialId) {
        const material = project.events.find(
          e => e.type === "LibraryAttachmentRegistered" && e.data.nodeId === "paper:material:" + receipt.materialId,
        );
        if (!material) throw Error("Missing imported material");
        return JSON.parse(project.bytes(String(material.data.digest)).toString());
      }
      if (!receipt.citationDigest) return receipt;
      const entry = project.events.find(
        e =>
          e.data.digest === receipt.citationDigest &&
          (e.type === "CitationRevisionRecorded" || e.type === "CitationReadingConfirmed"),
      );
      if (!entry) throw Error("Missing imported citation revision");
      return JSON.parse(project.bytes(receipt.citationDigest).toString());
    }
    if (lookupOnly) return this.checkWrite(project, operation, planId);
    if (this.receipts.prepare("SELECT 1 FROM sync_patch_checks WHERE operation=?").get(operation))
      throw uncertain("Zotero patch awaiting reconciliation", planId);
    const plan = this.plans.get(planId);
    if (!plan || plan.projectId !== project.projectId) throw new ServiceError("REVIEW_CONFLICT", "Expired Zotero plan");
    if (project.events.some(e => e.requestId === requestId))
      throw new ServiceError("REQUEST_ID_REUSED", "Zotero request ID already committed");
    if (plan.conflicts?.length && !resolveConflicts)
      throw new ServiceError("REVIEW_CONFLICT", "Review Zotero field conflicts", {
        conflicts: plan.conflicts,
      } satisfies ZoteroConflicts);
    const { dispatch } = plan;
    if (dispatch) {
      if (!Object.keys(plan.change).length) throw new ServiceError("INVALID_REQUEST", "No Zotero changes to send");
      this.checkDispatch(dispatch, plan.input.connection.channel);
      this.sending.add(dispatch.scope);
    }
    this.plans.delete(planId);
    const result = this.applyPlan(project, plan, requestId, operation, planId).then(value => {
      let receipt: unknown = value;
      if (plan.input.direction === "import" && "parent" in plan.input) {
        receipt = { materialId: value.attachmentId };
      } else if (plan.input.direction === "import") {
        const entry = project.events.find(e => {
          if (e.type !== "CitationRevisionRecorded" && e.type !== "CitationReadingConfirmed") return false;
          const meta = e.data.data as { logicalId: string; revision: number };
          return meta.logicalId === value.citationId && meta.revision === value.revision;
        });
        if (!entry) throw Error("Missing imported citation revision");
        receipt = { citationDigest: entry.data.digest };
      }
      this.receipts.exec("BEGIN IMMEDIATE");
      try {
        if (plan.baseline && !("kind" in plan.input)) {
          const { key, connection, citationId, direction } = plan.input;
          // A successful PATCH need not include remote-only changes. It cannot
          // acknowledge a pending inbound revision on the author's behalf.
          const confirmed = direction === "import" ? plan.version : key ? null : value.version;
          if (confirmed != null)
            this.changes.acknowledge(
              syncScope(project.projectId, connection, plan.server),
              key ?? value.key,
              Number(confirmed),
            );
          const link = linkId(project.projectId, connection, plan.server, citationId, key ?? value.key);
          const target = this.linked(project, connection, plan.server, key ?? value.key);
          this.receipts.prepare("INSERT OR REPLACE INTO sync_targets VALUES (?, ?)").run(target.remote, citationId);
          this.receipts
            .prepare("INSERT OR REPLACE INTO sync_bases VALUES (?, ?, ?)")
            .run(link, direction === "import" ? plan.version : (value.version ?? null), JSON.stringify(plan.baseline));
        }
        if (dispatch)
          this.receipts
            .prepare("INSERT INTO sync_dispatches VALUES (?, ?, ?)")
            .run(dispatch.scope, dispatch.destination, plan.input.connection.channel);
        this.receipts
          .prepare("INSERT INTO sync_receipts VALUES (?, ?, ?)")
          .run(operation, planId, JSON.stringify(receipt));
        this.receipts.prepare("DELETE FROM sync_patch_checks WHERE operation=?").run(operation);
        this.receipts.exec("COMMIT");
      } catch (error) {
        this.receipts.exec("ROLLBACK");
        throw error;
      }
      return value;
    });
    this.running.set(operation, { planId, result });
    try {
      return await result;
    } finally {
      this.running.delete(operation);
      if (dispatch) this.sending.delete(dispatch.scope);
    }
  }

  private async request(
    base: string,
    route: string,
    headers: Record<string, string> = {},
    method = "GET",
    body?: unknown,
  ) {
    if (Date.now() < (this.backoff.get(base) ?? 0)) throw new ServiceError("RESOURCE_LIMIT_EXCEEDED", "Zotero Backoff");
    const res = await this.fetch(base, base + route, {
      method,
      redirect: "error",
      signal: AbortSignal.timeout(route === "local/authorize" ? 90000 : 15000),
      headers: {
        "Zotero-API-Version": "3",
        ...headers,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const delay = Number(res.headers.get("Backoff") || res.headers.get("Retry-After") || (res.status === 429 ? 60 : 0));
    if (delay > 0) this.backoff.set(base, Date.now() + delay * 1000);
    if (res.status === 401 && base === local && headers["Zotero-API-Key"]) {
      const ref = "DESKTOP_" + digest(headers["Zotero-Server-ID"]);
      if (this.keys.get(ref) === headers["Zotero-API-Key"]) this.keys.delete(ref);
    }
    const { status } = res;
    if (!res.ok) throw new ServiceError(HTTP_FAILURES[status] ?? "SERVICE_ERROR", "Zotero HTTP " + status, { status });
    return res;
  }
  /** Every request goes through here, so that each one without an answer fails in the same way. */
  private fetch(base: string, url: string | URL, init: RequestInit) {
    return this.http(url, init).catch(error => {
      throw noAnswer(base, error);
    });
  }
  /** The JSON that Zotero answers. */
  private async json(...request: Parameters<Zotero["request"]>) {
    const res = await this.request(...request);
    return res.json().catch(error => {
      throw noAnswer(request[0], error);
    });
  }
  async status() {
    const r = await this.request(local, "");
    const server = r.headers.get("Zotero-Server-ID");
    const version = r.headers.get("Zotero-API-Version");
    await r.body?.cancel();
    return { server, version, available: version === "3" };
  }
  async connect(key: string) {
    const secret = keySchema.parse(key);
    const { userID, access } = await this.json(cloud, "keys/current", { "Zotero-API-Key": secret });
    this.keys.set("WEB", secret);
    return { userID, access };
  }
  private async access(c: Connection, write = false) {
    const headers: Record<string, string> = {};
    if (c.channel === "web") {
      const key = this.keys.get("WEB");
      if (!key) throw new ServiceError("UNAUTHORIZED", "Zotero Web key required");
      headers["Zotero-API-Key"] = key;
      return { headers, base: cloud, server: "web" };
    }
    const { server, available } = await this.status();
    if (!available || !server) throw new ServiceError("CAPABILITY_UNSUPPORTED", "Zotero Desktop server ID required");
    headers["Zotero-Server-ID"] = server;
    if (write) {
      const id = "DESKTOP_" + digest(server);
      let key = this.keys.get(id);
      if (!key) {
        const authorization = await this.json(local, "local/authorize", headers, "POST", { appName: "ADEPT Science" });
        key = keySchema.parse(authorization.key);
        if (authorization.remember === true) this.keys.set(id, key);
      }
      headers["Zotero-API-Key"] = key;
    }
    return { headers, base: local, server };
  }
  // `p` is the params of the host RPC request; each one is parsed before use.
  async rpc(project: Project, method: string, p: RpcParams, requestId?: string): Promise<RpcResult> {
    const now = Date.now();
    for (const [id, plan] of this.plans) if (plan.expires <= now) this.plans.delete(id);
    if (method === "zotero.sync.receipt") {
      const planId = z.string().uuid().parse(p.planId);
      return this.applyOnce(project, planId, "zotero-" + planId, true);
    }
    if (method === "zotero.sync.cancel" || method === "zotero.sync.apply") {
      const planId = z.string().uuid().parse(p.planId);
      if (!requestId) throw new ServiceError("INVALID_REQUEST", "Missing Zotero request ID");
      if (method === "zotero.sync.apply")
        return this.applyOnce(project, planId, requestId, false, p.resolveConflicts === true);
      if (this.plans.get(planId)?.projectId !== project.projectId)
        throw new ServiceError("REVIEW_CONFLICT", "Expired Zotero plan");
      this.plans.delete(planId);
      return true;
    }
    const connection = config.parse(p.connection);
    const { base, headers, server } = await this.access(connection);
    if (method === "zotero.material.list") {
      const parent = objectKey.parse(p.parent);
      const kind = z.enum(["note", "annotation"]).parse(p.kind);
      const start = z
        .number()
        .int()
        .min(0)
        .max(1000000)
        .parse(p.start ?? 0);
      const route = connection.library + "/items/" + parent + "/children?itemType=" + kind + "&limit=50&start=" + start;
      const children: ZoteroObject[] = await this.json(base, route, headers);
      return {
        items: children
          .filter(
            r =>
              r.data?.itemType === kind &&
              !r.data.deleted &&
              r.data.parentItem === parent &&
              (kind === "note" || r.data.annotationType === "highlight"),
          )
          .map(r => ({
            key: objectKey.parse(r.key),
            version: r.version,
            summary: String(r.data.note ?? r.data.annotationText ?? "").slice(0, 160),
          })),
        next: children.length === 50 ? start + 50 : null,
        server,
      };
    }
    if (method === "zotero.pdf.list" || method === "zotero.pdf.import") {
      const parent = objectKey.parse(p.parent);
      const items = connection.library + "/items/";
      const isPdf = (a: ZoteroObject) =>
        a.data?.parentItem === parent &&
        a.data.itemType === "attachment" &&
        a.data.contentType === "application/pdf" &&
        (a.data.linkMode === "imported_file" || a.data.linkMode === "imported_url");
      if (method === "zotero.pdf.list") {
        const children: ZoteroObject[] = await this.json(
          base,
          items + parent + "/children?itemType=attachment&limit=100",
          headers,
        );
        return children.filter(isPdf).map(a => ({
          key: a.key,
          version: a.version,
          title: a.data.title || "PDF",
          server,
        }));
      }
      if (!requestId) throw new ServiceError("INVALID_REQUEST", "Expired attachment selection");
      if (server !== p.server) throw new ServiceError("REVIEW_CONFLICT", "Expired attachment selection");
      const key = objectKey.parse(p.key);
      const ref = {
        citationId: logical.parse(p.citationId),
        expectedRevision: z.number().int().positive().parse(p.expectedRevision),
      };
      if (paperRpc(project, "citation.get", { citationId: ref.citationId }).revision !== ref.expectedRevision)
        throw new ServiceError("REVIEW_CONFLICT", "Citation changed");
      const verify = async () => {
        const item: ZoteroObject = await this.json(base, items + key, headers);
        if (!isPdf(item) || item.key !== key || item.version !== p.version || !Number.isSafeInteger(item.version))
          throw new ServiceError("REVIEW_CONFLICT", "Zotero attachment changed");
      };
      await verify();
      let stream: AsyncIterable<Uint8Array>;
      if (base === local) {
        const location = new URL(
          (await (await this.request(base, items + key + "/file/view/url", headers)).text()).trim(),
        );
        if (location.protocol !== "file:" || location.host)
          throw new ServiceError("INVALID_REQUEST", "Local Zotero PDF required");
        const file = fileURLToPath(location);
        const storage = path.join(os.homedir(), "Zotero", "storage", key);
        if (
          path.dirname(file) !== storage ||
          path.extname(file).toLowerCase() !== ".pdf" ||
          (await realpath(file)) !== file
        )
          throw new ServiceError("INVALID_REQUEST", "Use the file picker for external Zotero PDFs");
        stream = createReadStream(file);
      } else {
        const signal = AbortSignal.timeout(180000);
        let response = await this.fetch(base, base + items + key + "/file", {
          headers: { ...headers, "Zotero-API-Version": "3" },
          redirect: "manual",
          signal,
        });
        if ([302, 303, 307].includes(response.status)) {
          const target = new URL(response.headers.get("Location") || "");
          if (
            target.protocol !== "https:" ||
            target.username ||
            target.password ||
            target.port ||
            !/^(?:[a-z0-9-]+\.)*(?:amazonaws\.com|zotero\.org)$/.test(target.hostname)
          )
            throw Error("Unexpected Zotero download host");
          response = await this.fetch(base, target, { redirect: "error", signal });
        }
        if (!response.ok || !response.body) throw Error("PDF download failed");
        stream = response.body as unknown as AsyncIterable<Uint8Array>;
      }
      async function* checked() {
        try {
          yield* stream;
        } catch (error) {
          throw noAnswer(base, error);
        }
        await verify();
      }
      return importPdf(project, checked(), ref, requestId);
    }
    if (method === "zotero.changes") {
      const result = await this.changes
        .scan(
          syncScope(project.projectId, connection, server),
          { start: p.start, rescan: p.rescan },
          route => this.request(base, connection.library + route, headers),
          key => this.linked(project, connection, server, key).citationId,
        )
        .catch(error => {
          throw noAnswer(base, error);
        });
      return { ...result, items: result.items.map(item => ({ ...item, server })) };
    }
    if (method === "zotero.search" || method === "zotero.collections") {
      const q = z
        .string()
        .max(256)
        .parse(p.query ?? "");
      const start = z
        .number()
        .int()
        .min(0)
        .max(10000000)
        .parse(p.start ?? 0);
      const route = method === "zotero.search" ? "/items/top" : "/collections";
      const items: ZoteroObject[] = await this.json(
        base,
        connection.library + route + "?limit=50&start=" + start + "&q=" + encodeURIComponent(q),
        headers,
      );
      return items.map(item => ({
        key: item.key,
        version: item.version,
        title: item.data.title || item.data.name,
        ...(method === "zotero.search"
          ? { server, citationId: this.linked(project, connection, server, item.key).citationId }
          : {}),
      }));
    }
    if (method !== "zotero.sync.preview") throw new ServiceError("INVALID_REQUEST", "Unsupported Zotero action");
    const input = preview.parse(p);
    const { key, direction } = input;
    const collection = "kind" in input && input.kind === "collection";
    const route = collection ? "/collections/" : "/items/";
    const item = key ? await this.json(base, connection.library + route + key, headers) : null;
    if (key && (!item?.data || !Number.isSafeInteger(item.version) || (item.key && item.key !== key)))
      throw Error("Invalid Zotero object");
    const remote = item?.data;
    if ("parent" in input) {
      if (input.key && (input.server !== server || input.expectedVersion !== item.version))
        throw new ServiceError("REVIEW_CONFLICT", "Zotero material changed. Reload the list.");
      const citation = paperRpc(project, "citation.get", { citationId: input.citationId });
      const change = materialChange(input, remote);
      const planId = randomUUID();
      this.plans.set(planId, {
        projectId: project.projectId,
        input,
        server,
        revision: citation.revision,
        version: item?.version ?? 0,
        change,
        expires: now + 300000,
      });
      return {
        planId,
        server,
        version: item?.version,
        before: input.direction === "send" && remote ? { note: remote.note } : null,
        change,
      };
    }
    if ("kind" in input) {
      const planId = randomUUID();
      const change = { name: input.name };
      this.plans.set(planId, {
        projectId: project.projectId,
        input,
        server,
        version: item?.version ?? 0,
        revision: 0,
        change,
        expires: now + 300000,
      });
      return {
        planId,
        server,
        version: item?.version,
        before: remote ? { name: remote.name } : null,
        change,
      };
    }
    const { citationId } = input;
    if (remote && ["note", "attachment", "annotation"].includes(remote.itemType))
      throw new ServiceError("INVALID_REQUEST", "Expected bibliographic record");
    const current = findCitation(project, citationId);
    // Reading confirmations advance the document revision but do not create a new edit.
    const edit =
      direction === "send" &&
      project.events.findLast(
        e => e.type === "CitationRevisionRecorded" && (e.data.data as { logicalId: string }).logicalId === citationId,
      );
    const dispatch =
      edit && current
        ? {
            scope: digest(
              canonical([
                project.projectId,
                citationId,
                edit.data.digest,
                connection.library.startsWith("users/") ? "personal" : connection.library,
              ]),
            ),
            destination: digest(canonical([connection, server])),
          }
        : undefined;
    if (dispatch) this.checkDispatch(dispatch, connection.channel);
    if (key && direction === "import" && !current) {
      const linked = this.linked(project, connection, server, key).citationId;
      if (typeof linked === "string" && findCitation(project, linked))
        throw new ServiceError("REVIEW_CONFLICT", "Already linked. Select the existing ADEPT source: " + linked);
    }
    const row =
      key &&
      this.receipts
        .prepare("SELECT fields, remoteVersion FROM sync_bases WHERE link=?")
        .get(linkId(project.projectId, connection, server, citationId, key));
    const baseFields = row ? JSON.parse(String(row.fields)) : {};
    const patch = direction === "send" && current && remote ? citationPatch(baseFields, current, remote) : undefined;
    let change: Record<string, unknown>;
    if (direction === "import") {
      if (!remote) throw new ServiceError("INVALID_REQUEST", "Select a Zotero record");
      change = sourceInput.parse({
        citeKey: current?.citeKey || citationId,
        arxiv: current?.arxiv,
        original: current?.original,
        resolvedBibTeX: current?.resolvedBibTeX,
        title: remote.title,
        year: remote.date?.match(/\d{4}/)?.[0],
        doi: remote.DOI,
        url: remote.url,
        journal: remote.publicationTitle,
        authors: remote.creators
          ?.filter((a: ZoteroCreator) => a.creatorType === "author")
          .map((a: ZoteroCreator) => a.name || [a.lastName, a.firstName].filter(Boolean).join(", "))
          .join(" and "),
      });
    } else {
      if (!current) throw new ServiceError("INVALID_REQUEST", "Select a project citation");
      if (remote && input.collection)
        throw new ServiceError("INVALID_REQUEST", "Select a collection only for new items");
      change = patch
        ? patch.change
        : {
            itemType: "journalArticle",
            ...(input.collection ? { collections: [input.collection] } : {}),
            title: current.title,
            date: current.year,
            DOI: current.doi,
            url: current.url,
            publicationTitle: current.journal,
            creators: current.authors
              .split(" and ")
              .filter(Boolean)
              .map((name: string) => ({ creatorType: "author", name })),
          };
    }
    const merge =
      patch ??
      mergeCitation(
        baseFields,
        current,
        direction === "import" ? change : { title: remote?.title },
        direction,
        Boolean(key),
      );
    if ("values" in merge && direction === "import") change = { ...change, ...merge.values };
    const planId = randomUUID();
    this.plans.set(planId, {
      projectId: project.projectId,
      input,
      server,
      dispatch,
      baseline: merge.next,
      conflicts: merge.conflicts,
      revision: current?.revision ?? 0,
      version: item?.version ?? 0,
      change,
      expires: now + 300000,
    });
    return {
      planId,
      server,
      version: item?.version,
      baseVersion: row ? row.remoteVersion : undefined,
      conflicts: merge.conflicts,
      retained: merge.retained,
      before: direction === "import" ? current : (patch?.before ?? null),
      skipped: patch?.skipped,
      change,
    };
  }

  private async applyPlan(project: Project, plan: Plan, requestId: string, operation: string, planId: string) {
    const { connection, key, direction } = plan.input;
    const collection = "kind" in plan.input && plan.input.kind === "collection";
    const citationId = "citationId" in plan.input ? plan.input.citationId : undefined;
    const { headers, server, base } = await this.access(connection, direction === "send");
    if (server !== plan.server) throw new ServiceError("REVIEW_CONFLICT", "Zotero instance changed");
    const route = connection.library + (collection ? "/collections" : "/items");
    if (direction === "import") {
      const remote = await this.json(base, route + "/" + key, headers).catch(error => {
        throw missingIsConflict(error);
      });
      if (remote.version !== plan.version) throw new ServiceError("REVIEW_CONFLICT", "Zotero conflict");
      if ("parent" in plan.input) {
        if (remote.key !== key || canonical(materialChange(plan.input, remote.data)) !== canonical(plan.change))
          throw new ServiceError("REVIEW_CONFLICT", "Zotero material changed");
        return registerMaterial(
          project,
          plan.input,
          plan.revision,
          plan.version,
          digest(canonical([connection, server])),
          plan.change,
          requestId,
        );
      }
      if (!plan.revision && key) {
        const linked = this.linked(project, connection, server, key).citationId;
        if (typeof linked === "string" && findCitation(project, linked))
          throw new ServiceError("REVIEW_CONFLICT", "Already linked. Refresh Zotero search");
      }
      if (plan.revision) {
        const current = paperRpc(project, "citation.get", { citationId });
        if (current.revision !== plan.revision) throw new ServiceError("REVIEW_CONFLICT", "Citation changed");
        // An unchanged bibliographic record must not invalidate reading confirmations.
        if (Object.entries(plan.change).every(([field, value]) => field === "original" || current[field] === value))
          return current;
      }
      return paperRpc(
        project,
        plan.revision ? "citation.update" : "citation.create",
        { citationId, expectedRevision: plan.revision, source: plan.change },
        requestId,
      );
    }
    if (!collection) {
      const current = paperRpc(project, "citation.get", { citationId });
      if (current.revision !== plan.revision) throw new ServiceError("REVIEW_CONFLICT", "Citation changed");
    }
    // Persist the exact wire shape before transmission. Version zero on a
    // client-assigned key makes the POST create-only, even after a restart.
    const wire = JSON.parse(JSON.stringify(plan.change));
    const target = {
      connection,
      server,
      collection,
      version: plan.version,
      dispatch: plan.dispatch,
      citationId,
      baseline: plan.baseline,
      fields: Object.keys(wire),
      expected: digest(canonical(wire)),
    };
    const creation = key ? "" : creationId(project.projectId, target);
    // An earlier write of this record that may still arrive has this key. With the same one Zotero cannot get two records.
    const reserved = this.receipts.prepare("SELECT key FROM sync_open_keys WHERE creation=?").get(creation)?.key;
    const remoteKey = key ?? (typeof reserved === "string" ? reserved : newObjectKey());
    const probe: Probe = { ...target, key: remoteKey };
    this.receipts
      .prepare("INSERT INTO sync_patch_checks VALUES (?, ?, ?)")
      .run(operation, planId, JSON.stringify(probe));
    if (reserved) this.receipts.prepare("DELETE FROM sync_open_keys WHERE creation=?").run(creation);
    try {
      if (key) {
        const res = await this.request(
          base,
          route + "/" + key,
          { ...headers, "If-Unmodified-Since-Version": String(plan.version) },
          "PATCH",
          plan.change,
        );
        const version = res.headers.get("Last-Modified-Version");
        return { key, version: version === null ? null : z.string().regex(/^\d+$/).parse(version) };
      }
      const result = await this.json(
        base,
        route,
        { ...headers, "Zotero-Write-Token": digest(project.projectId + requestId).slice(0, 32) },
        "POST",
        [{ ...wire, key: remoteKey, version: 0 }],
      );
      const created = result.successful?.[0];
      // Version 0 is only for a new record. This one is there: the earlier write with this key has arrived after all.
      if (result.failed?.[0]?.code === 412)
        throw new ServiceError("REVIEW_CONFLICT", "Zotero already has this record. Select it: " + remoteKey);
      if (result.failed?.[0]) throw new ServiceError("INVALID_REQUEST", "Zotero rejected creation");
      if (!created || created.key !== remoteKey) throw Error("Zotero did not confirm creation");
      return {
        key: objectKey.parse(created.key),
        version: z.number().int().nonnegative().parse(created.version),
      };
    } catch (caught) {
      const error = missingIsConflict(caught);
      if (nothingSent(error)) {
        if (reserved) this.reserveKey(creation, remoteKey);
        this.receipts.prepare("DELETE FROM sync_patch_checks WHERE operation=?").run(operation);
        throw error;
      }
      const { message, details } = failureOf(error);
      throw uncertain(message, planId, details as object | undefined);
    }
  }
}
