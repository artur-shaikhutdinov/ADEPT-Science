// What a client gives to select and exchange something with a Zotero library. The RPC method map checks requests with these
// schemas, and the host checks a plan with them again before it stores it.
import { z } from "zod";
import { logicalId } from "./paperInput.ts";

/** "desktop" is the Zotero of this computer, "web" its web service. The personal library of the desktop is "users/0". */
export const zoteroConnection = z.strictObject(
  {
    channel: z.enum(["desktop", "web"], { error: "connection.channel must be desktop or web" }),
    library: z
      .string({ error: "connection.library must be a string" })
      .regex(/^(users|groups)\/[0-9]+$/, { error: "connection.library must be users/ID or groups/ID" }),
  },
  { error: issue => (issue.code === "invalid_type" ? "connection must name a channel and a library" : undefined) },
);
export type ZoteroConnection = z.infer<typeof zoteroConnection>;

/** The key of a record, a collection or a file in Zotero. It becomes a part of an address. */
export const zoteroKey = (name: string) =>
  z
    .string({ error: `${name} must be a string` })
    .regex(/^[A-Z0-9]{8}$/, { error: `${name} must have 8 capital letters or digits` });

const direction = z.enum(["import", "send"], { error: "direction must be import or send" });
const citationId = logicalId("citationId");

/** A note or a highlight below the record `parent`. */
export const materialInput = z.strictObject({
  kind: z.enum(["note", "annotation"], { error: "kind must be note, annotation or collection" }),
  parent: zoteroKey("parent"),
  /** Left out for a new note in Zotero. Then the version and the server that the client saw are not needed. */
  key: zoteroKey("key").optional(),
  direction,
  citationId,
  text: z.string({ error: "text must be a string" }).max(128000).optional(),
  expectedVersion: z.number({ error: "expectedVersion must be a number" }).int().nonnegative().optional(),
  server: z.string({ error: "server must be a string" }).optional(),
});
export const materialPreview = materialInput.extend({ connection: zoteroConnection });

/** A new collection in Zotero, or with `key` another name for one. */
export const collectionPreview = z.strictObject({
  connection: zoteroConnection,
  kind: z.literal("collection"),
  direction: z.literal("send", { error: "A collection can only be sent: direction must be send" }),
  key: zoteroKey("key").optional(),
  name: z.string({ error: "name must be a string" }).trim().min(1, { error: "name is required" }).max(256),
});

/** A source of the project and the record `key`, which is left out for a new one in Zotero. */
export const citationPreview = z.strictObject({
  connection: zoteroConnection,
  key: zoteroKey("key").optional(),
  collection: zoteroKey("collection").optional(),
  citationId,
  direction,
});
