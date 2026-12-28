// @story US-113, US-125
// The params of `host.config.*`, `keychain.*`, `harness.catalog.list`, `harness.profile.*`, `harness.diagnostics.list`,
// `harness.conformance.run`, `harness.live.probe` and `harness.models.*` (R3, #63): what the window, the CLI, the desktop
// app and older windows send, and odd input. A row is one request and its outcome, "ok" or the failure code.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { HostClient } from "../apps/server/src/index.ts";
import type { HostConfig, ServiceError } from "../packages/contracts/src/index.ts";
import { InMemoryKeychainBackend } from "../packages/harness/src/index.ts";
import { rpcHost, type Row, type TestContext } from "./rpc-fixture.ts";

const KEY = "PARAMS_KEY";

/** A host that finds no agent of this computer, with a client for each transport. */
async function fixture(t: TestContext) {
  const keychain = new InMemoryKeychainBackend();
  const host = await rpcHost(
    t,
    () => {},
    { env: { PATH: "" }, homeDir: path.join(import.meta.dirname, "no-home") },
    { keychain },
  );
  const { client: ws } = await HostClient.connect({ hostDir: path.join(host.base, "host"), transport: "ws" });
  t.after(() => ws.close());
  const overWs = (method: string, params: unknown) =>
    ws.requestByName<unknown>(method, params as Record<string, unknown>).then(
      () => "ok",
      (err: ServiceError) => err.failure.code,
    );
  const { config, configSubs } = host.server as unknown as {
    config: { config: HostConfig };
    configSubs: Map<string, unknown>;
  };
  return { ...host, keychain, ws, overWs, config, configSubs };
}

/** What a client may send to a method without params. */
const noParams: Row[] = [
  ["no params (web, CLI)", undefined, undefined, "ok"],
  ["null params", null, undefined, "ok"],
  ["empty params (CLI)", {}, undefined, "ok"],
  ["unknown fields", { projectId: 5, requestId: {}, later: true }, undefined, "ok"],
  ["a project in meta", {}, { projectId: "closed" }, "ok"],
  ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
  ["params that are an array", [], undefined, "INVALID_REQUEST"],
];

test("methods without params", async t => {
  const { check, configSubs } = await fixture(t);
  for (const method of ["host.config.get", "keychain.status", "harness.catalog.list", "harness.diagnostics.list"]) {
    await check(method, noParams);
  }
  await check("host.config.subscribe", noParams);
  assert.equal(configSubs.size, 5, "a refused client leaves no listener");
  await check("host.config.unsubscribe", [
    ["no stream", {}, undefined, "ok"],
    ["no params", undefined, undefined, "ok"],
    ["null stream", { streamId: null }, undefined, "ok"],
    ["another stream", { streamId: "none" }, undefined, "ok"],
    ["a stream that is not a text", { streamId: 5 }, undefined, "INVALID_REQUEST"],
    ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
  ]);
});

test("host.config.update: a patch, or its fields beside each other, and what it does with odd ones", async t => {
  const { check, send, config } = await fixture(t);
  const grant = {
    envRefs: [KEY],
    executableDigest: null,
    argumentsDigest: null,
    grantedAt: "2026-12-26T00:00:00.000Z",
  };
  await check("host.config.update", [
    ["web, desktop", { patch: { languages: { ui: "ru" } }, expectedRevision: 0 }, undefined, "ok"],
    ["CLI", { patch: { maxPermissionCeiling: "auto" } }, undefined, "ok"],
    [
      "web, a model",
      { patch: { profileModelDefaults: { kimi: { defaultModel: null, enabled: true } } } },
      undefined,
      "ok",
    ],
    ["desktop, keys", { patch: { profileCredentialGrants: { "acp:x": grant } } }, undefined, "ok"],
    [
      "an older desktop, keys",
      { patch: { profileCredentialGrants: { "acp:x": { grantedAt: "x" } } } },
      undefined,
      "ok",
    ],
    ["flat", { reviewerHarness: "codex" }, undefined, "ok"],
    ["flat, a model", { reviewerModelPin: "m1", expectedRevision: null }, undefined, "ok"],
    ["flat, null patch", { patch: null, reviewerModelPin: "m2" }, undefined, "INVALID_REQUEST"],
    ["no fields", {}, undefined, "ok"],
    ["unknown fields", { patch: { later: 1, meta: { revision: 99 } }, later: 1 }, undefined, "ok"],
    [
      "null fields",
      { patch: { languages: null, maxPermissionCeiling: null, defaultPermissionMode: null } },
      undefined,
      "ok",
    ],
    ["no revision", { patch: {}, expectedRevision: null }, undefined, "ok"],
    ["a revision that is a text", { patch: {}, expectedRevision: "0" }, undefined, "INVALID_REQUEST"],
    ["a revision in a list", { patch: {}, expectedRevision: [0] }, undefined, "INVALID_REQUEST"],
    ["a revision that is a boolean", { patch: {}, expectedRevision: false }, undefined, "INVALID_REQUEST"],
    ["flat, a revision that is a text", { reviewerModelPin: "m2", expectedRevision: "" }, undefined, "INVALID_REQUEST"],
    ["another revision", { patch: { reviewerHarness: 5 }, expectedRevision: 99 }, undefined, "CONFIG_CONFLICT"],
    [
      "full as the default",
      { patch: { defaultPermissionMode: "full", reviewerHarness: 5 } },
      undefined,
      "INVALID_REQUEST",
    ],
    ["a mode", { patch: { defaultPermissionMode: "Auto" } }, undefined, "INVALID_REQUEST"],
    ["a ceiling", { patch: { maxPermissionCeiling: "Auto" } }, undefined, "INVALID_REQUEST"],
    ["a ceiling in a list", { patch: { maxPermissionCeiling: ["auto"] } }, undefined, "INVALID_REQUEST"],
    ["null reviewer", { patch: { reviewerHarness: null } }, undefined, "INVALID_REQUEST"],
    ["a language", { patch: { languages: { ui: "de" } } }, undefined, "INVALID_REQUEST"],
    ["a plan gate", { patch: { requirePlanGateForMutating: "false" } }, undefined, "INVALID_REQUEST"],
    [
      "keys",
      { patch: { profileCredentialGrants: { "acp:x": { ...grant, envRefs: ["A=1"] } } } },
      undefined,
      "INVALID_REQUEST",
    ],
    // `adept config set` sends whatever JSON the user types.
    ["CLI, a text", { patch: "x" }, undefined, "INVALID_REQUEST"],
    ["CLI, an empty text", { patch: "" }, undefined, "INVALID_REQUEST"],
    ["CLI, a number", { patch: 5 }, undefined, "INVALID_REQUEST"],
    ["CLI, a boolean", { patch: false }, undefined, "INVALID_REQUEST"],
    ["CLI, null", { patch: null }, undefined, "INVALID_REQUEST"],
    ["CLI, a list", { patch: [{ maxPermissionCeiling: "supervised" }] }, undefined, "INVALID_REQUEST"],
    ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
  ]);
  const { meta, ...rest } = await send("host.config.get", {});
  assert.deepEqual(meta, config.config.meta);
  assert.deepEqual(rest, {
    reviewerHarness: "codex",
    reviewerModelPin: "m1",
    defaultPermissionMode: "supervised",
    maxPermissionCeiling: "auto",
    requirePlanGateForMutating: true,
    allowFallbackToVerifiedModel: false,
    preferredHarness: "codex",
    profileModelDefaults: { kimi: { defaultModel: null, enabled: true } },
    profileCredentialGrants: {
      "acp:x": { envRefs: [], executableDigest: null, argumentsDigest: null, grantedAt: "x" },
    },
    languages: { ui: "ru", agent: "en", manuscript: "en" },
  });
  await check("host.config.update", [
    ["a lower ceiling", { patch: { maxPermissionCeiling: "supervised" } }, undefined, "ok"],
    ["a mode over the ceiling", { patch: { defaultPermissionMode: "auto" } }, undefined, "SANDBOX_DENIED"],
  ]);
});

test("host.config.update: a WebSocket client learns that it may not, whatever else is wrong with the request", async t => {
  const { overWs, config } = await fixture(t);
  const before = structuredClone(config.config);
  for (const patch of [
    { maxPermissionCeiling: "auto" },
    { maxPermissionCeiling: "full", reviewerHarness: 5, languages: "x", defaultPermissionMode: "Auto" },
    { profileCredentialGrants: null },
    { profileCredentialGrants: "x" },
    { profileCredentialGrants: { "acp:x": { envRefs: ["A=1"] } } },
  ]) {
    const label = JSON.stringify(patch);
    assert.equal(await overWs("host.config.update", { patch }), "UNAUTHORIZED", label);
    assert.equal(await overWs("host.config.update", patch), "UNAUTHORIZED", `flat ${label}`);
    // Only what is no request at all is refused before.
    assert.equal(await overWs("host.config.update", { patch, expectedRevision: "0" }), "INVALID_REQUEST", label);
    assert.equal(await overWs("host.config.update", { patch: [patch] }), "INVALID_REQUEST", label);
  }
  assert.deepEqual(config.config, before);
  assert.equal(await overWs("host.config.update", { patch: { maxPermissionCeiling: "supervised" } }), "ok");
});

test("host.config.migrateLocalStorage: an older window's settings, once; what it cannot use is left out", async t => {
  const { send, outcome, config } = await fixture(t);
  const clean = structuredClone(config.config);
  const en = { ui: "en", agent: "en", manuscript: "en" };
  const unchanged = { reviewerHarness: "kimi", reviewerModelPin: "pinned", languages: en };
  for (const [params, expected] of [
    [{ reviewerHarness: "codex" }, { ...unchanged, reviewerHarness: "codex" }],
    [
      { reviewerHarness: " codex ", reviewerModelPin: " m1 " },
      { ...unchanged, reviewerHarness: "codex", reviewerModelPin: "m1" },
    ],
    // The window sends null for an empty pin.
    [{ reviewerModelPin: null }, { ...unchanged, reviewerModelPin: null }],
    [{ reviewerModelPin: "" }, { ...unchanged, reviewerModelPin: null }],
    [{}, unchanged],
    [undefined, unchanged],
    [{ reviewerHarness: null, uiLang: null, languages: null, later: 1 }, unchanged],
    [{ reviewerHarness: " ", uiLang: "de", agentLang: "" }, unchanged],
    [
      { uiLang: "ru", agentLang: "ru", manuscriptLang: "ru" },
      { ...unchanged, languages: { ui: "ru", agent: "ru", manuscript: "ru" } },
    ],
    [{ languages: { ui: "ru", agent: "de", later: 1 } }, { ...unchanged, languages: { ...en, ui: "ru" } }],
    // `languages` counts more, also when it says nothing useful.
    [
      { uiLang: "ru", agentLang: "ru", languages: { ui: "de" } },
      { ...unchanged, languages: { ...en, agent: "ru" } },
    ],
    [{ reviewerHarness: "x".repeat(129) }, "INVALID_REQUEST"],
    [{ reviewerHarness: 5 }, "INVALID_REQUEST"],
    [{ reviewerModelPin: 5 }, "INVALID_REQUEST"],
    [{ uiLang: 5 }, "INVALID_REQUEST"],
    [{ languages: "ru" }, "INVALID_REQUEST"],
    [{ languages: { ui: ["ru"] } }, "INVALID_REQUEST"],
    ["x", "INVALID_REQUEST"],
  ] as [unknown, object | string][]) {
    const label = JSON.stringify(params);
    config.config = { ...structuredClone(clean), reviewerModelPin: "pinned" };
    if (typeof expected === "string") {
      assert.equal(await outcome("host.config.migrateLocalStorage", params), expected, label);
      assert.equal(config.config.meta.migratedFromLocalStorageAt, null, label);
      continue;
    }
    const first = await send("host.config.migrateLocalStorage", params);
    const { reviewerHarness, reviewerModelPin, languages } = first.config as HostConfig;
    assert.deepEqual([first.migrated, { reviewerHarness, reviewerModelPin, languages }], [true, expected], label);
    assert.equal((await send("host.config.migrateLocalStorage", { reviewerHarness: "qoder" })).migrated, false, label);
  }
});

test("keychain.setLocal and keychain.deleteLocal: a WebSocket client is refused first, then the name, then the value", async t => {
  const { check, overWs, keychain } = await fixture(t);
  for (const method of ["keychain.setLocal", "keychain.deleteLocal"]) {
    for (const params of [{ envRef: KEY, value: "v1" }, { envRef: 5, value: 5 }, {}, undefined, "x", []]) {
      assert.equal(await overWs(method, params), "UNAUTHORIZED", `${method} ${JSON.stringify(params)}`);
    }
  }
  await check("keychain.setLocal", [
    ["desktop, CLI", { envRef: KEY, value: " v1 " }, undefined, "ok"],
    ["unknown fields", { envRef: KEY, value: " v2 ", later: 1 }, undefined, "ok"],
    ["no name", { value: "v" }, undefined, "INVALID_REQUEST"],
    ["a name that is not a text", { envRef: 5, value: "v" }, undefined, "INVALID_REQUEST"],
    ["a name in a list", { envRef: [KEY], value: "v3" }, undefined, "INVALID_REQUEST"],
    ["no value", { envRef: KEY }, undefined, "INVALID_REQUEST"],
    ["a blank value", { envRef: KEY, value: " " }, undefined, "INVALID_REQUEST"],
    ["a value in a list", { envRef: KEY, value: ["v"] }, undefined, "INVALID_REQUEST"],
    ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
  ]);
  assert.equal(keychain.get(KEY), " v2 ");
  await check("keychain.deleteLocal", [
    ["no name", {}, undefined, "INVALID_REQUEST"],
    ["a name with a space", { envRef: "A B" }, undefined, "INVALID_REQUEST"],
    ["a name that is not there", { envRef: "NOT_THERE" }, undefined, "ok"],
    ["a name in a list", { envRef: [KEY] }, undefined, "INVALID_REQUEST"],
    ["desktop, CLI", { envRef: KEY }, undefined, "ok"],
  ]);
  assert.equal(keychain.get(KEY), null);
});

test("harness.profile.*: what the window, the CLI and the tests send, and odd input", async t => {
  const { check, send } = await fixture(t);
  const id = "acp:mine";
  const minimal = { id, name: "Mine", executable: "mine" };
  const fromWindow = { ...minimal, arguments: [], transport: "acp", builtin: false, envRefs: [], tier: "experimental" };
  await check("harness.profile.register", [
    ["web", { profile: fromWindow }, undefined, "ok"],
    ["CLI, the shortest one", { profile: minimal }, undefined, "ok"],
    ["flat", minimal, undefined, "ok"],
    ["flat, null profile", { ...minimal, profile: null }, undefined, "ok"],
    ["null lists", { profile: { ...minimal, arguments: null, envRefs: null, tier: null } }, undefined, "ok"],
    ["no profile", {}, undefined, "INVALID_REQUEST"],
    ["CLI, a text", { profile: "x" }, undefined, "INVALID_REQUEST"],
    ["CLI, a list", { profile: [minimal] }, undefined, "INVALID_REQUEST"],
    ["a name of a key", { profile: { ...minimal, envRefs: ["A=1"] } }, undefined, "INVALID_REQUEST"],
    ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
  ]);
  // Neither a field that a client may not set nor one that is unknown is kept.
  const claimed = { ...minimal, builtin: true, transport: "codex-app-server", env: { A: "1" }, setupUrl: 5 };
  const expected = { ...fromWindow, arguments: [] };
  assert.deepEqual(await send("harness.profile.register", { profile: claimed }), expected);

  await check("harness.profile.probe", [
    ["CLI, all", {}, undefined, "ok"],
    ["web", { checkVersion: false }, undefined, "ok"],
    ["CLI, one", { profileId: id }, undefined, "ok"],
    ["no filter", { profileId: "", checkVersion: null }, undefined, "ok"],
    ["null profile", { profileId: null }, undefined, "ok"],
    ["unknown profile", { profileId: "none" }, undefined, "HARNESS_UNAVAILABLE"],
    ["a profile in a list", { profileId: [id] }, undefined, "INVALID_REQUEST"],
    ["a profile that is a number", { profileId: 5 }, undefined, "INVALID_REQUEST"],
    ["checkVersion", { profileId: id, checkVersion: "no" }, undefined, "INVALID_REQUEST"],
    ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
  ]);
  await check("harness.profile.revokeGrant", [
    ["web", { profileId: id }, undefined, "ok"],
    ["no such agent", { profileId: "none" }, undefined, "ok"],
    ["no profile", {}, undefined, "INVALID_REQUEST"],
    ["a list", { profileId: [id] }, undefined, "INVALID_REQUEST"],
  ]);
  await check("harness.profile.remove", [
    ["built-in", { profileId: "codex" }, undefined, "INVALID_REQUEST"],
    ["empty", { profileId: "" }, undefined, "ok"],
    ["CLI, blank", { profileId: " " }, undefined, "ok"],
    ["no profile", {}, undefined, "INVALID_REQUEST"],
    ["null", { profileId: null }, undefined, "INVALID_REQUEST"],
    ["a number", { profileId: 5 }, undefined, "INVALID_REQUEST"],
    ["a list", { profileId: ["acp:other"] }, undefined, "INVALID_REQUEST"],
    ["params that are not an object", "x", undefined, "INVALID_REQUEST"],
    ["web, CLI", { profileId: id }, undefined, "ok"],
  ]);
  assert.equal(
    (await send("harness.catalog.list", {})).profiles.at(-1).builtin,
    true,
    "only the built-in ones are left",
  );
});

test("harness.conformance.run, harness.live.probe and harness.models.*: the params", async t => {
  const { check, projectId } = await fixture(t);
  await check("harness.conformance.run", [
    ["CLI, unknown profile", { profileId: "none" }, undefined, "HARNESS_UNAVAILABLE"],
    ["CLI, blank", { profileId: " " }, undefined, "HARNESS_UNAVAILABLE"],
    ["empty", { profileId: "" }, undefined, "HARNESS_UNAVAILABLE"],
    [
      "null fields",
      { profileId: "none", timeoutMs: null, useProfileExecutable: null },
      undefined,
      "HARNESS_UNAVAILABLE",
    ],
    ["no profile", {}, undefined, "INVALID_REQUEST"],
    ["a profile in a list", { profileId: ["none"] }, undefined, "INVALID_REQUEST"],
    ["timeoutMs", { profileId: "none", timeoutMs: "5000" }, undefined, "INVALID_REQUEST"],
    ["useProfileExecutable", { profileId: "none", useProfileExecutable: 1 }, undefined, "INVALID_REQUEST"],
  ]);
  const open = { projectId };
  await check("harness.live.probe", [
    // Built in, but not installed here.
    ["web", { profileId: "codex" }, open, "HARNESS_UNAVAILABLE"],
    ["project in params", { profileId: "codex", projectId, model: null }, undefined, "HARNESS_UNAVAILABLE"],
    ["unknown profile", { profileId: "none" }, open, "HARNESS_UNAVAILABLE"],
    ["empty", { profileId: "" }, open, "HARNESS_UNAVAILABLE"],
    ["project is not open", { profileId: "codex" }, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
    ["no project", { profileId: "codex" }, undefined, "INVALID_REQUEST"],
    ["unknown profile, project is not open", { profileId: "none" }, { projectId: "closed" }, "PROJECT_NOT_OPEN"],
    ["unknown profile, no project", { profileId: "none" }, undefined, "INVALID_REQUEST"],
    ["no profile", {}, open, "INVALID_REQUEST"],
    ["a profile in a list", { profileId: ["none"] }, open, "INVALID_REQUEST"],
    ["model", { profileId: "none", model: 5 }, open, "INVALID_REQUEST"],
  ]);
  await check("harness.models.list", [
    ["web", { profileId: "codex", refresh: false }, open, "ok"],
    ["web, no project", { profileId: "codex", refresh: true }, undefined, "ok"],
    ["a project that is not open", { profileId: "codex" }, { projectId: "closed" }, "ok"],
    ["all", {}, undefined, "ok"],
    ["no filter", { profileId: "" }, undefined, "ok"],
    ["null fields", { profileId: null, refresh: null, timeoutMs: null }, undefined, "ok"],
    ["a time limit", { profileId: "codex", refresh: true, timeoutMs: 250 }, undefined, "ok"],
    ["unknown profile", { profileId: "none" }, undefined, "HARNESS_UNAVAILABLE"],
    ["a profile that is a number", { profileId: 5 }, undefined, "INVALID_REQUEST"],
    ["a profile in a list", { profileId: ["codex"] }, undefined, "INVALID_REQUEST"],
    ["refresh", { profileId: "codex", refresh: 1 }, undefined, "INVALID_REQUEST"],
    ["timeoutMs", { profileId: "codex", timeoutMs: "250" }, undefined, "INVALID_REQUEST"],
  ]);
  await check("harness.models.resetHealth", [
    ["web", { profileId: "codex" }, undefined, "ok"],
    ["unknown profile", { profileId: "none" }, undefined, "ok"],
    ["blank", { profileId: " " }, undefined, "ok"],
    ["empty", { profileId: "" }, undefined, "INVALID_REQUEST"],
    ["no profile", {}, undefined, "INVALID_REQUEST"],
    ["a number", { profileId: 5 }, undefined, "INVALID_REQUEST"],
    ["a list", { profileId: ["codex"] }, undefined, "INVALID_REQUEST"],
  ]);
});

test("a secret in the wrong field or of the wrong type is not repeated in the answer", async t => {
  const { send, outcome, ws, keychain } = await fixture(t);
  const secret = "sk-params-4d2f8a61";
  const profile = { id: "acp:mine", name: "Mine", executable: "mine" };
  const grant = { envRefs: [KEY], executableDigest: null, argumentsDigest: null, grantedAt: "x" };
  const grants = (value: unknown) => ({ patch: { profileCredentialGrants: value } });
  const requests: [method: string, params: unknown][] = [
    ["keychain.setLocal", secret],
    ["keychain.setLocal", [secret]],
    ["keychain.setLocal", { envRef: secret, value: secret }],
    ["keychain.setLocal", { envRef: [secret], value: "x" }],
    ["keychain.setLocal", { envRef: { [secret]: secret }, value: "x" }],
    ["keychain.setLocal", { envRef: KEY, value: [secret] }],
    ["keychain.setLocal", { envRef: KEY, value: { [secret]: secret } }],
    ["keychain.setLocal", { envRef: KEY, secret, [secret]: secret }],
    ["keychain.setLocal", { [KEY]: secret }],
    ["keychain.deleteLocal", { envRef: secret, value: secret }],
    ["keychain.deleteLocal", { envRef: [secret] }],
    ["harness.profile.register", secret],
    ["harness.profile.register", { profile: secret }],
    ["harness.profile.register", { profile: { ...profile, id: secret } }],
    ["harness.profile.register", { profile: { ...profile, tier: secret } }],
    ["harness.profile.register", { profile: { ...profile, nativeBinary: [secret] } }],
    ["harness.profile.register", { profile: { ...profile, envRefs: secret } }],
    ["harness.profile.register", { profile: { ...profile, envRefs: [`${KEY}=${secret}`] } }],
    ["harness.profile.register", { profile: { ...profile, envRefs: { [KEY]: secret } } }],
    ["harness.profile.register", { profile: { ...profile, envRefs: [{ [secret]: secret }] } }],
    ["host.config.update", { patch: { reviewerHarness: { [secret]: secret } } }],
    ["host.config.update", { patch: { defaultPermissionMode: secret } }],
    ["host.config.update", { patch: { languages: { ui: secret } } }],
    ["host.config.update", { patch: { profileModelDefaults: { [secret]: secret } } }],
    ["host.config.update", { patch: secret }],
    ["host.config.update", { patch: [secret, { [secret]: secret }] }],
    ["host.config.update", { patch: {}, expectedRevision: secret }],
    ["host.config.update", { patch: {}, expectedRevision: { [secret]: secret } }],
    ["host.config.update", { [secret]: secret, expectedRevision: secret }],
    ["host.config.update", grants(secret)],
    ["host.config.update", grants({ [KEY]: secret })],
    ["host.config.update", grants({ [secret]: { ...grant, envRefs: 5 } })],
    ["host.config.update", grants({ "acp:mine": { ...grant, envRefs: [`${KEY}=${secret}`] } })],
    ["host.config.update", grants({ "acp:mine": { ...grant, envRefs: { [KEY]: secret } } })],
    ["host.config.update", grants({ "acp:mine": { ...grant, executableDigest: secret } })],
    ["host.config.migrateLocalStorage", { reviewerHarness: secret.repeat(20) }],
  ];
  for (const [method, params] of requests) {
    for (const [transport, answer] of [
      ["ipc", send(method, params)],
      ["ws", ws.requestByName<unknown>(method, params as Record<string, unknown>)],
    ] as const) {
      const label = `${method} ${JSON.stringify(params)} over ${transport}`;
      await assert.rejects(answer, (err: ServiceError) => {
        assert.ok(!JSON.stringify(err.failure).includes("4d2f8a61"), `${label}: ${JSON.stringify(err.failure)}`);
        return true;
      });
    }
  }
  assert.deepEqual(keychain.listRefs(), []);
  // An unknown field is dropped, so the value of a variable beside its name goes nowhere.
  const env = { env: { [KEY]: secret } };
  assert.ok(
    !JSON.stringify(await send("harness.profile.register", { profile: { ...profile, ...env } })).includes(secret),
  );
  assert.ok(!JSON.stringify(await send("host.config.update", { patch: env })).includes(secret));
  assert.equal(await outcome("keychain.setLocal", { envRef: KEY, value: secret }), "ok");
});
