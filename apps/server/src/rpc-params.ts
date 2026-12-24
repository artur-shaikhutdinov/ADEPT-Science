import type { z } from "zod";
import { ServiceError } from "../../../packages/contracts/src/index.ts";

/**
 * The params and results of the host RPC methods that are not in the RPC method map yet
 * (`packages/contracts/src/rpc.ts`, R2, #62). They are untyped.
 *
 * Most methods read their params without a schema: a field is passed on as it came, and the code that uses it checks
 * it (a zod parse, a lookup that fails, a `typeof` test) or does not. Typing the params as `unknown` would need a
 * check at each of these places, and a check that is not there today changes which requests fail and with which error
 * code. The results go back to the client as they are, and the clients and tests read them without checks. Both are
 * the host-client RPC contract of R2, which gives each method a schema for its params and a type for its result.
 *
 * Until then these two types are the only `any` in the server. Code that validates its params takes
 * `Record<string, unknown>` instead, and code inside a method uses real types.
 */

/** The params of a host RPC request, as the client sent them. */
// oxlint-disable-next-line typescript/no-explicit-any -- request params get a schema per method in R2 (#62)
export type RpcParams = Record<string, any>;

/** The result of a host RPC method, sent to the client as it is. */
// oxlint-disable-next-line typescript/no-explicit-any -- method results get a schema per method in R2 (#62)
export type RpcResult = any;

/** Checks the params of a method that is not in the map with its own schema. A mistake is the client's, as in the map. */
export function checkedParams<T extends z.ZodType>(schema: T, p: RpcParams): z.output<T> {
  const parsed = schema.safeParse(p);
  if (parsed.success) return parsed.data;
  const { issues } = parsed.error;
  const field = issues[0].path.join(".");
  throw new ServiceError("INVALID_REQUEST", (field ? `${field}: ` : "") + issues[0].message, issues);
}

/**
 * The params, unchecked, for a function that declares the input it expects, where the host hands them on as they
 * came: the code behind that function checks them (the journal's zod schema, the Python science worker). R2 (#62)
 * checks them here instead.
 */
export function forwardParams<T>(p: RpcParams): T {
  return p as T;
}
