import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { createAgentCommands } from "../apps/web/src/lib/agentCommands.ts";
import { createDispatcher } from "../apps/web/src/lib/dispatcher.ts";
import { HostStateOrder } from "../apps/web/src/lib/hostState.ts";
import { useAgents } from "../apps/web/src/store/agents.ts";
import { openProjectId } from "../apps/web/src/store/projectData.ts";
import { data, fakeHost, openTwoProjects, settled, text } from "./web-command-fixture.ts";

// The agents, the settings and the keys of the host, without React (R4, #64).

const agents = () => useAgents.getState();
const config = (revision: number, more: object = {}) =>
  ({ reviewerHarness: "codex", meta: { revision }, ...more }) as never;

beforeEach(() => {
  openTwoProjects();
  useAgents.setState(useAgents.getInitialState(), true);
});
afterEach(() => void Reflect.deleteProperty(globalThis, "window"));

function theWindow() {
  const host = fakeHost();
  const hostOrder = new HostStateOrder();
  const taken: unknown[] = [];
  const dispatcher = createDispatcher({
    client: () => host.client,
    openProject: openProjectId,
    t: text,
    showError: (message, projectId) => void host.errors.push([message, projectId]),
  });
  const commands = createAgentCommands({
    ...dispatcher,
    client: () => host.client,
    t: text,
    hostOrder,
    configChanged: cfg => void taken.push(cfg.meta.revision),
  });
  return { host, hostOrder, taken, commands };
}

/** What the page has of the desktop app and of the storage of the browser. */
function page(adeptDesktop: object, saved: Record<string, string> = {}) {
  const localStorage = {
    getItem: (key: string) => saved[key] ?? null,
    removeItem: (key: string) => void delete saved[key],
  };
  Object.assign(globalThis, { window: { adeptDesktop, localStorage } });
  return saved;
}

test("older settings do not replace newer ones, also not in the composer", () => {
  const { commands, taken, hostOrder } = theWindow();
  commands.applyConfig(config(2, { reviewerModelPin: "k2" }));
  commands.applyConfig(config(1, { reviewerHarness: "kimi" }));
  assert.deepEqual([taken, agents().reviewerHarness, agents().reviewerModelPin], [[2], "codex", "k2"]);
  const { connection } = hostOrder;
  hostOrder.connectionLost();
  commands.applyConfig(config(3), connection);
  assert.deepEqual(taken, [2]);
  commands.applyConfig(config(1, { reviewerHarness: null }));
  assert.deepEqual([taken, agents().reviewerHarness, agents().reviewerModelPin], [[2, 1], "codex", ""]);
});

test("a change of the settings names the revision that the user saw, and rejects if the host refuses it", async () => {
  const { host, commands } = theWindow();
  const first = commands.updateConfig({ reviewerHarness: "kimi" } as never);
  const { params, ok } = await host.next("host.config.update");
  assert.deepEqual(params, { patch: { reviewerHarness: "kimi" } });
  ok(config(4));
  await first;
  const second = commands.updateConfig({ reviewerHarness: "codex" } as never);
  const refused = await host.next("host.config.update");
  assert.equal(refused.params.expectedRevision, 4);
  refused.fail(new Error("changed meanwhile"));
  await assert.rejects(second, /changed meanwhile/);
  assert.deepEqual(host.errors, []);
});

test("a change waits for the one before, also if that is refused", async () => {
  const { host, commands } = theWindow();
  commands.applyConfig(config(1));
  const pins = ["k", "k2", "k2.5"].map(reviewerModelPin => commands.updateConfig({ reviewerModelPin } as never));
  const first = await host.next("host.config.update");
  await settled();
  assert.equal(host.sent.length, 0, "the others wait");
  first.ok(config(2));
  const second = await host.next("host.config.update");
  assert.deepEqual(second.params, { patch: { reviewerModelPin: "k2" }, expectedRevision: 2 });
  second.fail(new Error("disk full"));
  await assert.rejects(pins[1], /disk full/);
  const third = await host.next("host.config.update");
  assert.deepEqual(third.params, { patch: { reviewerModelPin: "k2.5" }, expectedRevision: 2 });
  third.ok(config(3, { reviewerModelPin: "k2.5" }));
  await Promise.all([pins[0], pins[2]]);
  assert.equal(agents().reviewerModelPin, "k2.5");
});

test("what the user goes on typing is not set back by the answer to an earlier letter", async () => {
  const { host, commands } = theWindow();
  commands.applyConfig(config(1, { reviewerModelPin: null }));
  const type = (reviewerModelPin: string) => {
    useAgents.setState({ reviewerModelPin });
    return commands.updateConfig({ reviewerModelPin } as never);
  };
  const typed = [type("k"), type("k2")];
  (await host.next("host.config.update")).ok(config(2, { reviewerModelPin: "k" }));
  await typed[0];
  assert.deepEqual([agents().reviewerModelPin, agents().hostConfig?.reviewerModelPin], ["k2", "k"]);
  // The host tells every window, this one too, and the event may come before the answer.
  commands.applyConfig(config(2, { reviewerModelPin: "k", reviewerHarness: "kimi" }));
  assert.deepEqual([agents().reviewerModelPin, agents().reviewerHarness], ["k2", "kimi"]);
  (await host.next("host.config.update")).ok(config(3, { reviewerModelPin: "k2" }));
  await typed[1];
  assert.equal(agents().reviewerModelPin, "k2");
  commands.applyConfig(config(4, { reviewerModelPin: "of another window" }));
  assert.equal(agents().reviewerModelPin, "of another window");

  const refused = type("k3");
  (await host.next("host.config.update")).fail(new Error("disk full"));
  await assert.rejects(refused, /disk full/);
  commands.applyConfig(config(5, { reviewerModelPin: "k4" }));
  assert.equal(agents().reviewerModelPin, "k4", "a change that was refused waits no more");
});

test("the reviewer that an older window saved goes to the host once", async () => {
  const { host, hostOrder, commands } = theWindow();
  const saved = page({}, { "adept.reviewerHarness": "codex", "adept.reviewerModelPin": "" });
  const done = commands.takeFirstSettings(host.client, { config: config(1) }, hostOrder.connection);
  const { params, ok } = await host.next("host.config.migrateLocalStorage");
  assert.deepEqual(params, { reviewerHarness: "codex", reviewerModelPin: null });
  ok({ config: config(2) });
  await done;
  assert.deepEqual([agents().reviewerHarness, saved], ["codex", {}]);

  const migrated = { config: { meta: { revision: 3, migratedFromLocalStorageAt: "then" } } as never };
  page({}, { "adept.reviewerHarness": "codex" });
  const configProblem = { reason: "broken" } as never;
  await commands.takeFirstSettings(host.client, { ...migrated, configProblem }, hostOrder.connection);
  assert.deepEqual([host.sent.length, agents().hostConfigProblem], [0, configProblem]);
});

test("without settings of the host the reviewer is an agent that there is", async () => {
  const { host, commands } = theWindow();
  const reviewer = async (...ids: string[]) => {
    useAgents.setState({ harnesses: ids.map(id => ({ id })) as never });
    await commands.takeFirstSettings(host.client, null, 0);
    return agents().reviewerHarness;
  };
  assert.deepEqual([await reviewer("codex"), await reviewer("codex", "kimi")], ["kimi", "kimi"]);
  assert.equal(await reviewer("codex", "other"), "other");
});

test("models that cannot be read leave the last ones, with the reason", async () => {
  const { host, commands } = theWindow();
  useAgents.setState({ harnesses: [{ id: "codex", name: "Codex" }] as never });
  commands.loadModels("codex");
  assert.equal(agents().loadingProfileId, "codex");
  (await host.next("harness.models.list")).fail(new Error("no answer"));
  await settled();
  const { models, status, message } = agents().modelsByProfile.codex;
  assert.deepEqual([models[0].label, status, message], ["Codex Default", "timeout", "no answer"]);
  assert.deepEqual([host.errors, agents().loadingProfileId], [[], null]);

  commands.loadModels("codex", true);
  const { params, ok } = await host.next("harness.models.list");
  assert.deepEqual(params, { profileId: "codex", refresh: true });
  ok({ profileId: "codex", models: [{ id: "m" }], status: "ok" });
  await settled();
  commands.loadModels("codex");
  commands.loadModels("kimi");
  (await host.next("harness.models.list")).fail(new Error("no answer"));
  await settled();
  assert.deepEqual([agents().modelsByProfile.codex.models[0].id, agents().loadingProfileId], ["m", "kimi"]);
});

test("a check of an agent is newer than a list that was asked for before it ended", async () => {
  const { host, commands } = theWindow();
  useAgents.setState({ conformanceErrorByProfile: { codex: "old", kimi: "other" } });
  const list = commands.loadDiagnostics(host.client);
  const asked = await host.next("harness.diagnostics.list");
  commands.runConformance("codex");
  assert.deepEqual([agents().runningDiagnosticId, agents().conformanceErrorByProfile], ["codex", { kimi: "other" }]);
  (await host.next("harness.conformance.run")).ok({ diagnostic: { of: "now" } });
  await settled();
  asked.ok({ diagnostics: { codex: { of: "before" }, kimi: { of: "before" } } });
  await list;
  assert.deepEqual(agents().diagnosticsByProfile, { codex: { of: "now" }, kimi: { of: "before" } });
  assert.equal(agents().runningDiagnosticId, null);

  commands.runConformance("codex");
  (await host.next("harness.conformance.run")).fail(new Error("broken"));
  await settled();
  assert.deepEqual([agents().conformanceErrorByProfile.codex, host.errors], ["broken", [["broken", undefined]]]);
});

test("a check that ends does not hide the one that has begun after it", async () => {
  const { host, commands } = theWindow();
  commands.runConformance("codex");
  commands.runLiveProbe("kimi");
  (await host.next("harness.conformance.run")).ok({ diagnostic: {} });
  await settled();
  assert.equal(agents().runningDiagnosticId, "kimi");
  (await host.next("harness.live.probe")).ok({});
  await settled();
  assert.equal(agents().runningDiagnosticId, null);
});

test("an older list of the agents does not replace a newer one", async () => {
  const { host, commands } = theWindow();
  const lists = [commands.loadAgents(host.client), commands.loadAgents(host.client)];
  const [older, newer] = host.sent;
  newer.ok({ profiles: [{ id: "new" }] });
  await settled();
  older.ok({ profiles: [{ id: "old" }] });
  await Promise.all(lists);
  assert.deepEqual(agents().harnesses, [{ id: "new" }]);
});

test("after the health of the models is reset, they are read anew", async () => {
  const { host, commands } = theWindow();
  commands.resetModelHealth("codex");
  (await host.next("harness.models.resetHealth")).ok({});
  assert.deepEqual((await host.next("harness.models.list")).params, { profileId: "codex", refresh: true });
});

test("a live probe belongs to the project where it began, and one without an answer is read from the list", async () => {
  const { host, commands } = theWindow();
  commands.runLiveProbe("codex");
  data().openProject("B");
  const { meta, fail } = await host.next("harness.live.probe");
  assert.equal(meta.projectId, "A");
  fail(new Error("gone"));
  (await host.next("harness.diagnostics.list")).ok({ diagnostics: { codex: { of: "host" } } });
  await settled();
  assert.deepEqual([host.errors, agents().diagnosticsByProfile], [[["gone", "A"]], { codex: { of: "host" } }]);
});

test("after a key is saved or deleted, the agents are asked again, and an older answer about the keys is left out", async () => {
  const { host, commands } = theWindow();
  await assert.rejects(async () => {
    page({});
    await commands.setSecret("KEY", "x");
  }, /require Desktop IPC/);
  page({
    setSecret: async () => ({ status: { keys: "saved" } }),
    deleteSecret: async () => undefined,
  });
  const older = commands.loadKeychain(host.client);
  const asked = await host.next("keychain.status");
  await commands.setSecret("KEY", "x");
  asked.ok({ keys: "before" });
  await older;
  assert.deepEqual(agents().keychainStatus, { keys: "saved" });
  await host.next("harness.profile.probe");
  await host.next("harness.diagnostics.list");
  await commands.deleteSecret("KEY");
  (await host.next("keychain.status")).ok({ keys: "none" });
  await settled();
  assert.deepEqual(agents().keychainStatus, { keys: "none" });
});

test("an approval of keys comes back over the main process, for the connection where it was asked", async () => {
  const { hostOrder, commands, taken } = theWindow();
  commands.applyConfig(config(7));
  const patches: unknown[][] = [];
  const { promise, resolve } = Promise.withResolvers<unknown>();
  page({
    updateSecurityPolicy: (...args: unknown[]) => {
      patches.push(args);
      return promise;
    },
  });
  const done = commands.updateSecurityPolicy({ profileCredentialGrants: {} } as never);
  hostOrder.connectionLost();
  resolve(config(8));
  await done;
  assert.deepEqual([patches, taken], [[[{ profileCredentialGrants: {} }, 7]], [7]]);
});

test("the user's own agent is registered without keys, as an experimental one", async () => {
  const { host, commands } = theWindow();
  useAgents.setState({ editingAcpProfile: { id: "acp:x" } as never });
  const profile = { id: "acp:x", name: "X", executable: "x", arguments: ["--acp"] };
  const refused = commands.registerCustom(profile);
  (await host.next("harness.profile.register")).fail(new Error("no such file"));
  await assert.rejects(refused, /no such file/);
  assert.ok(agents().editingAcpProfile);
  const done = commands.registerCustom(profile);
  const { params, ok } = await host.next("harness.profile.register");
  assert.deepEqual(params.profile, { ...profile, transport: "acp", builtin: false, envRefs: [], tier: "experimental" });
  ok({});
  (await host.next("harness.catalog.list")).ok({ profiles: [profile] });
  await done;
  assert.deepEqual([agents().harnesses, agents().editingAcpProfile], [[profile], null]);
});

test("UX-07: an agent that the host could not start is known before a message is sent", async () => {
  const { host, commands } = theWindow();
  const check = async (...found: object[]) => {
    commands.probe();
    const { params, ok } = await host.next("harness.profile.probe");
    assert.deepEqual(params, { checkVersion: false }, "nothing is started");
    ok({ results: found });
    await settled();
    return Object.entries(agents().probeMap).map(([id, p]) => [id, p.cliStatus, p.canStart]);
  };
  const codex = { profileId: "codex", cliStatus: "found", effectiveTransport: "codex-app-server" };
  const noBridge = { profileId: "claude", cliStatus: "found", bridgeStatus: "missing", effectiveTransport: null };
  const gone = { profileId: "acp:gone", cliStatus: "missing", effectiveTransport: null };
  assert.deepEqual(await check(codex, noBridge, gone), [
    ["codex", "found", true],
    ["claude", "found", false],
    ["acp:gone", "missing", false],
  ]);
  // The user has installed it.
  assert.deepEqual(await check({ ...gone, cliStatus: "found", effectiveTransport: "acp" }), [
    ["acp:gone", "found", true],
  ]);

  commands.probe();
  (await host.next("harness.profile.probe")).fail(new Error("no answer"));
  await settled();
  assert.deepEqual([agents().probeMap["acp:gone"].canStart, host.errors], [true, []], "a failed check says nothing");
});
