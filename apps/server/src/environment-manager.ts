import {
  canonical,
  digest,
  ServiceError,
  type EnvironmentCommand,
  type EnvironmentReply,
} from "../../../packages/contracts/src/index.ts";
import { prepareJulia } from "../../../packages/execution/src/julia-install.ts";
import { prepareR } from "../../../packages/execution/src/r-install.ts";
import { nativeVersions, nativeDiff, restoreNative } from "../../../packages/execution/src/native-cells.ts";

export function environmentManager() {
  const jobs = new Map<string, { key: string; controller: AbortController }>();
  return async (
    host: string,
    projectId: string,
    command: EnvironmentCommand,
    checkTrust: () => void,
  ): Promise<EnvironmentReply> => {
    const { engine, operationId, action } = command;
    const key = canonical([projectId, operationId]);
    const job = jobs.get(engine);
    if (action.kind === "cancel") {
      if (job?.key !== key) throw new ServiceError("CONFIG_CONFLICT", "Unknown operation");
      job.controller.abort();
      return { kind: "cancelled" };
    }
    checkTrust();
    if (job) throw new ServiceError("CONFIG_CONFLICT", "Environment busy");
    const controller = new AbortController();
    jobs.set(engine, { key, controller });
    const { signal } = controller;
    const review = async (id: string) => {
      const diff = await nativeDiff(host, engine, id, signal);
      return {
        kind: "diff" as const,
        id,
        version: diff.target.version,
        added: diff.added,
        removed: diff.removed,
        reviewDigest: digest(canonical(diff)),
      };
    };
    try {
      const prepare = engine === "r" ? prepareR : prepareJulia;
      switch (action.kind) {
        case "versions":
          return { kind: "versions", items: await nativeVersions(host, engine) };
        case "plan": {
          const plan = await prepare(host, undefined, signal);
          signal.throwIfAborted();
          if (!("platform" in plan)) throw Error("Expected plan");
          return {
            kind: "plan",
            planDigest: plan.planDigest,
            platform: plan.platform,
            ...("bytes" in plan ? { bytes: plan.bytes } : { archive: plan.archive }),
            packages: plan.packages.map(
              p => p.name + " " + p.version + " · " + ("sha256" in p ? p.sha256 : (p.tree ?? "stdlib")),
            ),
          };
        }
        case "install": {
          const staged = await prepare(host, action.planDigest, signal);
          if (!("id" in staged)) throw Error("Expected staged profile");
          return await review(staged.id);
        }
        case "diff":
          return await review(action.id);
        case "activate": {
          const check = async () => {
            if ((await review(action.id)).reviewDigest !== action.reviewDigest)
              throw new ServiceError("CONFIG_CONFLICT", "Environment review changed");
            checkTrust();
          };
          await check();
          await restoreNative(host, engine, action.id, signal, check);
          return { kind: "activated" };
        }
      }
    } catch (error) {
      if (signal.aborted) return { kind: "cancelled" };
      if (error instanceof ServiceError) throw error;
      throw new ServiceError("INVALID_REQUEST", "Environment preparation or verification failed");
    } finally {
      jobs.delete(engine);
    }
  };
}
