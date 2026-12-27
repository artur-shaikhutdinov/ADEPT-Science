// A host with one open project for the tests of the RPC method map (R2, #62). The project is seeded through its journal,
// so no run and no agent has to start.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostClient, HostServer, type HostServerOptions } from "../apps/server/src/index.ts";
import type { RpcResult } from "../apps/server/src/rpc-params.ts";
import {
  isRpcMethod,
  RPC_COMMON_ERRORS,
  rpcMethods,
  type EventRecord,
  type ServiceError,
} from "../packages/contracts/src/index.ts";
import type { ProbeEnv } from "../packages/harness/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

/** `meta` of a request, of any type: a client can send any JSON. */
export type Meta = { projectId?: unknown; requestId?: unknown };
/** One request and its outcome: "ok" or the failure code. */
export type Row = [label: string, params: unknown, meta: Meta | undefined, outcome: string];

export type TestContext = { after: (fn: () => unknown) => void };

/** Commits session `s1` (profile `acp:mock`, supervised) with turn `t1`. */
export function seedTurn(project: Project) {
  project.commit({
    requestId: "session",
    type: "SessionStarted",
    data: { sessionId: "s1", profileId: "acp:mock", permissionMode: "supervised" },
  });
  const promptDigest = project.put(Buffer.from("prompt"));
  project.commit({ requestId: "turn", type: "TurnStarted", data: { sessionId: "s1", turnId: "t1", promptDigest } });
}

/** The steps of every seeded plan. */
export const STEPS = [{ id: "step-1", description: "Change k" }];
export const PLANS = 30;
const OBJECTIONS = 20;

/** Commits pending plans `p0`, `p1`, … of session `s1` in `thread-a`. Needs `seedTurn`. */
export function seedPlans(project: Project) {
  for (let i = 0; i < PLANS; i++) {
    project.commit({
      requestId: `plan/p${i}/rev-1`,
      type: "PlanProposed",
      data: {
        plan: {
          planId: `p${i}`,
          threadId: "thread-a",
          sessionId: "s1",
          turnId: "t1",
          taskId: "task-1",
          taskPrompt: "Change k",
          taskPromptDigest: "d".repeat(64),
          planDigest: "e".repeat(64),
          revision: 1,
          title: "Plan",
          summary: "Summary",
          steps: STEPS,
          status: "pending",
          createdAt: "2026-12-23T00:00:00.000Z",
        },
      },
    });
  }
}

/** Commits results `R0`, `R1`, … without a decision, and review `rev-0` of `R0` with open objections `o0`, `o1`, … */
export function seedResults(project: Project) {
  const source = project.put(Buffer.from("dummy solver"));
  const target = project.json({ k: 4 });
  const environment = project.json({ runtime: "test" });
  project.commit({ requestId: "target", type: "TargetChanged", data: { target } });
  for (let i = 0; i < 7; i++) {
    const attempt = `R${i}`;
    project.commit({
      requestId: `${attempt}/run`,
      type: "RunRequested",
      data: { attempt, target, source, environment },
    });
    project.finishV2(`${attempt}/finish`, {
      schema: 2,
      attempt: { attemptId: attempt, inputRevision: target, source, environment },
      bindingId: "oscillator.period",
      sourceDigest: source,
      environmentDigest: environment,
      inputDigests: {},
      primaryArtifactId: "T",
      artifacts: [
        {
          artifactSchemaVersion: 2,
          artifactId: "T",
          kind: "quantity",
          label: "T",
          unit: "s",
          value: Math.PI,
          digest: project.put(Buffer.from("<svg/>")),
        },
      ],
      execution: {
        engineId: "adept.script.node",
        engineVersion: process.version,
        entrypoint: "fixture.mjs",
        sourceDigest: source,
        environmentDigest: environment,
      },
      reproducibility: {
        criterion: "numerical",
        atol: 1e-9,
        rtol: 1e-9,
        conditions: ["deterministic_local"],
        environmentDigest: environment,
        seeds: {},
        knownNondeterminism: [],
      },
      checks: [{ name: "reference", criterion: "absolute error", observed: 0, passed: true }],
    });
  }
  project.recordAdversarialReview("rev-0/record", {
    reviewId: "rev-0",
    attempt: "R0",
    reviewerProfileId: "human",
    verdict: "request-changes",
    summary: "Look again",
    objections: Array.from({ length: OBJECTIONS }, (_, i) => ({
      objectionId: `o${i}`,
      severity: "note" as const,
      category: "units" as const,
      summary: "Unit",
    })),
  });
}

/** Opens a new project seeded by `seed` in a new host, which looks for agents and their logins in `probeEnv`. */
export async function rpcHost(
  t: TestContext,
  seed: (project: Project) => void,
  probeEnv: ProbeEnv = {},
  options: HostServerOptions = {},
) {
  // The real path: on macOS the temporary folder is behind a symlink, and a CLI started in it reports the real one.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "adept-rpc-params-")));
  const root = path.join(base, "proj");
  const project = new Project(root);
  seed(project);
  project.close();

  const hostDir = path.join(base, "host");
  const server = new HostServer(hostDir, probeEnv, options);
  await server.listen();
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "test" });
  t.after(async () => {
    client.close();
    await server.close();
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 });
  });
  // The helper skips the types of HostClient.request on purpose.
  const send = (method: string, params: unknown, meta?: Meta): Promise<RpcResult> =>
    client.requestByName<RpcResult>(method, params as Record<string, unknown>, meta as { projectId?: string });
  const outcome = (method: string, params: unknown, meta?: Meta): Promise<string> =>
    send(method, params, meta).then(
      () => "ok",
      (err: ServiceError) => err.failure.code,
    );
  /** Sends the rows in order. A method in the map must also declare the codes it fails with. */
  const check = async (method: string, rows: Row[]) => {
    for (const [label, params, meta, expected] of rows) {
      const actual = await outcome(method, params, meta);
      assert.equal(actual, expected, `${method}: ${label}`);
      if (!isRpcMethod(method) || actual === "ok") continue;
      const declared: string[] = [...RPC_COMMON_ERRORS, ...rpcMethods[method].errors];
      assert.ok(declared.includes(actual), `${method} does not declare ${actual}`);
    }
  };
  const { projectId } = await send("host.projects.open", { root });
  const journal = (): EventRecord[] => {
    const dir = path.join(root, ".adept", "events");
    return fs
      .readdirSync(dir)
      .sort()
      .flatMap(name => fs.readFileSync(path.join(dir, name), "utf8").trim().split("\n"))
      .map(line => JSON.parse(line));
  };
  return { base, root, server, projectId: projectId as string, send, outcome, check, journal };
}
