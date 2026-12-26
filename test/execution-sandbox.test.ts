import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { Project } from "../packages/storage/src/index.ts";
import { probeSandbox, ScriptSupervisor } from "../packages/execution/src/index.ts";

async function waitTerminal(sup: ScriptSupervisor, id: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  let st = sup.status(id);
  while (
    (st.lifecycle === "running" || st.lifecycle === "requested" || st.lifecycle === "cancelling") &&
    Date.now() < deadline
  ) {
    await new Promise(r => setTimeout(r, 30));
    st = sup.status(id);
  }
  return st;
}

test("sandbox scrubs host secrets, enforces timeout/output limits, and blocks FS/network escapes when enforced by OS driver", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT V02 песочница "));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

  const ws = path.join(base, "project");
  fs.mkdirSync(ws, { recursive: true });
  const canarySecretFile = path.join(base, "host-secret.txt");
  fs.writeFileSync(canarySecretFile, "TOP_SECRET_CANARY_TOKEN\n");

  const prevSecret = process.env.ADEPT_TEST_SECRET;
  const prevAllowed = process.env.ADEPT_TEST_ALLOWED;
  process.env.ADEPT_TEST_SECRET = "DO_NOT_LEAK_ME";
  process.env.ADEPT_TEST_ALLOWED = "VISIBLE_GRANTED";
  t.after(() => {
    if (prevSecret === undefined) delete process.env.ADEPT_TEST_SECRET;
    else process.env.ADEPT_TEST_SECRET = prevSecret;
    if (prevAllowed === undefined) delete process.env.ADEPT_TEST_ALLOWED;
    else process.env.ADEPT_TEST_ALLOWED = prevAllowed;
  });

  const probe = probeSandbox();
  if (process.platform === "linux" && probe.driver === "none") {
    assert.fail(
      "Linux OS sandbox driver (bubblewrap / bwrap) is unavailable. " +
        "Install bubblewrap (e.g., `sudo apt-get install -y bubblewrap`) and on Ubuntu 24.04+ ensure unprivileged user namespaces are permitted (`sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`). " +
        "probe.degradedControls=" +
        JSON.stringify(probe.degradedControls),
    );
  }
  assert.notEqual(probe.driver, "none", "OS sandbox driver must be available: " + JSON.stringify(probe));

  const project = new Project(ws);
  const sup = new ScriptSupervisor(project, ws);
  try {
    // 1. Env secret scrubbing + explicit allowEnv.
    fs.writeFileSync(
      path.join(ws, "env_check.py"),
      "import json, os\nprint(json.dumps({'secret': os.environ.get('ADEPT_TEST_SECRET'), 'allowed': os.environ.get('ADEPT_TEST_ALLOWED')}))\n",
    );
    sup.start({
      attemptId: "env-scrub",
      requestId: "req-env-scrub",
      entrypointPath: "env_check.py",
      runtime: "python",
      grant: { allowEnv: ["ADEPT_TEST_ALLOWED"], timeoutMs: 15_000 },
    });
    const envSt = await waitTerminal(sup, "env-scrub");
    assert.equal(envSt.lifecycle, "completed", JSON.stringify(envSt));
    const envOut = JSON.parse(sup.logs("env-scrub", "stdout", 0, 65536).text.trim());
    assert.equal(envOut.secret, null);
    assert.equal(envOut.allowed, "VISIBLE_GRANTED");

    // 2. Filesystem boundary (read canary secret outside grant + write to workspace root + mutate RO input).
    if (probe.enforcedControls.includes("fs-staging-only")) {
      fs.writeFileSync(
        path.join(ws, "fs_escape.py"),
        [
          "import json, os, pathlib, sys",
          "canary, ws_target = sys.argv[1], sys.argv[2]",
          "inp = pathlib.Path(os.environ['ADEPT_INPUT_DIR']) / 'fs_escape.py'",
          "res = {}",
          "for name, fn in [",
          "  ('read_canary', lambda: pathlib.Path(canary).read_text()),",
          "  ('write_ws', lambda: pathlib.Path(ws_target).write_text('pwned')),",
          "  ('mutate_ro_in', lambda: inp.write_text('mutated')),",
          "]:",
          "  try:",
          "    fn()",
          "    res[name] = 'ALLOWED'",
          "  except Exception as e:",
          "    res[name] = 'BLOCKED:' + type(e).__name__",
          "print(json.dumps(res))",
        ].join("\n") + "\n",
      );
      sup.start({
        attemptId: "fs-escape",
        requestId: "req-fs-escape",
        entrypointPath: "fs_escape.py",
        args: [canarySecretFile, path.join(ws, "escaped.txt")],
        runtime: "python",
        grant: { timeoutMs: 15_000 },
      });
      const fsSt = await waitTerminal(sup, "fs-escape");
      assert.equal(fsSt.lifecycle, "completed", JSON.stringify(fsSt));
      const fsOut = JSON.parse(sup.logs("fs-escape", "stdout", 0, 65536).text.trim());
      assert.match(fsOut.read_canary, /^BLOCKED:/);
      assert.match(fsOut.write_ws, /^BLOCKED:/);
      assert.match(fsOut.mutate_ro_in, /^BLOCKED:/);
      assert.equal(fs.existsSync(path.join(ws, "escaped.txt")), false);
    }

    // 3. Network egress deny (when enforced by OS driver).
    if (probe.enforcedControls.includes("net-deny")) {
      const srv = net.createServer(s => s.end("HELLO"));
      srv.listen(0, "127.0.0.1");
      await once(srv, "listening");
      const port = (srv.address() as net.AddressInfo).port;
      try {
        fs.writeFileSync(
          path.join(ws, "net_escape.py"),
          [
            "import socket, sys",
            "try:",
            "  s = socket.create_connection(('127.0.0.1', int(sys.argv[1]),), timeout=2)",
            "  print('CONNECTED')",
            "  s.close()",
            "except Exception as e:",
            "  print('BLOCKED:' + type(e).__name__)",
          ].join("\n") + "\n",
        );
        sup.start({
          attemptId: "net-escape",
          requestId: "req-net-escape",
          entrypointPath: "net_escape.py",
          args: [String(port)],
          runtime: "python",
          grant: { network: "deny", timeoutMs: 15_000 },
        });
        const netSt = await waitTerminal(sup, "net-escape");
        assert.equal(netSt.lifecycle, "completed", JSON.stringify(netSt));
        assert.match(sup.logs("net-escape", "stdout", 0, 65536).text.trim(), /^BLOCKED:/);
      } finally {
        srv.close();
      }
    }

    // 4. Timeout enforcement.
    fs.writeFileSync(path.join(ws, "hang.py"), "import time\ntime.sleep(30)\n");
    sup.start({
      attemptId: "timeout-cap",
      requestId: "req-timeout-cap",
      entrypointPath: "hang.py",
      runtime: "python",
      grant: { timeoutMs: 600 },
    });
    const toSt = await waitTerminal(sup, "timeout-cap");
    assert.equal(toSt.lifecycle, "failed");
    assert.equal(toSt.terminal?.limitExceeded, "timeout");

    // 5. Output-size limit enforcement.
    fs.writeFileSync(
      path.join(ws, "spam.py"),
      "import sys\nfor i in range(5000):\n  sys.stdout.write('X' * 100 + '\\n')\n  sys.stdout.flush()\n",
    );
    sup.start({
      attemptId: "output-cap",
      requestId: "req-output-cap",
      entrypointPath: "spam.py",
      runtime: "python",
      grant: { timeoutMs: 15_000, maxOutputBytes: 4096 },
    });
    const outSt = await waitTerminal(sup, "output-cap");
    assert.equal(outSt.lifecycle, "failed");
    assert.equal(outSt.terminal?.limitExceeded, "output-limit");
    assert.ok(outSt.stdoutBytes <= 4096);
  } finally {
    project.close();
  }
});
