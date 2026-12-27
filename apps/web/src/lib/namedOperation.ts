type Rpc = (method: string, params: object) => Promise<any>;

/**
 * The calculation on a table that a view waits for. The window names each one itself, so that it can be cancelled before
 * the host has said anything about it, and so that nothing else is: another window or a calibration may have started one.
 */
export class NamedOperation {
  private last?: { rpc: Rpc; token: string };

  run(rpc: Rpc, method: string, params: object): Promise<any> {
    const token = crypto.randomUUID();
    this.last = { rpc, token };
    return rpc(method, { ...params, operationKey: token });
  }

  /** Stops the last one, in the project in which it was started. Does nothing if it has ended. */
  async cancel(): Promise<void> {
    if (this.last) await this.last.rpc("data.operation.cancel", { token: this.last.token });
  }
}
