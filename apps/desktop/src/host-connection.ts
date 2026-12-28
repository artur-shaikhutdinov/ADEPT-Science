import { ServiceError } from "../../../packages/contracts/src/index.ts";

/** How often a new host may be started by itself, one after the other, if each of them fails soon. */
export const HOST_STARTS = 3;
/** A host that has run for this long did not fail because of its start. */
export const HOST_STABLE_MS = 60_000;

/**
 * The host of the window. The window asks for the next one only when its host has said that it ends after an error, so a
 * host that was stopped on purpose stays stopped. No Electron import, so it can be unit-tested under Node.
 */
export class HostConnection<Address extends { hostId?: string }> {
  private readonly open: (last?: Address) => Promise<Address>;
  private readonly now: () => number;
  private address: Promise<Address> | null = null;
  private starting: Promise<void> | null = null;
  private starts = 0;
  private since = 0;

  /** `open` returns the host that answers, and starts one if none does. It gets the last address. */
  constructor(open: (last?: Address) => Promise<Address>, now = () => performance.now()) {
    this.open = open;
    this.now = now;
  }

  current(): Promise<Address> {
    if (!this.address) {
      this.address = this.open();
      this.since = this.now();
    }
    return this.address;
  }

  /** Starts the next host in place of the one that has failed. Afterwards `current()` has its address. */
  next(failedHostId: string, byUser: boolean): Promise<void> {
    return (this.starting ??= this.start(failedHostId, byUser).finally(() => (this.starting = null)));
  }

  private async start(failedHostId: string, byUser: boolean) {
    const last = await this.current();
    // The window has not seen yet that there is another one.
    if (last.hostId !== failedHostId) return;
    if (this.now() - this.since >= HOST_STABLE_MS) this.starts = 0;
    // A click gives one more try.
    if (byUser) this.starts = HOST_STARTS - 1;
    if (this.starts >= HOST_STARTS) {
      throw new ServiceError("TRANSPORT_ERROR", `The ADEPT host failed again soon after ${HOST_STARTS} starts`);
    }
    this.starts++;
    const next = await this.open(last);
    this.address = Promise.resolve(next);
    this.since = this.now();
  }
}
