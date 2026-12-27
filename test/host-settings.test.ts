// What `host.config.*` and `keychain.*` must keep while they move out of `host.ts` (R3, #63): who may do it, what follows
// from it, in which order, and that no secret value comes back. test/keychain-settings.test.ts has the rest.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { HarnessDiagnosticsStore, HostClient, HostServer } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import { MOCK_ACP_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { InMemoryKeychainBackend, ModelHealthStore } from "../packages/harness/src/index.ts";
import { ServiceError, type HostConfig } from "../packages/contracts/src/index.ts";

const SECRET = "sk-host-settings-5f1c9e7a";
const AGENT = "acp:settings";
const OTHER_AGENT = "acp:other";

/** Notes every call that the host makes to the keychain. */
class NotedKeychain extends InMemoryKeychainBackend {
  readonly calls: string[];
  constructor(calls: string[]) {
    super();
    this.calls = calls;
  }
  override probe() {
    this.calls.push("probe");
    return super.probe();
  }
  override set(envRef: string, secret: string) {
    this.calls.push("set " + envRef);
    super.set(envRef, secret);
  }
  override get(envRef: string) {
    this.calls.push("get " + envRef);
    return super.get(envRef);
  }
  override delete(envRef: string) {
    this.calls.push("delete " + envRef);
    return super.delete(envRef);
  }
  override listRefs() {
    this.calls.push("listRefs");
    return super.listRefs();
  }
}

async function settingsHost(t: { after: (fn: () => unknown) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-settings-"));
  const hostDir = path.join(base, "host");
  const calls: string[] = [];
  const keychain = new NotedKeychain(calls);
  const server = new HostServer(hostDir, { env: {}, homeDir: base }, { keychain });
  await server.listen();
  const { client: ipc } = await HostClient.connect({ hostDir, transport: "ipc" });
  const { client: ws } = await HostClient.connect({ hostDir, transport: "ws" });
  t.after(async () => {
    ipc.close();
    ws.close();
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const call = (client: HostClient, method: string, params: object = {}, projectId?: string): Promise<RpcResult> =>
    client.requestByName<RpcResult>(method, params as Record<string, unknown>, projectId ? { projectId } : undefined);
  const code = (client: HostClient, method: string, params: object) =>
    call(client, method, params).then(
      () => "ok",
      (err: ServiceError) => err.failure.code,
    );
  const register = (id: string, envRefs: string[]) =>
    call(ipc, "harness.profile.register", {
      profile: {
        id,
        name: id,
        tier: "experimental",
        transport: "acp",
        executable: process.execPath,
        arguments: [MOCK_ACP_SCRIPT],
        envRefs,
      },
    });
  const configFile = path.join(hostDir, "host-config.json");
  /** The config on disk, which exists after the first update. */
  const saved = (): HostConfig | null =>
    fs.existsSync(configFile) ? JSON.parse(fs.readFileSync(configFile, "utf8")) : null;
  return { base, hostDir, keychain, calls, ipc, ws, call, code, register, saved };
}

test("host.config.update: a lower ceiling revokes approvals, then the config is broadcast, then the answer", async t => {
  const { base, ipc, call, register, saved } = await settingsHost(t);
  await register(AGENT, []);
  await call(ipc, "host.config.update", { patch: { maxPermissionCeiling: "auto" } });
  const projects: string[] = [];
  const sessions: string[] = [];
  for (const name of ["a", "b"]) {
    const { projectId } = await call(ipc, "host.projects.open", { root: path.join(base, name) });
    const start = { profileId: AGENT, permissionMode: "auto", allowUnverifiedAuth: true };
    const session = await call(ipc, "harness.session.start", start, projectId);
    assert.equal(session.permissionMode, "auto");
    projects.push(projectId);
    sessions.push(session.sessionId);
  }
  // The approval waits in the second project: the first one has nothing to revoke.
  const turn = { sessionId: sessions[1], prompt: "[APPROVAL] edit file", awaitCompletion: false };
  await call(ipc, "harness.turn.send", turn, projects[1]);
  const approvals = async () => (await call(ipc, "harness.approval.list", {}, projects[1])).approvals;
  for (let i = 0; i < 200 && !(await approvals()).length; i++) await pause(50);
  const [waiting] = await approvals();
  assert.ok(waiting, "an approval waits");
  assert.equal(waiting.decision ?? null, null);
  await call(ipc, "host.inbox.subscribe");
  await call(ipc, "host.config.subscribe");

  // Every frame that the host writes to the client, with the ceiling that is on disk at that moment.
  const frames: string[] = [];
  const write = net.Socket.prototype.write;
  const noted = t.mock.method(net.Socket.prototype, "write", function (this: net.Socket, ...args: unknown[]) {
    const text = typeof args[0] === "string" ? args[0] : "";
    const kind = /^\{"kind":"(res|evt)"/.exec(text)?.[1];
    const topic = /"topic":"([^"]+)"/.exec(text)?.[1];
    if (kind === "res" || topic?.startsWith("host.")) {
      frames.push(`${topic ?? "answer"}, saved: ${saved()?.maxPermissionCeiling}`);
    }
    return Reflect.apply(write, this, args);
  });
  const updated = await call(ipc, "host.config.update", { patch: { maxPermissionCeiling: "supervised" } });
  noted.mock.restore();
  assert.equal(updated.maxPermissionCeiling, "supervised");
  assert.deepEqual(frames.slice(0, 4), [
    "host.inbox, saved: supervised", // the revocation in the journal
    "host.inbox, saved: supervised", // the update itself
    "host.config.changed, saved: supervised",
    "answer, saved: supervised",
  ]);

  const [revoked] = await approvals();
  assert.equal(revoked.approvalId, waiting.approvalId);
  assert.equal(revoked.decision, "revoked");
  assert.match(JSON.stringify(revoked), /Permission ceiling lowered to supervised/);
  // The session of the first project was lowered too: one that is still "auto" may not start a turn any more.
  const next = { sessionId: sessions[0], prompt: "Hello", awaitCompletion: true };
  assert.equal((await call(ipc, "harness.turn.send", next, projects[0])).outcome, "completed");
});

test("host.config: a WebSocket client may lower the ceiling, and a refused change is neither saved nor broadcast", async t => {
  const { ipc, ws, call, code, saved } = await settingsHost(t);
  const events: { seq?: number; payload: HostConfig }[] = [];
  ws.onAnyEvent(ev => {
    if (ev.topic === "host.config.changed") events.push(ev as { seq?: number; payload: HostConfig });
  });
  const { streamId, config } = await call(ws, "host.config.subscribe");
  assert.equal(config.meta.revision, (await call(ipc, "host.config.get")).meta.revision);

  await call(ipc, "host.config.update", { patch: { maxPermissionCeiling: "auto" } });
  const before = saved();
  const grant = { envRefs: ["SOME_KEY"], executableDigest: null, grantedAt: new Date().toISOString() };
  for (const [client, params, expected] of [
    [ws, { patch: { maxPermissionCeiling: "full" } }, "UNAUTHORIZED"],
    // The patch may also be sent flat; saying that one is trusted does not help.
    [ws, { maxPermissionCeiling: "full", trustedLocal: true }, "UNAUTHORIZED"],
    [ws, { patch: { profileCredentialGrants: { [AGENT]: grant } } }, "UNAUTHORIZED"],
    [ipc, { patch: { defaultPermissionMode: "full" } }, "INVALID_REQUEST"],
    [ipc, { patch: { languages: { ui: "en" } }, expectedRevision: 0 }, "CONFIG_CONFLICT"],
  ] as const) {
    assert.equal(await code(client, "host.config.update", params), expected, JSON.stringify(params));
  }
  assert.deepEqual(saved(), before);

  const lowered = await call(ws, "host.config.update", { maxPermissionCeiling: "supervised" });
  assert.equal(lowered.maxPermissionCeiling, "supervised");
  await call(ws, "host.config.migrateLocalStorage", { uiLang: "ru" });
  assert.equal((await call(ws, "host.config.migrateLocalStorage", { uiLang: "en" })).migrated, false);
  assert.deepEqual(
    events.map(ev => [ev.seq, ev.payload.maxPermissionCeiling, ev.payload.languages.ui]),
    [
      [1, "auto", config.languages.ui],
      [2, "supervised", config.languages.ui],
      [3, "supervised", "ru"],
    ],
  );

  // Unlike the subscriptions of a project, this one ends only by `streamId`.
  assert.deepEqual(await call(ws, "host.config.unsubscribe", { subscriptionId: streamId }), { unsubscribed: false });
  assert.deepEqual(await call(ws, "host.config.unsubscribe", { streamId }), { unsubscribed: true });
  await call(ws, "host.config.update", { patch: { languages: { ui: "en" } } });
  assert.equal(events.length, 3);
});

test("keychain.*: WebSocket is refused first; a change drops what is known about the profiles, then the status is built", async t => {
  const { ipc, ws, calls, keychain, call, code, register } = await settingsHost(t);
  await register(AGENT, ["SETTINGS_KEY"]);
  await register(OTHER_AGENT, ["OTHER_KEY"]);
  for (const profileId of [AGENT, OTHER_AGENT]) await call(ipc, "harness.models.list", { profileId });
  const cached = async () => Object.keys((await call(ipc, "harness.models.list")).byProfile).sort();
  assert.deepEqual(await cached(), [OTHER_AGENT, AGENT]);

  const { invalidateProfile: dropHealth } = ModelHealthStore.prototype;
  t.mock.method(ModelHealthStore.prototype, "invalidateProfile", function (this: ModelHealthStore, id: string) {
    calls.push("health " + id);
    dropHealth.call(this, id);
  });
  const { invalidateProfile: dropDiagnostics } = HarnessDiagnosticsStore.prototype;
  t.mock.method(
    HarnessDiagnosticsStore.prototype,
    "invalidateProfile",
    function (this: HarnessDiagnosticsStore, id: string, reason: string) {
      calls.push(`diagnostics ${id}: ${reason}`);
      dropDiagnostics.call(this, id, reason);
    },
  );

  calls.length = 0;
  for (const method of ["keychain.setLocal", "keychain.deleteLocal"]) {
    for (const params of [{ envRef: "SETTINGS_KEY", value: SECRET }, { envRef: "not a name", value: "" }, {}]) {
      assert.equal(await code(ws, method, params), "UNAUTHORIZED", method);
    }
  }
  assert.equal(await code(ipc, "keychain.setLocal", { envRef: "not a name", value: SECRET }), "INVALID_REQUEST");
  assert.equal(await code(ipc, "keychain.setLocal", { envRef: "SETTINGS_KEY", value: " " }), "INVALID_REQUEST");
  assert.equal(await code(ipc, "keychain.setLocal", { envRef: "SETTINGS_KEY", value: 5 }), "INVALID_REQUEST");
  assert.equal(await code(ipc, "keychain.deleteLocal", { envRef: "not a name" }), "INVALID_REQUEST");
  assert.deepEqual(calls, [], "a refused request does not reach the keychain");

  const after = ["health " + AGENT, `diagnostics ${AGENT}: Credential SETTINGS_KEY changed`, "probe", "listRefs"];
  const set = await call(ipc, "keychain.setLocal", { envRef: "SETTINGS_KEY", value: SECRET });
  assert.deepEqual(calls, ["set SETTINGS_KEY", ...after]);
  assert.deepEqual(await cached(), [OTHER_AGENT]);
  const status = (of: RpcResult) => of.status.refs.find((r: { envRef: string }) => r.envRef === "SETTINGS_KEY");
  assert.deepEqual(status(set), {
    envRef: "SETTINGS_KEY",
    inKeychain: true,
    inEnv: false,
    activeSource: "keychain",
    assignedProfiles: [AGENT],
  });
  assert.equal(keychain.get("SETTINGS_KEY"), SECRET);

  calls.length = 0;
  const deleted = await call(ipc, "keychain.deleteLocal", { envRef: "SETTINGS_KEY" });
  assert.deepEqual(calls, ["delete SETTINGS_KEY", ...after]);
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.fallbackWarning, null);
  assert.equal(status(deleted).activeSource, "none");

  // A write that fails changes nothing else.
  keychain.setAvailable(false);
  calls.length = 0;
  assert.equal(await code(ipc, "keychain.setLocal", { envRef: "SETTINGS_KEY", value: SECRET }), "KEYCHAIN_UNAVAILABLE");
  assert.deepEqual(calls, ["set SETTINGS_KEY"]);
});

test("keychain.setLocal: the secret is in no answer, error, event, log or file", async t => {
  const { hostDir, ipc, ws, keychain, call, register } = await settingsHost(t);
  const seen: string[] = [];
  for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write;
    t.mock.method(stream, "write", function (this: typeof stream, ...args: unknown[]) {
      seen.push(String(args[0]));
      return Reflect.apply(write, this, args);
    });
  }
  for (const client of [ipc, ws]) {
    client.onAnyEvent(ev => seen.push(JSON.stringify(ev)));
    await call(client, "host.config.subscribe");
    await call(client, "host.inbox.subscribe");
  }
  await register(AGENT, ["SETTINGS_KEY"]);
  const send = async (client: HostClient, method: string, params: object = {}) => {
    const outcome = await call(client, method, params).then(
      result => ({ result }),
      (err: ServiceError) => ({ failure: err.failure }),
    );
    seen.push(JSON.stringify(outcome));
    return "failure" in outcome ? outcome.failure.code : "ok";
  };
  const secret = { envRef: "SETTINGS_KEY", value: SECRET };
  assert.equal(await send(ws, "keychain.setLocal", secret), "UNAUTHORIZED");
  assert.equal(await send(ipc, "keychain.setLocal", { ...secret, envRef: "not a name" }), "INVALID_REQUEST");
  assert.equal(await send(ipc, "keychain.setLocal", { ...secret, value: [SECRET] }), "INVALID_REQUEST");
  assert.equal(await send(ipc, "keychain.setLocal", secret), "ok");
  for (const client of [ipc, ws]) {
    assert.equal(await send(client, "keychain.status"), "ok");
    assert.equal(await send(client, "harness.diagnostics.list"), "ok");
    assert.equal(await send(client, "host.config.update", { patch: { languages: { ui: "ru" } } }), "ok");
  }
  keychain.setAvailable(false);
  assert.equal(await send(ipc, "keychain.setLocal", secret), "KEYCHAIN_UNAVAILABLE");
  keychain.setAvailable(true);
  assert.equal(await send(ipc, "keychain.deleteLocal", secret), "ok");

  assert.ok(
    seen.some(text => text.includes("host.config.changed")),
    "the events are seen",
  );
  for (const text of seen) assert.ok(!text.includes(SECRET), text);
  for (const entry of fs.readdirSync(hostDir, { withFileTypes: true, recursive: true })) {
    // SQLite keeps its lock file open exclusively.
    if (!entry.isFile() || entry.name.startsWith("host.lock")) continue;
    assert.ok(!fs.readFileSync(path.join(entry.parentPath, entry.name)).includes(SECRET), entry.name);
  }
});
