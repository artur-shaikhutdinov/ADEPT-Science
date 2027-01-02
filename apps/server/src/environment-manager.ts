import { readFile } from "node:fs/promises";
import { appFile } from "../../../packages/contracts/src/index.ts";
import { mathlibPlan, installMathlib } from "../../../packages/execution/src/mathlib.ts";
import { managerArtifacts } from "../../../packages/execution/src/managers.ts";
import { installLean, leanDistribution, version as leanVersion } from "../../../packages/execution/src/lean-install.ts";
import { installKernel, python } from "../../../packages/execution/src/kernel-install.ts";
import { statfs } from "node:fs/promises";
import {
  canonical,
  digest,
  ServiceError,
  type EnvironmentCommand,
  type EnvironmentReply,
} from "../../../packages/contracts/src/index.ts";
import { prepareJulia } from "../../../packages/execution/src/julia-install.ts";
import { prepareRSource } from "../../../packages/execution/src/r-source.ts";
import { prepareR, readRLock } from "../../../packages/execution/src/r-install.ts";
import { nativeVersions, nativeDiff, restoreNative } from "../../../packages/execution/src/native-cells.ts";

async function fixedPlan(engine: "python" | "lean4") {
  const platform = process.platform + "-" + process.arch;
  const [uv, elan] = managerArtifacts(platform);
  const isPython = engine === "python";
  const tool = isPython ? uv : elan;
  const sources = [
    tool.name + " " + tool.version + " · " + tool.sha256,
    "https://github.com/" + tool.repo + "/releases/download/" + tool.version + "/" + tool.file,
  ];
  const packages: string[] = [];
  if (isPython) {
    const lockText = (await readFile(appFile("science/ipykernel.lock"), "utf8")).replaceAll("\r\n", "\n");
    sources.push(
      "https://github.com/astral-sh/python-build-standalone",
      "https://pypi.org/simple",
      "ipykernel.lock · " + digest(Buffer.from(lockText, "utf8")),
    );
    packages.push(
      "Python " + python,
      ...lockText
        .split("\n")
        .filter(s => /^[a-zA-Z0-9_.-]+==/.test(s))
        .map(s => s.replace(/\\$/, "").trim()),
    );
  } else {
    const d = leanDistribution();
    sources.push(d.url + " · " + d.sha256);
    packages.push("Lean " + leanVersion, "Lake " + leanVersion);
  }
  const spec = { engine, platform, sources, packages, estimatedBytes: (isPython ? 2 : 8) * 1024 ** 3 };
  return { ...spec, archive: packages[0], planDigest: digest(canonical(spec)) };
}
export function environmentManager() {
  const pendingSource = new Map<string, { directory: string; planDigest: string }>();
  const pendingResolve = new Map<
    string,
    { lock?: Awaited<ReturnType<typeof readRLock>>; compilers?: boolean; planDigest: string }
  >();
  const jobs = new Map<string, { key: string; controller: AbortController; done: Promise<void> }>();
  const run = async (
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
    let finish!: () => void;
    const done = new Promise<void>(resolve => {
      finish = resolve;
    });
    jobs.set(engine, { key, controller, done });
    const { signal } = controller;
    try {
      if (action.kind === "mathlib") {
        if (engine !== "lean4") throw new ServiceError("INVALID_REQUEST", "Select Lean for Mathlib");
        const plan = mathlibPlan();
        if (action.planDigest === undefined) {
          const { bavail, bsize } = await statfs(host);
          return {
            kind: "plan",
            mathlib: true,
            planDigest: plan.planDigest,
            bytes: plan.bytes,
            availableBytes: bavail * bsize,
            estimatedBytes: plan.bytes * 2,
            platform: "Lean " + plan.version,
            sources: ["Mathlib " + plan.version],
            packages: plan.packages.map(p => p.name + " · " + p.url + " · " + p.sha256),
          };
        }
        await installMathlib(host, action.planDigest, signal);
        return { kind: "cached" };
      }
      if (engine === "python" || engine === "lean4") {
        const spec = await fixedPlan(engine);
        signal.throwIfAborted();
        if (action.kind === "plan") {
          const { bavail, bsize } = await statfs(host);
          return { kind: "plan", ...spec, availableBytes: bavail * bsize };
        }
        if (action.kind !== "install" || spec.planDigest !== action.planDigest)
          throw new ServiceError("CONFIG_CONFLICT", "Review the toolchain plan again");
        checkTrust();
        if (engine === "python") await installKernel(host, signal);
        else await installLean(host, signal);
        return { kind: "activated" };
      }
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
      const prepare = engine === "r" ? prepareR : prepareJulia;
      switch (action.kind) {
        case "source": {
          if (engine !== "r" || !action.directory) throw new ServiceError("INVALID_REQUEST", "Choose a pure R package");
          pendingSource.delete(projectId);
          const plan = await prepareRSource(host, action.directory, undefined, signal);
          signal.throwIfAborted();
          if (!("inventory" in plan)) throw Error("Expected source plan");
          checkTrust();
          const { name, version, runtime, inventory, profileDigest, planDigest, mode, compiler } = plan;
          pendingSource.set(projectId, { directory: action.directory, planDigest });
          return { kind: "source", name, version, runtime, inventory, profileDigest, planDigest, mode, compiler };
        }
        case "build": {
          const sourceEntry = pendingSource.get(projectId);
          if (engine !== "r" || !sourceEntry || sourceEntry.planDigest !== action.planDigest)
            throw new ServiceError("CONFIG_CONFLICT", "Review the source package first");
          const { directory } = sourceEntry;
          pendingSource.delete(projectId);
          const staged = await prepareRSource(host, directory, action.planDigest, signal);
          if (!("id" in staged)) throw Error("Expected staged R package");
          checkTrust();
          return await review(staged.id);
        }
        case "versions":
          return { kind: "versions", items: await nativeVersions(host, engine) };
        case "renv":
        case "plan": {
          if (action.kind === "renv" && (engine !== "r" || !action.file))
            throw new ServiceError("INVALID_REQUEST", "Select renv.lock for R");
          const lock = action.kind === "renv" ? await readRLock(action.file!) : undefined;
          const compilers = engine === "r" && action.compilers === true;
          const plan =
            engine === "r"
              ? await prepareR(host, undefined, signal, lock, undefined, compilers)
              : await prepare(host, undefined, signal);
          signal.throwIfAborted();
          if (!("platform" in plan)) throw Error("Expected plan");
          const { bavail, bsize } = await statfs(host);
          if ("resolveOnly" in plan) {
            pendingResolve.set(projectId, { lock, compilers, planDigest: plan.planDigest });
            return {
              kind: "plan",
              resolveOnly: true,
              availableBytes: bavail * bsize,
              estimatedBytes: 3 * 1024 ** 3,
              sources: [
                plan.managerUrl + " · " + plan.managerDigest,
                plan.channel,
                ...(plan.lock
                  ? ["renv.lock · " + plan.lock.sha256, ...plan.lock.pins.map(p => p.name + " = " + p.version)]
                  : []),
              ],
              planDigest: plan.planDigest,
              platform: plan.platform,
              archive: "micromamba " + plan.release,
              packages: plan.specs,
            };
          }
          // Peak allowance includes temporary copies. Windows reference profiles
          // measured ~918 MB for R and ~1152 MB for Julia before staging.
          const estimatedBytes = "bytes" in plan ? plan.bytes * 7 : 3 * 1024 ** 3;
          return {
            kind: "plan",
            availableBytes: bavail * bsize,
            estimatedBytes,
            sources:
              "bytes" in plan
                ? [
                    "micromamba " + plan.release + " · " + plan.managerDigest,
                    "https://conda.anaconda.org/conda-forge",
                    ...(plan.lock
                      ? ["renv.lock · " + plan.lock.sha256, ...plan.lock.pins.map(p => p.name + " = " + p.version)]
                      : []),
                  ]
                : [plan.url + " · " + plan.sha256, "https://pkg.julialang.org"],
            planDigest: plan.planDigest,
            platform: plan.platform,
            ...("bytes" in plan ? { bytes: plan.bytes } : { archive: plan.archive }),
            packages: plan.packages.map(
              p => p.name + " " + p.version + " · " + ("sha256" in p ? p.url + " · " + p.sha256 : (p.tree ?? "stdlib")),
            ),
          };
        }
        case "resolve": {
          if (engine !== "r") throw new ServiceError("INVALID_REQUEST", "Select R to resolve conda-forge packages");
          const entry = pendingResolve.get(projectId);
          if (!entry || entry.planDigest !== action.planDigest)
            throw new ServiceError("CONFIG_CONFLICT", "Review the R resolution plan first");
          pendingResolve.delete(projectId);
          const plan = await prepareR(host, undefined, signal, entry.lock, action.planDigest, entry.compilers === true);
          signal.throwIfAborted();
          if (!("bytes" in plan)) throw Error("Expected resolved R archive plan");
          const { bavail, bsize } = await statfs(host);
          return {
            kind: "plan",
            availableBytes: bavail * bsize,
            estimatedBytes: plan.bytes * 7,
            sources: [
              "micromamba " + plan.release + " · " + plan.managerDigest,
              "https://conda.anaconda.org/conda-forge",
              ...(plan.lock
                ? ["renv.lock · " + plan.lock.sha256, ...plan.lock.pins.map(p => p.name + " = " + p.version)]
                : []),
            ],
            planDigest: plan.planDigest,
            platform: plan.platform,
            bytes: plan.bytes,
            packages: plan.packages.map(p => p.name + " " + p.version + " · " + p.url + " · " + p.sha256),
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
      finish();
    }
  };
  return Object.assign(run, {
    busy: () => jobs.size > 0,
    stop: async (deadline: number) => {
      const running = [...jobs.values()];
      for (const j of running) j.controller.abort();
      if (!running.length) return;
      const ms = Math.max(0, deadline - performance.now());
      await Promise.race([
        Promise.allSettled(running.map(j => j.done)),
        new Promise<void>(resolve => setTimeout(resolve, ms).unref()),
      ]);
    },
  });
}
