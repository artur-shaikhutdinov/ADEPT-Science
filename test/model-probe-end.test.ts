// @story US-105
// The agent that is asked for its models ends before the answer counts, and the answer comes once, whatever the agent does.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import type { HarnessProfile } from "../packages/contracts/src/index.ts";
import { isProcessAlive } from "../packages/execution/src/index.ts";
import { BUILTIN_HARNESS_PROFILES, discoverHarnessModels } from "../packages/harness/src/index.ts";

type Agent = { pid: number; parent: number; connected: boolean };

// An agent that gives its models over ACP and Codex, but ends neither with its input nor, on Linux and macOS, with a
// SIGTERM. Before anything else it connects to the test. In the mode `silent` it answers nothing; in the mode `deaf` it
// closes its input, answers once and quits a moment later. Asked for `models`, it prints a list as OpenCode does.
const AGENT = `
import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { createInterface } from "node:readline";
const { port, mode } = JSON.parse(fs.readFileSync(new URL("./plan.json", import.meta.url), "utf8"));
process.on("SIGTERM", () => {});
setInterval(() => {}, 1000);
const test = net.connect(port, "127.0.0.1");
test.on("error", () => {});
test.write(JSON.stringify({ pid: process.pid, parent: process.ppid }));
await once(test, "data");
if (process.argv.includes("models")) {
  const [text, code] = {
    answers: ["# models\\r\\nopenai/one\\r\\n\\nnot a model\\nopenai/one\\nlocal/two:7b\\n", 0],
    silent: ["openai/one\\nopenai/tw"],
    open: ["openai/one\\nopenai/two", 0],
    fails: ["openai/one\\nopenai/two", 1],
    large: ["openai/one\\n".repeat(200_000), 0],
  }[mode];
  process.stdout.write(text, () => code === undefined || process.exit(code));
}
createInterface({ input: process.stdin }).on("line", line => {
  const { id, method } = JSON.parse(line);
  if (id == null || mode === "silent") return;
  if (mode === "deaf") {
    // On Windows it still reads the next line.
    if (id !== 1) return;
    fs.closeSync(0);
    setTimeout(() => process.exit(), 300);
  }
  const result =
    method === "session/new" ? { models: { availableModels: [{ modelId: "m1", name: "One" }] } }
    : method === "model/list" ? { data: [{ id: "m1", displayName: "One" }] }
    : {};
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");
});
`;

type Mode = "answers" | "silent" | "deaf" | "open" | "fails" | "large";

async function setup(t: TestContext, protocol: "acp" | "codex" | "opencode", mode: Mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-model-probe-"));
  // The system closes the connection of an agent that has ended. Its process ID alone can belong to another one by then.
  const agents: Agent[] = [];
  const server = net.createServer(socket => {
    socket.on("error", () => {});
    socket.once("data", data => {
      const agent = { ...JSON.parse(data.toString()), connected: true };
      agents.push(agent);
      socket.on("close", () => (agent.connected = false));
      socket.write("go");
    });
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const { port } = server.address() as net.AddressInfo;
  fs.writeFileSync(path.join(dir, "plan.json"), JSON.stringify({ port, mode }));
  const script = path.join(dir, "agent.mjs");
  fs.writeFileSync(script, AGENT, { mode: 0o755 });
  let executable = script;
  if (process.platform === "win32") {
    // As npm installs a CLI: the agent is the child of a cmd.exe.
    executable = path.join(dir, "agent.cmd");
    fs.writeFileSync(executable, `@"${process.execPath}" "${script}" %*\r\n`);
  }
  const profile: HarnessProfile = {
    ...BUILTIN_HARNESS_PROFILES.find(p => p.id === (protocol === "opencode" ? "opencode" : "codex"))!,
    ...(protocol === "acp" ? { id: "acp:probed", transport: "acp" as const } : {}),
    executable,
    nativeBinary: undefined,
    fallbackExecutable: undefined,
    searchSubdirs: [],
    arguments: [],
    envRefs: [],
  };
  /** The agents that run. The process ID tells it at once, the connection a moment later. */
  const alive = () => agents.filter(a => a.connected && isProcessAlive(a.pid));
  t.after(() => {
    // Only what a failed test left.
    for (const { pid } of alive()) process.kill(pid, "SIGKILL");
    server.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const discover = (timeoutMs = 20_000) =>
    discoverHarnessModels(profile, { env: process.env, homeDir: dir }, null, { timeoutMs });
  return { agents, alive, discover };
}

for (const protocol of ["acp", "codex"] as const) {
  test(`${protocol}: the agent has ended when its models are there`, async t => {
    const { agents, alive, discover } = await setup(t, protocol, "answers");
    const { status, models } = await discover();
    assert.deepEqual(alive(), []);
    assert.equal(agents.length, 1);
    assert.deepEqual([status, models.map(m => m.id)], ["live", ["", "m1"]]);
  });

  test(`${protocol}: an agent that says nothing has ended when its time is up`, async t => {
    const { agents, alive, discover } = await setup(t, protocol, "silent");
    // Codex has a limit of its own, 5 s.
    const found = discover(4000);
    if (process.platform === "win32") {
      // On a busy computer taskkill can end the cmd.exe and miss the agent that it has just started.
      while (!agents.length) await new Promise(resolve => setTimeout(resolve, 20));
      process.kill(agents[0].parent);
    }
    const { status, models } = await found;
    assert.deepEqual(alive(), []);
    assert.equal(agents.length, 1);
    assert.deepEqual([status, models.map(m => m.id)], [protocol === "acp" ? "timeout" : "default_only", [""]]);
  });

  // On Linux and macOS the next line that the host writes breaks the pipe. Unhandled, this error would end the host.
  test(`${protocol}: an agent that closes its input early gives no models and does no harm`, async t => {
    const { agents, alive, discover } = await setup(t, protocol, "deaf");
    const { status, models } = await discover();
    assert.deepEqual(alive(), []);
    assert.equal(agents.length, 1);
    assert.deepEqual([status, models.map(m => m.id)], ["default_only", [""]]);
  });

  test(`${protocol}: the models are there once, even if the agent cannot be ended`, async t => {
    const { discover } = await setup(t, protocol, "answers");
    const kill = t.mock.method(ChildProcess.prototype, "kill", () => {
      throw new Error("No permission");
    });
    const report = t.mock.method(console, "error", () => {});
    const { status, models } = await discover();
    assert.deepEqual([status, models.map(m => m.id)], ["live", ["", "m1"]]);
    assert.equal(kill.mock.callCount(), 1);
    assert.match(String(report.mock.calls[0].arguments[0]), /could not be ended: No permission/);
  });
}

// The agent waits for the test before it prints, so a host that is blocked meanwhile gets no list.
test("opencode: the agent has ended when its list is there, and the host goes on meanwhile", async t => {
  const { agents, alive, discover } = await setup(t, "opencode", "answers");
  const { status, models } = await discover();
  assert.deepEqual(alive(), []);
  assert.equal(agents.length, 1);
  assert.deepEqual([status, models.map(m => m.id)], ["live", ["", "openai/one", "local/two:7b"]]);
});

test("opencode: the last line of a list counts without a line break too", async t => {
  const { agents, discover } = await setup(t, "opencode", "open");
  const { models } = await discover();
  assert.equal(agents.length, 1);
  assert.deepEqual(
    models.map(m => m.id),
    ["", "openai/one", "openai/two"],
  );
});

for (const mode of ["fails", "large"] as const) {
  test(`opencode: a list from an agent that ${mode === "fails" ? "fails" : "prints too much"} does not count`, async t => {
    const { agents, alive, discover } = await setup(t, "opencode", mode);
    // Then it is asked over ACP, as before.
    const { status, models } = await discover();
    assert.deepEqual(alive(), []);
    assert.equal(agents.length, 2);
    assert.deepEqual([status, models.map(m => m.id)], ["live", ["", "m1"]]);
  });
}

test("opencode: an agent that does not end its list has ended when its time is up", async t => {
  const { agents, alive, discover } = await setup(t, "opencode", "silent");
  // Its limit of 8 s for the list, then this one for ACP.
  const { status, models } = await discover(250);
  assert.deepEqual(alive(), []);
  assert.ok(agents.length >= 1);
  assert.deepEqual([status, models.map(m => m.id)], ["timeout", [""]]);
});
