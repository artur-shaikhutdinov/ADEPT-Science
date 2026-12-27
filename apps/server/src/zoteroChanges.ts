import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { canonical, digest, ServiceError } from "../../../packages/contracts/src/index.ts";

const version = z.number().int().nonnegative();
const key = z.string().regex(/^[A-Z0-9]{8}$/);
const index = z.record(key, version);
const row = z.object({ key, version, data: z.object({ title: z.string().optional() }) });
const options = z.strictObject({ start: z.number().int().min(0).default(0), rescan: z.boolean().default(false) });
type Connection = { channel: "desktop" | "web"; library: string };
export function syncScope(projectId: string, connection: Connection, server: string) {
  return digest(canonical([projectId, connection, server]));
}

// The download cursor advances only together with a durable queue. Confirmation
// is per item and commits in the same transaction as the corresponding receipt.
export class ZoteroChanges {
  private db: DatabaseSync;
  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec("CREATE TABLE IF NOT EXISTS zotero_cursor(scope TEXT PRIMARY KEY, downloaded INTEGER NOT NULL)");
    db.exec(
      "CREATE TABLE IF NOT EXISTS zotero_queue(scope TEXT, item TEXT, observed INTEGER, confirmed INTEGER, missing INTEGER DEFAULT 0, PRIMARY KEY(scope,item))",
    );
  }
  acknowledge(scope: string, item: string, confirmed: number) {
    this.db
      .prepare(
        "INSERT INTO zotero_queue(scope,item,observed,confirmed) VALUES (?,?,?,?) " +
          "ON CONFLICT(scope,item) DO UPDATE SET confirmed=max(coalesce(confirmed,0),excluded.confirmed),missing=0",
      )
      .run(scope, item, confirmed, confirmed);
  }
  private cursor(scope: string) {
    return this.db.prepare("SELECT downloaded FROM zotero_cursor WHERE scope=?").get(scope)?.downloaded as
      number | undefined;
  }
  async scan(
    scope: string,
    params: unknown,
    request: (route: string) => Promise<Response>,
    linked: (key: string) => unknown,
  ) {
    const { start, rescan } = options.parse(params);
    const previous = this.cursor(scope);
    const full = rescan || previous === undefined;
    const route = "/items/top?format=versions&itemType=-attachment%20%7C%7C%20note%20%7C%7C%20annotation";
    const response = await request(route + (full ? "" : "&since=" + previous));
    const header = response.headers.get("Last-Modified-Version");
    if (!header || !/^\d+$/.test(header)) throw Error("Missing Zotero library version");
    const latest = version.parse(Number(header));
    const versions = index.parse(await response.json());
    const total = response.headers.get("Total-Results");
    if (
      (total !== null && Number(total) !== Object.keys(versions).length) ||
      /rel="?next/i.test(response.headers.get("Link") ?? "") ||
      Object.values(versions).some(v => v > latest) ||
      (previous !== undefined && latest < previous)
    )
      throw Error("Incomplete or inconsistent Zotero version index");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (previous !== this.cursor(scope)) throw new ServiceError("REVIEW_CONFLICT", "Zotero cursor changed. Refresh.");
      if (full) this.db.prepare("UPDATE zotero_queue SET missing=1 WHERE scope=?").run(scope);
      const enqueue = this.db.prepare(
        "INSERT INTO zotero_queue(scope,item,observed) VALUES (?,?,?) " +
          "ON CONFLICT(scope,item) DO UPDATE SET observed=excluded.observed,missing=0",
      );
      for (const [item, v] of Object.entries(versions)) enqueue.run(scope, item, v);
      this.db.prepare("INSERT OR REPLACE INTO zotero_cursor VALUES (?,?)").run(scope, latest);
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
    const pending = " FROM zotero_queue WHERE scope=? AND missing=0 AND (confirmed IS NULL OR observed>confirmed)";
    const count = Number(this.db.prepare("SELECT count(*) AS n" + pending).get(scope)?.n);
    const offset = Math.min(start, Math.max(0, Math.ceil(count / 50) - 1) * 50);
    const page = this.db
      .prepare("SELECT item, observed" + pending + " ORDER BY item LIMIT 50 OFFSET ?")
      .all(scope, offset);
    const keys = page.map(r => String(r.item));
    const items = keys.length
      ? z
          .array(row)
          .max(50)
          .parse(await (await request("/items/top?limit=50&itemKey=" + keys.join(","))).json())
      : [];
    const byKey = new Map(items.map(i => [i.key, i]));
    if (
      byKey.size !== keys.length ||
      items.length !== keys.length ||
      page.some(r => {
        const i = byKey.get(String(r.item));
        return !i || i.version < Number(r.observed);
      })
    )
      throw new ServiceError("REVIEW_CONFLICT", "Zotero items changed. Run a full rescan.");
    const unavailable = this.db
      .prepare(
        "SELECT item FROM zotero_queue WHERE scope=? AND missing=1 AND confirmed IS NOT NULL ORDER BY item LIMIT 50",
      )
      .all(scope)
      .map(r => linked(String(r.item)))
      .filter(Boolean);
    return {
      count,
      offset,
      unavailable,
      items: keys.map(k => {
        const i = byKey.get(k)!;
        return { key: k, version: i.version, title: i.data.title ?? k, citationId: linked(k) };
      }),
    };
  }
}
