// Where ADEPT keeps the Windows helpers that it compiles itself: in the folder of the host, never in the temporary folder.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostServer } from "../apps/server/src/index.ts";
import { compiledHelper, keepHelpersIn } from "../packages/contracts/src/index.ts";
import { probeWindowsSandbox, resetWinSandboxCache } from "../packages/execution/src/sandbox-win.ts";

const onWindows = { skip: process.platform !== "win32" };
const compile = () =>
  compiledHelper("adept-win-sandbox", "packages/execution/native/win-sandbox-cs/AdeptWinSandbox.cs");

function setUp(t: TestContext) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "adept-win-helper-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  return base;
}

/** Sets a variable of this process for the test. */
function setEnv(t: TestContext, name: string, value: string) {
  const before = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

test("a helper is compiled once, and nothing of it goes through the temporary folder", onWindows, t => {
  const base = setUp(t);
  keepHelpersIn(path.join(base, "host"));
  // The compiler fails if it wants to write there.
  for (const name of ["TEMP", "TMP"]) setEnv(t, name, path.join(base, "none"));
  const helper = compile();
  assert.ok(helper);
  assert.equal(path.dirname(helper), path.join(base, "host", "helpers"));
  assert.deepEqual(fs.readdirSync(path.dirname(helper)), [path.basename(helper)]);
  const { mtimeNs } = fs.statSync(helper, { bigint: true });
  assert.equal(compile(), helper);
  assert.equal(fs.statSync(helper, { bigint: true }).mtimeNs, mtimeNs);
});

test("without a folder for it there is no helper, and no error", onWindows, t => {
  const file = path.join(setUp(t), "file");
  fs.writeFileSync(file, "");
  keepHelpersIn(file);
  const reported = t.mock.method(console, "error", () => {});
  assert.equal(compile(), null);
  assert.match(String(reported.mock.calls[0].arguments[0]), /adept-win-sandbox could not be compiled/);
});

test("a host uses its own folder, whatever the environment names", onWindows, async t => {
  const base = setUp(t);
  setEnv(t, "ADEPT_HOST_DIR", path.join(base, "other"));
  const host = new HostServer(path.join(base, "host"));
  try {
    assert.equal(path.dirname(compile() ?? ""), path.join(base, "host", "helpers"));
    assert.equal(fs.existsSync(path.join(base, "other")), false);
  } finally {
    await host.close();
  }
});

test("a sandbox helper that is gone is looked for again", onWindows, t => {
  const base = setUp(t);
  keepHelpersIn(base);
  const helper = compile()!;
  // Without Python the probe ends at once.
  setEnv(t, "ADEPT_PYTHON", "adept-no-python");
  setEnv(t, "ADEPT_WIN_SANDBOX", "");
  resetWinSandboxCache();
  t.after(resetWinSandboxCache);
  for (const name of ["first.exe", "second.exe"]) {
    const copy = path.join(base, name);
    fs.copyFileSync(helper, copy);
    process.env.ADEPT_WIN_SANDBOX = copy;
    assert.equal(probeWindowsSandbox().helper, copy);
    assert.equal(probeWindowsSandbox().helper, copy);
    fs.rmSync(copy);
  }
});
