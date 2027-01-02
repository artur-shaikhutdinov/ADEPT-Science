import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

export class LiveKernelLimitError extends Error {
  constructor(message = "Live kernel output limit exceeded") {
    super(message);
    this.name = "LiveKernelLimitError";
  }
}

// Only host-authored files enter the read-only input mount. The host never opens
// a path in the kernel's writable output tree. Treat every stdout frame as untrusted.
export class LiveKernel {
  private root?: string;
  private nonce = "";
  private sequence = 0;
  private decoder = new StringDecoder("utf8");
  private text = "";
  private readonly maxBufferChars = 4 * 1024 * 1024;
  private pending?: { resolve: (value: unknown) => void; reject: (e: unknown) => void };
  private ended = false;
  onActivity?: () => void;

  async attach(root: string, nonce = "") {
    this.root = root;
    this.nonce = nonce;
    await fs.writeFile(path.join(root, "live"), "1", { flag: "wx" });
  }
  readonly chunk = (bytes: Buffer) => {
    this.text += this.decoder.write(bytes);
    if (this.text.length > this.maxBufferChars) {
      this.text = "";
      const pending = this.pending;
      this.pending = undefined;
      pending?.reject(new LiveKernelLimitError());
      return;
    }
    const prefix = (this.nonce ? "ADEPT_CELL_" + this.nonce : "ADEPT_CELL") + "=" + this.sequence + ":";
    for (let end; (end = this.text.indexOf("\n")) >= 0;) {
      const line = this.text.slice(0, end).replace(/\r$/, "");
      this.text = this.text.slice(end + 1);
      if (!line.startsWith(prefix) || !this.pending) continue;
      const pending = this.pending;
      this.pending = undefined;
      this.onActivity?.();
      try {
        pending.resolve(JSON.parse(line.slice(prefix.length)));
      } catch (e) {
        pending.reject(e);
      }
    }
  };
  async request(source: string, signal: AbortSignal, cellTimeoutMs = 180000) {
    signal.throwIfAborted();
    if (this.ended || this.pending || this.sequence >= 1024) throw Error("Kernel unavailable");
    const n = ++this.sequence;
    this.onActivity?.();
    const effective = AbortSignal.any([signal, AbortSignal.timeout(cellTimeoutMs)]);
    return new Promise<unknown>((resolve, reject) => {
      let done = false;
      const settle = (fn: () => void) => {
        if (done) return;
        done = true;
        effective.removeEventListener("abort", abort);
        if (this.pending === entry) this.pending = undefined;
        fn();
      };
      const abort = () => settle(() => reject(effective.reason));
      const entry = {
        resolve: (v: unknown) => settle(() => resolve(v)),
        reject: (e: unknown) => settle(() => reject(e)),
      };
      this.pending = entry;
      effective.addEventListener("abort", abort, { once: true });
      if (effective.aborted) {
        abort();
        return;
      }
      if (n === 1) return;
      if (!this.root) {
        entry.reject(Error("Kernel not ready"));
        return;
      }
      const name = path.join(this.root, "live-" + n + ".json");
      void fs
        .writeFile(name + ".tmp", JSON.stringify(source), { flag: "wx" })
        .then(() => fs.rename(name + ".tmp", name))
        .catch(e => {
          if (this.sequence === n) entry.reject(e);
        });
    });
  }
  close(error: unknown) {
    this.ended = true;
    const pending = this.pending;
    this.pending = undefined;
    pending?.reject(error);
  }
}
