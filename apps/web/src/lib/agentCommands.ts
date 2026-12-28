import type {
  HarnessDiagnosticRecord,
  HarnessProbeResult,
  HarnessProfile,
  HostConfig,
  HostConfigPatch,
  HostConfigProblem,
  KeychainStatus,
} from "../../../../packages/contracts/src/index.ts";
import type { Translate } from "../i18n/index.ts";
import type { HarnessProbeSummary } from "../components/SettingsView.tsx";
import { agentName, useAgents } from "../store/agents.ts";
import type { WsTransportClient } from "../transport/client.ts";
import { quiet, type Command, type Dispatcher, type HostCommand } from "./dispatcher.ts";
import { errorText } from "./errorText.ts";
import { AnswerOrder, type HostStateOrder } from "./hostState.ts";
import { logError } from "./logError.ts";
import { startError } from "./startError.ts";

type Client = Pick<WsTransportClient, "request">;

const { setState: setAgents } = useAgents;

const summaryOf = (r: HarnessProbeResult): HarnessProbeSummary => ({
  cliStatus: r.cliStatus,
  authStatus: r.authStatus,
  activeSource: r.activeSource,
  cliVersion: r.cliVersion ?? null,
  credentialGrant: r.credentialGrant,
  // The host refuses to start an agent without one.
  canStart: r.effectiveTransport !== null,
});

export type AgentCommands = ReturnType<typeof createAgentCommands>;

/** The agents, the settings and the keys of the host: to read them, and what the user does with them. */
export function createAgentCommands(
  to: Dispatcher & {
    client: () => Client | null;
    t: Translate;
    hostOrder: HostStateOrder;
    /** The composer takes the permission mode of the settings. */
    configChanged: (config: HostConfig) => void;
  },
) {
  const { dispatch, dispatchHost, hostOrder, t } = to;
  const answers = new AnswerOrder();

  /** The changes of the user that the host has not answered yet, for example of the letters that are typed. */
  const waiting = new Set<HostConfigPatch>();
  const isChanging = (key: keyof HostConfigPatch) => [...waiting].some(patch => key in patch);

  /** Unless newer settings are applied already. `connection`: the one they were asked for on, if a wait came after. */
  const applyConfig = (cfg: HostConfig, connection?: number) => {
    if (!hostOrder.takesConfig(cfg, connection)) return;
    setAgents({
      hostConfig: cfg,
      // What the user has chosen since then stays: its own answer comes later.
      ...(isChanging("reviewerModelPin") ? {} : { reviewerModelPin: cfg.reviewerModelPin ?? "" }),
      ...(cfg.reviewerHarness && !isChanging("reviewerHarness") ? { reviewerHarness: cfg.reviewerHarness } : {}),
    });
    to.configChanged(cfg);
  };

  const loadAgents = async (client: Client) => {
    const asked = answers.ask();
    const { profiles } = await client.request("harness.catalog.list");
    if (!answers.takes("agents", asked)) return;
    setAgents({ harnesses: profiles });
  };

  const loadKeychain = async (client: Client) => {
    const asked = answers.ask();
    const status = await client.request("keychain.status");
    if (answers.takes("keychain", asked)) setAgents({ keychainStatus: status });
  };
  /** After the user has saved or deleted a key. */
  const showKeychain = (status: KeychainStatus) => {
    answers.changed("keychain");
    setAgents({ keychainStatus: status });
  };

  const loadDiagnostics = async (client: Client) => {
    const asked = answers.ask();
    const { diagnostics } = await client.request("harness.diagnostics.list");
    setAgents(({ diagnosticsByProfile: shown }) => ({
      diagnosticsByProfile: Object.fromEntries(
        answers.merge("diagnostic", asked, Object.entries(shown), Object.entries(diagnostics)),
      ),
    }));
  };
  /** After a check of this agent has ended. */
  const showDiagnostic = (profileId: string, diagnostic: HarnessDiagnosticRecord) => {
    answers.changed(`diagnostic/${profileId}`);
    setAgents(({ diagnosticsByProfile: shown }) => ({
      diagnosticsByProfile: { ...shown, [profileId]: diagnostic },
    }));
  };
  const checkEnded = (profileId: string) =>
    setAgents(({ runningDiagnosticId: id }) => ({ runningDiagnosticId: id === profileId ? null : id }));

  const refreshKeychain = () => {
    const client = to.client();
    if (client) void loadKeychain(client).catch(err => logError("The keys were not read", err));
  };
  const refreshDiagnostics = () => {
    const client = to.client();
    if (client) void loadDiagnostics(client).catch(err => logError("The checks of the agents were not read", err));
  };

  const loadModels = (profileId: string, refresh = false) => {
    const load = async ({ send }: HostCommand) => {
      setAgents({ loadingProfileId: profileId });
      const res = await send("harness.models.list", { profileId, refresh });
      if ("profileId" in res)
        setAgents(({ modelsByProfile: shown }) => ({ modelsByProfile: { ...shown, [res.profileId]: res } }));
    };
    void dispatchHost(load, {
      error: err => {
        const msg = errorText(t, err);
        setAgents(({ modelsByProfile: shown }) => ({
          modelsByProfile: {
            ...shown,
            [profileId]: {
              ...(shown[profileId] ?? {
                profileId,
                models: [{ id: "", label: `${agentName(profileId)} Default`, isDefault: true }],
              }),
              status: "timeout",
              message: msg,
            },
          },
        }));
        return null;
      },
    }).finally(() => setAgents(({ loadingProfileId: id }) => ({ loadingProfileId: id === profileId ? null : id })));
  };

  /** Which agents are installed. Nothing is started. */
  const probe = () => {
    void dispatchHost(async ({ send }) => {
      const res = await send("harness.profile.probe", { checkVersion: false });
      const results = "results" in res ? res.results : [];
      setAgents({ probeMap: Object.fromEntries(results.map(r => [r.profileId, summaryOf(r)])) });
    }, quiet);
  };

  const revision = () => useAgents.getState().hostConfig?.meta.revision;
  const sendConfig = async (patch: HostConfigPatch) => {
    const client = to.client();
    if (!client) return;
    const rev = revision();
    const updated = await client.request("host.config.update", {
      patch,
      ...(typeof rev === "number" ? { expectedRevision: rev } : {}),
    });
    waiting.delete(patch);
    applyConfig(updated);
  };
  let lastChange: Promise<void> = Promise.resolve();
  /**
   * Unlike the commands, it rejects: the caller tells the user. One change after another, since each names the revision that
   * the one before has made: the host refuses an older one, for example of the next letter that is typed.
   */
  const updateConfig = (patch: HostConfigPatch): Promise<void> => {
    waiting.add(patch);
    const change = lastChange.then(() => sendConfig(patch)).finally(() => waiting.delete(patch));
    lastChange = change.catch(() => {
      // Its caller has the error. The next change does not depend on it.
    });
    return change;
  };

  const secretChanged = (res: { status?: KeychainStatus } | undefined) => {
    if (res?.status) showKeychain(res.status);
    else refreshKeychain();
    probe();
    refreshDiagnostics();
  };

  return {
    applyConfig,
    loadAgents,
    loadKeychain,
    loadDiagnostics,
    refreshKeychain,
    refreshDiagnostics,
    loadModels,
    probe,
    updateConfig,

    /** The window has connected, and has the agents. `answer`: that of the subscription to the settings, if it came. */
    takeFirstSettings: async (
      client: Client,
      answer: { config: HostConfig; configProblem?: HostConfigProblem | null } | null,
      connection: number,
    ) => {
      setAgents({ hostConfigProblem: answer?.configProblem ?? null });
      if (!answer?.config) {
        setAgents(({ reviewerHarness: id, harnesses: known }) => ({
          reviewerHarness: known.length <= 1 || known.some(p => p.id === id) ? id : known[1].id,
        }));
        return;
      }
      // Idempotent one-time migration of legacy localStorage reviewer/language prefs to HostConfig
      if (answer.config.meta.migratedFromLocalStorageAt) return;
      try {
        const legacyRev = window.localStorage.getItem("adept.reviewerHarness");
        const legacyPin = window.localStorage.getItem("adept.reviewerModelPin");
        if (legacyRev || legacyPin) {
          const { config } = await client.request("host.config.migrateLocalStorage", {
            ...(legacyRev ? { reviewerHarness: legacyRev } : {}),
            ...(legacyPin !== null ? { reviewerModelPin: legacyPin || null } : {}),
          });
          applyConfig(config, connection);
        }
        window.localStorage.removeItem("adept.reviewerHarness");
        window.localStorage.removeItem("adept.reviewerModelPin");
      } catch (err) {
        // It is tried again when the window starts the next time.
        logError("The reviewer that an older window saved was not taken over", err);
      }
    },

    updateSecurityPolicy: async (patch: HostConfigPatch) => {
      if (!window.adeptDesktop?.updateSecurityPolicy) {
        throw new Error("Security policy elevation requires Desktop IPC or local CLI.");
      }
      // This goes over the connection of the main process, so the answer can come after this window has reconnected.
      const { connection } = hostOrder;
      const updated = (await window.adeptDesktop.updateSecurityPolicy(patch, revision())) as HostConfig;
      applyConfig(updated, connection);
    },

    setSecret: async (envRef: string, value: string) => {
      if (!window.adeptDesktop?.setSecret) {
        throw new Error("Secret writes require Desktop IPC or local CLI.");
      }
      const res = await window.adeptDesktop.setSecret(envRef, value);
      secretChanged(res);
      return res;
    },
    deleteSecret: async (envRef: string) => {
      if (!window.adeptDesktop?.deleteSecret) {
        throw new Error("Secret deletion requires Desktop IPC or local CLI.");
      }
      const res = await window.adeptDesktop.deleteSecret(envRef);
      secretChanged(res);
      return res;
    },

    runConformance: (profileId: string) => {
      const check = async ({ send }: HostCommand) => {
        setAgents(({ conformanceErrorByProfile: { [profileId]: _, ...others } }) => ({
          runningDiagnosticId: profileId,
          conformanceErrorByProfile: others,
        }));
        showDiagnostic(profileId, (await send("harness.conformance.run", { profileId })).diagnostic);
      };
      const error = (err: unknown) => {
        const msg = errorText(t, err);
        setAgents(({ conformanceErrorByProfile: shown }) => ({
          conformanceErrorByProfile: { ...shown, [profileId]: msg },
        }));
        return msg;
      };
      void dispatchHost(check, { error }).finally(() => checkEnded(profileId));
    },
    runLiveProbe: (profileId: string) => {
      const probe = async ({ send }: Command) => {
        setAgents({ runningDiagnosticId: profileId });
        const res = await send("harness.live.probe", { profileId });
        if (res.diagnostic) showDiagnostic(profileId, res.diagnostic);
      };
      const error = (err: unknown) => {
        // A probe without an answer is recorded too.
        refreshDiagnostics();
        return startError(t, err);
      };
      void dispatch(probe, { error }).finally(() => checkEnded(profileId));
    },
    resetModelHealth: (profileId: string) =>
      void dispatchHost(async ({ send }) => {
        await send("harness.models.resetHealth", { profileId });
        loadModels(profileId, true);
      }),

    // The host tells every window the new settings, this one too.
    revokeGrant: (profileId: string) =>
      void dispatchHost(({ send }) => send("harness.profile.revokeGrant", { profileId })),
    /** Rejects like `updateConfig`: the dialog shows why. */
    registerCustom: async (profile: Pick<HarnessProfile, "id" | "name" | "executable" | "arguments">) => {
      const client = to.client();
      if (!client) return;
      await client.request("harness.profile.register", {
        profile: { ...profile, transport: "acp", builtin: false, envRefs: [], tier: "experimental" },
      });
      await loadAgents(client);
      setAgents({ editingAcpProfile: null });
    },
    removeCustom: (profileId: string) =>
      void dispatchHost(async ({ client, send }) => {
        await send("harness.profile.remove", { profileId });
        await loadAgents(client);
      }),
  };
}
