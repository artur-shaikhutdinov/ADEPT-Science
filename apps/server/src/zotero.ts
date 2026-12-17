import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { KeychainBackend } from "../../../packages/harness/src/keychain.ts";
import type { Project } from "../../../packages/storage/src/index.ts";
import { digest, canonical } from "../../../packages/contracts/src/index.ts";
import { sourceInput, logical } from "../../../packages/contracts/src/paper.ts";
import { paperRpc } from "./paper.ts";

const config = z.strictObject({
  channel: z.enum(["desktop", "web"]),
  library: z.string().regex(/^(users|groups)\/[0-9]+$/),
});
const preview = z.strictObject({
  connection: config,
  key: z
    .string()
    .regex(/^[A-Z0-9]{8}$/)
    .optional(),
  citationId: logical,
  direction: z.enum(["import", "send"]),
});
type Connection = z.infer<typeof config>;
type Plan = {
  input: z.infer<typeof preview>;
  projectId: string;
  server: string;
  version: number;
  revision: number;
  change: Record<string, unknown>;
  expires: number;
};
const local = "http://localhost:23119/api/";
const cloud = "https://api.zotero.org/";
const keySchema = z.string().regex(/^[A-Za-z0-9]{16,128}$/);
export class Zotero {
  private plans = new Map<string, Plan>();
  private keys: KeychainBackend;
  private http: typeof fetch;
  private backoff = new Map<string, number>();
  constructor(keys: KeychainBackend, http: typeof fetch = fetch) {
    this.keys = keys;
    this.http = http;
  }
  private async request(
    base: string,
    route: string,
    headers: Record<string, string> = {},
    method = "GET",
    body?: unknown,
  ) {
    if (Date.now() < (this.backoff.get(base) ?? 0))
      throw Error("Zotero Backoff");
    const res = await this.http(base + route, {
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
    const delay = Number(
      res.headers.get("Backoff") ||
        res.headers.get("Retry-After") ||
        (res.status === 429 ? 60 : 0),
    );
    if (delay > 0) this.backoff.set(base, Date.now() + delay * 1000);
    if (!res.ok) throw Error("Zotero HTTP " + res.status);
    return res;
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
    const r = await this.request(cloud, "keys/current", {
      "Zotero-API-Key": secret,
    });
    const { userID, access } = await r.json();
    this.keys.set("WEB", secret);
    return { userID, access };
  }
  private async access(c: Connection, write = false) {
    const headers: Record<string, string> = {};
    if (c.channel === "web") {
      const key = this.keys.get("WEB");
      if (!key) throw Error("Zotero Web key required");
      headers["Zotero-API-Key"] = key;
      return { headers, base: cloud, server: "web" };
    }
    const { server, available } = await this.status();
    if (!available || !server) throw Error("Zotero Desktop server ID required");
    headers["Zotero-Server-ID"] = server;
    if (write) {
      const id = "DESKTOP_" + digest(server);
      let key = this.keys.get(id);
      if (!key) {
        const r = await this.request(
          local,
          "local/authorize",
          headers,
          "POST",
          { appName: "ADEPT Science" },
        );
        const authorization = await r.json();
        key = keySchema.parse(authorization.key);
        if (authorization.remember === true) this.keys.set(id, key);
      }
      headers["Zotero-API-Key"] = key;
    }
    return { headers, base: local, server };
  }
  async rpc(project: Project, method: string, p: any, requestId?: string) {
    const now = Date.now();
    for (const [id, plan] of this.plans)
      if (plan.expires <= now) this.plans.delete(id);
    if (method === "zotero.sync.cancel" || method === "zotero.sync.apply") {
      const plan = this.plans.get(p.planId);
      if (!plan || project.projectId !== plan.projectId || !requestId)
        throw Error("Expired Zotero plan");
      this.plans.delete(p.planId);
      if (method === "zotero.sync.cancel") return true;
      const { connection, key, citationId, direction } = plan.input;
      const { headers, server, base } = await this.access(
        connection,
        direction === "send",
      );
      if (server !== plan.server) throw Error("Zotero instance changed");
      const route = connection.library + "/items";
      if (direction === "import") {
        const remote = await (
          await this.request(base, route + "/" + key, headers)
        ).json();
        if (remote.version !== plan.version) throw Error("Zotero conflict");
        return paperRpc(
          project,
          plan.revision ? "citation.update" : "citation.create",
          { citationId, expectedRevision: plan.revision, source: plan.change },
          requestId,
        );
      }
      const current = paperRpc(project, "citation.get", { citationId });
      if (current.revision !== plan.revision) throw Error("Citation changed");
      if (key) {
        const res = await this.request(
          base,
          route + "/" + key,
          { ...headers, "If-Unmodified-Since-Version": String(plan.version) },
          "PATCH",
          plan.change,
        );
        return { key, version: res.headers.get("Last-Modified-Version") };
      }
      const result = await (
        await this.request(
          base,
          route,
          {
            ...headers,
            "Zotero-Write-Token": digest(project.projectId + requestId).slice(
              0,
              32,
            ),
          },
          "POST",
          [plan.change],
        )
      ).json();
      const created = result.successful?.[0];
      if (!created) throw Error("Zotero did not confirm creation");
      return { key: created.key, version: created.version };
    }
    const connection = config.parse(p.connection);
    const { base, headers, server } = await this.access(connection);
    if (method === "zotero.search" || method === "zotero.collections") {
      const q = z
        .string()
        .max(256)
        .parse(p.query ?? "");
      const route = method === "zotero.search" ? "/items/top" : "/collections";
      const items = await (
        await this.request(
          base,
          connection.library + route + "?limit=50&q=" + encodeURIComponent(q),
          headers,
        )
      ).json();
      return items.map((item: any) => ({
        key: item.key,
        version: item.version,
        title: item.data.title || item.data.name,
      }));
    }
    if (method !== "zotero.sync.preview")
      throw Error("Unsupported Zotero action");
    const input = preview.parse(p);
    const { key, citationId, direction } = input;
    const item = key
      ? await (
          await this.request(
            base,
            connection.library + "/items/" + key,
            headers,
          )
        ).json()
      : null;
    const remote = item?.data;
    if (
      remote &&
      ["note", "attachment", "annotation"].includes(remote.itemType)
    )
      throw Error("Expected bibliographic record");
    const current = paperRpc(project, "citation.list", {}).find(
      (x: any) => x.citationId === citationId,
    );
    let change: Record<string, unknown>;
    if (direction === "import") {
      if (!remote) throw Error("Select a Zotero record");
      change = sourceInput.parse({
        citeKey: current?.citeKey || citationId,
        title: remote.title,
        year: remote.date?.match(/\d{4}/)?.[0],
        doi: remote.DOI,
        url: remote.url,
        journal: remote.publicationTitle,
        authors: remote.creators
          ?.filter((a: any) => a.creatorType === "author")
          .map(
            (a: any) =>
              a.name || [a.lastName, a.firstName].filter(Boolean).join(", "),
          )
          .join(" and "),
      });
    } else {
      if (!current) throw Error("Select a project citation");
      change = remote
        ? { title: current.title }
        : {
            itemType: "journalArticle",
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
    const planId = randomUUID();
    this.plans.set(planId, {
      projectId: project.projectId,
      input,
      server,
      revision: current?.revision ?? 0,
      version: item?.version ?? 0,
      change,
      expires: now + 300000,
    });
    return {
      planId,
      server,
      version: item?.version,
      before:
        direction === "import"
          ? current
          : remote
            ? { title: remote.title }
            : null,
      change,
    };
  }
}
