// Shows which file functions are called with some paths, and keeps those calls from the file system. So a test can name a
// file of another computer without contacting it.
import type { TestContext } from "node:test";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";

type Fn = (...args: unknown[]) => unknown;

/**
 * `calls` gets the names of the functions that are called with a path for which `watched` is true, in order. It ends with
 * `stop()`, at the latest with the test.
 */
export function watchFs(t: TestContext, watched: (file: string) => boolean): { calls: string[]; stop: () => void } {
  const calls: string[] = [];
  const undo: (() => void)[] = [];
  const watch = (owner: Record<string, unknown>, name: string, label: string) => {
    const original = owner[name] as Fn;
    // The second argument of the others is a text, or options.
    const paths = /^(cp|copyFile|rename|link|symlink)(Sync)?$/.test(name) ? 2 : 1;
    // The properties too: `realpathSync` has `native`.
    owner[name] = Object.assign(function (this: unknown, ...args: unknown[]) {
      if (args.slice(0, paths).some(arg => typeof arg === "string" && watched(arg))) {
        calls.push(label);
        throw Object.assign(new Error("Not in this test: " + label), { code: "ENOENT" });
      }
      return original.apply(this, args);
    }, original);
    undo.push(() => (owner[name] = original));
  };
  const watchAll = (owner: object, prefix: string) => {
    const functions = owner as Record<string, unknown>;
    for (const [name, value] of Object.entries(functions)) {
      if (typeof value !== "function" || /^[A-Z_]/.test(name)) continue;
      watch(functions, name, prefix + name);
      if ("native" in value) watch(functions[name] as Record<string, unknown>, "native", `${prefix}${name}.native`);
    }
  };
  watchAll(fs, "");
  watchAll(fs.promises, "promises.");
  syncBuiltinESMExports();
  const stop = () => {
    for (const restore of undo.splice(0).reverse()) restore();
    syncBuiltinESMExports();
  };
  t.after(stop);
  return { calls, stop };
}
