/**
 * Untyped params and results, for the places that do not know the method when they are compiled: `requestByName` of the
 * client, `host.hello`, the digest of a command (`asRecorded`), and the modules that take the name of a method as text
 * (`paper.ts`, `research.ts`, `zotero.ts`). The host has checked the params of a request against the RPC method map
 * (`packages/contracts/src/rpc.ts`, R2, #62) before one of these modules gets them.
 *
 * These two types are the only `any` in the server. A handler has the types of its method instead, code that validates its
 * params takes `Record<string, unknown>`, and code inside a method uses real types.
 */

/** The params of a host RPC request whose method is not known here. */
// oxlint-disable-next-line typescript/no-explicit-any -- the modules above read the fields of many methods
export type RpcParams = Record<string, any>;

/** The result of a host RPC method that is not known here. */
// oxlint-disable-next-line typescript/no-explicit-any -- the caller knows the method, and says the type if it needs one
export type RpcResult = any;
