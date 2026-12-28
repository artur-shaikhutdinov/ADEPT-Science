import type { RpcMeta, RpcMethod, RpcRequestArgs, RpcResultOf } from "../../../../packages/contracts/src/index.ts";
import type { Translate } from "../i18n/index.ts";
import { ClientRpcError, type WsTransportClient } from "../transport/client.ts";
import { errorText } from "./errorText.ts";
import { logError } from "./logError.ts";

type Client = Pick<WsTransportClient, "request">;

type WithoutProject<P> = P extends unknown ? Omit<P, "projectId"> : never;
/** What a method takes, without the project. */
export type Params<M extends RpcMethod> = WithoutProject<NonNullable<RpcRequestArgs<M>[0]>>;
type Meta = Omit<RpcMeta, "projectId">;

/** Sends a request of the method map. The params never name the project: the command knows it. */
export type Send = <M extends RpcMethod>(
  method: M,
  ...[params, meta]: Record<string, never> extends Params<M>
    ? [params?: Params<M>, meta?: Meta]
    : [params: Params<M>, meta?: Meta]
) => Promise<RpcResultOf<M>>;

/** Something that the user has asked for. It may take several requests. */
export type HostCommand = { client: Client; send: Send };
/** All its requests go to the project where it began, whichever is open by then. */
export type Command = HostCommand & { projectId: string };

type Options = {
  /** What to say about an error, or null for nothing. Without this, `errorText`. */
  error?: (err: unknown) => string | null;
};

/** For a command whose failure needs no message. */
export const quiet: Options = {
  error: err => {
    logError("A command failed", err);
    return null;
  },
};

const sender =
  (client: Client, project?: { projectId: string }): Send =>
  (method, ...[params, meta]) => {
    // The compiler cannot compare the two argument lists for a method that is not known yet.
    const args = [params ?? {}, project ? { ...meta, ...project } : meta] as RpcRequestArgs<typeof method>;
    return client.request(method, ...args);
  };

/**
 * For a view that reads and writes in one project itself. Every request has an ID of its own. Without a connection or a
 * project it fails, as it does while the connection is lost.
 */
export const requestsOf =
  (client: Client | null, projectId: string | null): Send =>
  (method, ...[params, meta]) => {
    if (!client || !projectId) {
      const message = "Host WebSocket is not connected";
      return Promise.reject(new ClientRpcError({ version: 1, code: "TRANSPORT_ERROR", message }));
    }
    // As in `sender`.
    const args = [params ?? {}, { requestId: crypto.randomUUID(), ...meta, projectId }];
    return client.request(method, ...(args as RpcRequestArgs<typeof method>));
  };

/**
 * Commands of the window. The connection and the project are taken once, when the command begins. Both functions resolve
 * with the result, or with undefined if the command could not begin or has failed. They never reject.
 */
export function createDispatcher(to: {
  client: () => Client | null;
  openProject: () => string | null;
  t: Translate;
  /** Without a project: in the one that is open now. */
  showError: (text: string, projectId?: string) => void;
}) {
  const run = async <T>(work: () => Promise<T>, { error }: Options, projectId?: string): Promise<T | undefined> => {
    try {
      return await work();
    } catch (err) {
      const text = error ? error(err) : errorText(to.t, err);
      if (text) to.showError(text, projectId);
      return undefined;
    }
  };
  return {
    /** A command for one project: `project`, or the one that is open now. Its errors show there. */
    dispatch: async <T>(
      work: (command: Command) => Promise<T>,
      { project, ...options }: Options & { project?: string } = {},
    ): Promise<T | undefined> => {
      const client = to.client();
      const projectId = project ?? to.openProject();
      if (!client || !projectId) return undefined;
      return await run(() => work({ client, projectId, send: sender(client, { projectId }) }), options, projectId);
    },
    /** A command for the host, for example to open a project. */
    dispatchHost: async <T>(
      work: (command: HostCommand) => Promise<T>,
      options: Options = {},
    ): Promise<T | undefined> => {
      const client = to.client();
      if (!client) return undefined;
      return await run(() => work({ client, send: sender(client) }), options);
    },
  };
}

export type Dispatcher = ReturnType<typeof createDispatcher>;
