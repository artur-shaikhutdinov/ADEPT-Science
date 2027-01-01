import fs from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";

// Only host-authored files enter the read-only input mount. The host never opens
// a path in the kernel's writable output tree. Treat every stdout frame as untrusted.
export class LiveKernel {
  private root?: string;
  private sequence = 0;
  private decoder = new StringDecoder("utf8");
  private text = "";
  private pending?: { resolve: (value: unknown) => void; reject: (e: unknown) => void };
  private ended = false;
  async attach(root: string) {
    this.root = root;
    await fs.writeFile(path.join(root, "live"), "1", { flag: "wx" });
  }
  readonly chunk = (bytes: Buffer) => {
    this.text += this.decoder.write(bytes);
    for (let end; (end = this.text.indexOf("\n")) >= 0;) {
      const line = this.text.slice(0, end);
      this.text = this.text.slice(end + 1);
      const prefix = "ADEPT_CELL=" + this.sequence + ":";
      if (!line.startsWith(prefix) || !this.pending) continue;
      const pending = this.pending;
      this.pending = undefined;
      try {
        pending.resolve(JSON.parse(line.slice(prefix.length)));
      } catch (e) {
        pending.reject(e);
      }
    }
  };
  async request(source: string, signal: AbortSignal) {
    signal.throwIfAborted();
    if (this.ended || this.pending || this.sequence >= 1024) throw Error("Kernel unavailable");
    const n = ++this.sequence;
    return new Promise<unknown>((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      const clear = () => signal.removeEventListener("abort", abort);
      this.pending = {
        resolve: v => {
          clear();
          resolve(v);
        },
        reject: e => {
          clear();
          reject(e);
        },
      };
      if (n === 1) return;
      if (!this.root) {
        this.pending.reject(Error("Kernel not ready"));
        return;
      }
      const name = path.join(this.root, "live-" + n + ".json");
      void fs
        .writeFile(name + ".tmp", JSON.stringify(source), { flag: "wx" })
        .then(() => fs.rename(name + ".tmp", name))
        .catch(e => {
          if (this.sequence === n) this.pending?.reject(e);
        });
    });
  }
  close(error: unknown) {
    this.ended = true;
    this.pending?.reject(error);
    this.pending = undefined;
  }
}
