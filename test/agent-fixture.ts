// A project with its harness and the mock agents, without a host. It can be closed and opened again, as after a restart.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import {
  defaultHostConfig,
  type HarnessProfile,
  type HostConfig,
  type NormalizedTurnEvent,
  type ServiceError,
} from "../packages/contracts/src/index.ts";
import {
  BUILTIN_HARNESS_PROFILES,
  HarnessManager,
  type ProfileStore,
  type StartSessionInput,
} from "../packages/harness/src/index.ts";
import { MOCK_ACP_SCRIPT, MOCK_CODEX_SCRIPT } from "../packages/harness-conformance/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

type TestContext = { after: (fn: () => unknown) => void };

const codex = BUILTIN_HARNESS_PROFILES.find(p => p.id === "codex")!;
const mock = (id: string, transport: "acp" | "codex-app-server", script: string): HarnessProfile => ({
  ...codex,
  id,
  builtin: false,
  transport,
  executable: process.execPath,
  arguments: [script],
  envRefs: [],
});
export const ACP = "acp:mock";
export const CODEX = "codex:mock";

export const failsWith = (code: string) => (err: ServiceError) => err.failure?.code === code;

export function agentProject(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-agents-"));
  const root = path.join(base, "proj");
  const policy: HostConfig = defaultHostConfig();
  const profiles = [mock(ACP, "acp", MOCK_ACP_SCRIPT), mock(CODEX, "codex-app-server", MOCK_CODEX_SCRIPT)];
  const store = { get: (id: string) => profiles.find(p => p.id === id), list: () => profiles };
  let current: { project: Project; manager: HarnessManager; events: NormalizedTurnEvent[] } | null = null;
  const close = async () => {
    await current?.manager.closeAll();
    current?.project.close();
    current = null;
  };
  t.after(async () => {
    await close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  const open = () => {
    const project = new Project(root);
    const manager = new HarnessManager(
      project,
      store as unknown as ProfileStore,
      { homeDir: base },
      { getPolicy: () => policy },
    );
    const events: NormalizedTurnEvent[] = [];
    manager.onEvent(ev => events.push(ev));
    current = { project, manager, events };
    return {
      ...current,
      start: (input: Partial<StartSessionInput> = {}) =>
        manager.startSession({ profileId: ACP, allowUnverifiedAuth: true, ...input }),
      /** Waits for the first event that `found` accepts. */
      event: async <T>(found: (ev: NormalizedTurnEvent) => T | false | undefined): Promise<T> => {
        for (let i = 0; i < 1000; i++) {
          for (const ev of events) {
            const value = found(ev);
            if (value) return value;
          }
          await pause(10);
        }
        throw new Error("The event does not come");
      },
    };
  };
  return { base, root, policy, profiles, open, close };
}
