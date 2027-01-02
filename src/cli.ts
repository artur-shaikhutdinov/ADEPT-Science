import { prepareJulia } from "../packages/execution/src/julia-install.ts";
import { prepareR, readRLock } from "../packages/execution/src/r-install.ts";
import { registerNative, nativeDiff, nativeVersions, restoreNative } from "../packages/execution/src/native-cells.ts";
import { prepareRSource } from "../packages/execution/src/r-source.ts";
import { installKernel } from "../packages/execution/src/kernel-install.ts";
import { skillPortability } from "../packages/domain/src/skill-selection.ts";
import { mathlibPlan, installMathlib } from "../packages/execution/src/mathlib.ts";
import { checkLakeProject } from "../packages/execution/src/lake.ts";
import { installLean, version as leanVersion } from "../packages/execution/src/lean-install.ts";
import { resolveHostDir } from "../packages/contracts/src/host-dir.ts";
import { verifyPublication } from "../apps/server/src/publication.ts";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isLink } from "./storage.ts";
import { inspectArchive, restoreArchive, verifyArchive } from "../packages/storage/src/index.ts";
import { bindingId, failureOf, ServiceError } from "./review.ts";
import { ensureHost, HostClient, readHostConnectionInfo } from "../apps/server/src/index.ts";
import type { RpcParams } from "../apps/server/src/rpc-params.ts";
import {
  notebookLimit,
  notebookChunk,
  digest,
  inspectNotebook,
  TRANSFER_PROGRESS_TOPIC,
  validateEnvRef,
  widgetControl,
  type CitationCheck,
  type CustomAcpProfileInput,
  type ExternalDataChoice,
  type FailureCode,
  type HostConfigPatch,
  type LogStreamName,
  type RpcParamsOf,
  type ScriptRunSpec,
  type TransferProgress,
  type ZoteroConflicts,
  type ArtifactListItem,
  type RpcResultOf,
} from "../packages/contracts/src/index.ts";

/** Stable CLI exit codes (Doc 51 §5.6). */
const CLI_EXIT_OK = 0;
const CLI_EXIT_ERROR = 1;
const CLI_EXIT_CANCELLED = 2;
const CLI_EXIT_RESTRICTED = 3;

let cliExitCodeOverride: number | undefined;
let cliForceJsonOutput = false;

const [command, ...rest] = process.argv.slice(2);

async function connectCliHost(startIfMissing = true): Promise<HostClient> {
  const hostDir = process.env.ADEPT_HOST_DIR;
  if (startIfMissing && !process.env.ADEPT_IPC_ENDPOINT) {
    await ensureHost(hostDir);
  }
  const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "cli" });
  return client;
}

async function openProject(client: HostClient, root: string): Promise<{ projectId: string; root: string }> {
  const opened = await client.request("host.projects.open", { root: path.resolve(root) });
  return { projectId: opened.projectId, root: opened.root };
}

/**
 * `adept restore` writes outside the host, so it must not touch a directory whose writer lock is held, for
 * example a project the host reopened at startup (FUN-03). This only reads the lock file; it creates nothing.
 */
function assertNoProjectWriter(root: string) {
  const resolved = path.resolve(root);
  const adeptDir = path.join(resolved, ".adept");
  const lockPath = path.join(adeptDir, "writer.sqlite");
  // A link could lead to a file that is no lock of this project. The restore refuses an existing folder in any case.
  if (isLink(adeptDir) || isLink(lockPath) || !fs.existsSync(lockPath)) return;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(lockPath, { readOnly: true, timeout: 0 });
    db.prepare("SELECT count(*) FROM sqlite_master").get();
  } catch (error) {
    if (/database is (locked|busy)/i.test((error as Error).message)) {
      throw new ServiceError(
        "PROJECT_LOCKED",
        `${resolved} is an existing project that another writer, most likely the ADEPT host, has open. ` +
          `adept restore needs a new destination path that does not exist yet; restore into one. ` +
          `('adept host-close "${resolved}"' or 'adept host-shutdown' only releases the lock; the folder still exists.)`,
      );
    }
  } finally {
    db?.close();
  }
}

/**
 * A number from the command line; an empty argument means that it is left out. Other text is refused here: JSON has no
 * NaN or Infinity, so the host would get null and use its default without a warning.
 */
function numberArg(name: string, value: string | undefined): number | undefined {
  if (!value) return undefined;
  const n = value.trim() ? Number(value) : NaN;
  if (!Number.isFinite(n)) throw new ServiceError("INVALID_REQUEST", `${name} must be a number: ${value}`);
  return n;
}

/** The numbers among the arguments of a command, by the names in its usage line. */
function numberArgs(cmd: string, args: string[]): Record<string, number | undefined> {
  const read = (names: Record<string, number>) =>
    Object.fromEntries(Object.entries(names).map(([name, i]) => [name, numberArg(name, args[i])]));
  switch (cmd) {
    case "run-logs":
      return read({ OFFSET: 3, MAX: 4 });
    case "subscribe":
      return read({ AFTER_SEQ: 1 });
    case "harness-wire":
      return read({ AFTER_SEQ: 2 });
    case "load":
      return read({ COUNT: 1, DELAY: 2 });
    case "lines":
      return read({ FROM: 2, LIMIT: 3 });
    case "manuscript":
      return args[0] === "diff" ? read({ REVISION_A: 3, REVISION_B: 4 }) : {};
    default:
      return {};
  }
}

/** Never the default: it overwrites what one side has changed. */
const RESOLVE_CONFLICTS = "--resolve-conflicts";

const ZOTERO_USAGE = [
  "adept zotero status",
  "connect < KEY_FILE",
  "search|collections|changes|material.list|pdf.list|pdf.import|sync-preview PROJECT JSON",
  `sync-apply PROJECT PLAN_ID [${RESOLVE_CONFLICTS}]`,
  "sync-cancel|sync-receipt PROJECT PLAN_ID",
].join("; ");

/** What `adept zotero` sends for a project. Undefined for the actions without one. */
function zoteroRequest(cmd: string, [action, root, value, ...more]: string[]) {
  if (cmd !== "zotero" || action === "status" || action === "connect") return undefined;
  const resolveConflicts = action === "sync-apply" && more[0] === RESOLVE_CONFLICTS;
  // A misspelled option must not look as if it had worked.
  if (!action || !root || !value || more.length > (resolveConflicts ? 1 : 0))
    throw new ServiceError("INVALID_REQUEST", ZOTERO_USAGE);
  const method = "zotero." + action.replace("sync-", "sync.");
  if (["sync-apply", "sync-cancel", "sync-receipt"].includes(action)) {
    // As the desktop app does: `sync-receipt` finds the outcome of a plan by this ID.
    const requestId = action === "sync-apply" ? "zotero-" + value : randomUUID();
    return { root, method, params: { planId: value, ...(resolveConflicts ? { resolveConflicts } : {}) }, requestId };
  }
  let params: RpcParams;
  try {
    params = JSON.parse(value);
  } catch {
    throw new ServiceError("INVALID_REQUEST", `Expected JSON. ${ZOTERO_USAGE}`);
  }
  return { root, method, params, requestId: randomUUID() };
}

/** The refusal of a plan with conflicts, with what the user of the CLI can do. Any other error stays as it is. */
function withConflictHint(error: unknown): unknown {
  if (!(error instanceof ServiceError) || error.failure.code !== "REVIEW_CONFLICT") return error;
  const conflicts = (error.failure.details as ZoteroConflicts | undefined)?.conflicts;
  if (!conflicts) return error;
  return new ServiceError(
    "REVIEW_CONFLICT",
    `Nothing was written: the project and Zotero have different values for ${conflicts.join(", ")}. ` +
      "In the answer of sync-preview, change has the values that would replace those of before. " +
      `To replace them: adept zotero sync-apply PROJECT PLAN_ID ${RESOLVE_CONFLICTS}`,
    error.failure.details,
  );
}

const TURN_FIELDS = [
  "sessionId",
  "prompt",
  "pinnedModel",
  // Only without `sessionId`, for the start of a session.
  "profileId",
  "model",
  "permissionMode",
  "allowUnverifiedAuth",
];

/** The JSON of `adept harness-turn`, sent on as RPC params (see rpc-params.ts). */
function turnPayload(cmd: string, [root, jsonArg]: string[]): RpcParams {
  if (cmd !== "harness-turn") return {};
  if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept harness-turn PROJECT JSON");
  let payload: RpcParams;
  try {
    payload = JSON.parse(jsonArg);
  } catch {
    throw new ServiceError("INVALID_REQUEST", "Expected a JSON turn payload");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new ServiceError("INVALID_REQUEST", "Expected a JSON turn payload");
  }
  // Only these are sent on, so the host would not see the mistake: a misspelled mode would be the default one.
  const unknown = Object.keys(payload).find(name => !TURN_FIELDS.includes(name));
  if (unknown !== undefined) {
    throw new ServiceError("INVALID_REQUEST", `Unknown field: ${unknown}. The fields are ${TURN_FIELDS.join(", ")}`);
  }
  // The host never sees both: the turn is sent without the mode. Null counts as left out there, too.
  if (payload.sessionId && (payload.permissionMode ?? null) !== null) {
    throw new ServiceError(
      "INVALID_REQUEST",
      "permissionMode is not for a turn: a session has its mode from its start. Leave it out, or leave out sessionId to start a new session",
    );
  }
  return payload;
}

/** The `--name value` options of the artifact and manuscript export commands. */
function readOptions(cmd: string, args: string[]): Record<string, unknown> {
  const first = new Map([
    ["artifact-get", 3],
    ["manuscript-export", 2],
    ["manuscript-export-preview", 1],
  ]).get(cmd);
  const list = first === undefined ? [] : args.slice(first);
  const flags: Record<string, unknown> = {};
  for (let i = 0; i < list.length; i += 2) {
    const flag = list[i].slice(2);
    if (
      !list[i].startsWith("--") ||
      !["mode", "format", "offset", "length", "part", "encoding"].includes(flag) ||
      list[i + 1] === undefined
    )
      throw new ServiceError("INVALID_REQUEST", "Unknown or incomplete option");
    flags[flag] = ["length", "offset"].includes(flag) ? numberArg(list[i], list[i + 1]) : list[i + 1];
  }
  return flags;
}

async function runCommand(cmd: string, args: string[]) {
  if (cmd === "environment" && (args[1] === "r" || args[1] === "julia")) {
    const compilers = args[1] === "r" && args.includes("--compilers");
    const cleanArgs = compilers ? args.filter(a => a !== "--compilers") : args;
    const sourceBuild =
      cleanArgs[1] === "r" && cleanArgs[0] === "source" && (cleanArgs.length === 3 || cleanArgs.length === 4);
    const lockPlan = cleanArgs[0] === "plan" && cleanArgs[1] === "r" && cleanArgs.length === 3;
    const resolveR =
      cleanArgs[0] === "resolve" && cleanArgs[1] === "r" && (cleanArgs.length === 3 || cleanArgs.length === 4);
    if (
      lockPlan ||
      resolveR ||
      sourceBuild ||
      (cleanArgs[0] === "plan" && cleanArgs.length === 2) ||
      (cleanArgs[0] === "install" && cleanArgs.length === 3)
    ) {
      const prepare = cleanArgs[1] === "r" ? prepareR : prepareJulia;
      const controller = new AbortController();
      const cancel = () => controller.abort();
      process.once("SIGINT", cancel);
      process.once("SIGTERM", cancel);
      try {
        if (lockPlan)
          return await prepareR(
            resolveHostDir(),
            undefined,
            controller.signal,
            await readRLock(cleanArgs[2]),
            undefined,
            compilers,
          );
        if (resolveR)
          return await prepareR(
            resolveHostDir(),
            undefined,
            controller.signal,
            cleanArgs[3] ? await readRLock(cleanArgs[3]) : undefined,
            cleanArgs[2],
            compilers,
          );
        if (sourceBuild) return await prepareRSource(resolveHostDir(), cleanArgs[2], cleanArgs[3], controller.signal);
        if (cleanArgs[1] === "r" && cleanArgs[0] === "plan")
          return await prepareR(resolveHostDir(), undefined, controller.signal, undefined, undefined, compilers);
        return await prepare(resolveHostDir(), cleanArgs[2], controller.signal);
      } finally {
        process.off("SIGINT", cancel);
        process.off("SIGTERM", cancel);
      }
    }
    if (args[0] === "diff" && args.length === 3) return nativeDiff(resolveHostDir(), args[1], args[2]);
    if (args[0] === "stage" && args.length === (args[1] === "r" ? 3 : 5))
      return registerNative(resolveHostDir(), args[1], args[2], args[3], args[4], true);
    if (args[0] === "versions" && args.length === 2) return nativeVersions(resolveHostDir(), args[1]);
    if (args[0] === "activate" && args.length === 3) return restoreNative(resolveHostDir(), args[1], args[2]);
  }
  if (cmd === "notebook" && args[0] === "register-r" && args.length === 2)
    return registerNative(resolveHostDir(), "r", args[1]);
  if (cmd === "notebook" && args[0] === "register-julia" && args.length === 4)
    return registerNative(resolveHostDir(), "julia", args[1], args[2], args[3]);
  if (cmd === "notebook" && args.length === 1 && args[0] === "install-python") return installKernel(resolveHostDir());
  if (cmd === "lean" && args[0] === "mathlib" && args.length === 1) return mathlibPlan();
  if (cmd === "lean" && args[0] === "mathlib" && args.length === 2) return installMathlib(resolveHostDir(), args[1]);
  if (cmd === "lean" && (args[0] === "lake" || args[0] === "lake-mathlib") && args.length >= 4) {
    const host = resolveHostDir();
    return checkLakeProject(
      path.join(host, "toolchains", "lean-" + leanVersion),
      host,
      args[1],
      args[2],
      args.slice(3),
      undefined,
      args[0] === "lake-mathlib",
    );
  }
  if (cmd === "lean" && args.length === 1 && args[0] === "install") return installLean(resolveHostDir());
  if (cmd === "publication" && args[0] === "verify" && args[1]) return verifyPublication(args[1]);
  if (cmd === "archive") {
    const jsonFlag = args.includes("--json");
    if (jsonFlag) cliForceJsonOutput = true;
    const positional = args.filter(a => a !== "--json");
    const [sub, file] = positional;
    if (!file || (sub !== "inspect" && sub !== "verify") || positional.length !== 2) {
      throw new ServiceError("INVALID_REQUEST", "adept archive <inspect|verify> FILE.adept [--json]");
    }
    if (sub === "inspect") {
      const inspected = await inspectArchive(path.resolve(file));
      const version = inspected.manifest?.version ?? inspected.legacy?.schema ?? 1;
      const sequence = inspected.manifest?.sequence ?? inspected.legacy?.eventCount ?? 0;
      const projectId = inspected.manifest?.projectId ?? inspected.legacy?.projectId ?? null;
      return {
        ...inspected,
        version,
        code: "OK",
        projectId,
        sequence,
        counts: { entries: inspected.entryCount },
        warnings: inspected.issues,
      };
    }
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const verified = await verifyArchive(path.resolve(file), { signal: controller.signal });
      const restricted = verified.missingExternalDatasets.length > 0;
      return {
        ...verified,
        version: verified.format === "adept-zip" ? 1 : 2,
        code: restricted ? "EXTERNAL_DATA_MISSING" : "OK",
        hash: verified.archiveSha256,
        counts: {
          objectsVerified: verified.objectsVerified,
          entriesVerified: verified.entriesVerified,
          missingExternal: verified.missingExternalDatasets.length,
        },
        warnings: verified.issues,
      };
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }
  if (cmd === "restore") {
    const jsonFlag = args.includes("--json");
    if (jsonFlag) cliForceJsonOutput = true;
    const positional = args.filter(a => a !== "--json");
    const [root, archive] = positional;
    if (!root || !archive || positional.length !== 2) {
      throw new ServiceError("INVALID_REQUEST", "adept restore NEW_DIRECTORY FILE.adept [--json]");
    }
    assertNoProjectWriter(root);
    const resolvedRoot = path.resolve(root);
    if (fs.existsSync(resolvedRoot)) {
      throw new ServiceError("INVALID_REQUEST", `Restore destination must be new: ${path.basename(resolvedRoot)}`, {
        fileProblem: "exists",
        file: path.basename(resolvedRoot),
      });
    }
    const controller = new AbortController();
    const onSignal = () => controller.abort();
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    try {
      const report = await restoreArchive(path.resolve(archive), path.resolve(root), { signal: controller.signal });
      if (report.readOnly && report.readOnlyReason === "EXTERNAL_DATA_MISSING") {
        cliExitCodeOverride = CLI_EXIT_RESTRICTED;
      }
      return {
        version: report.format === "json" ? 2 : 1,
        code: report.readOnly ? (report.readOnlyReason ?? "EXTERNAL_DATA_MISSING") : "OK",
        restored: path.resolve(root),
        projectId: report.projectId,
        sequence: report.sequence,
        ...(report.archiveSha256 ? { hash: report.archiveSha256 } : {}),
        counts: {
          objectsVerified: report.objectsVerified,
          entriesVerified: report.entriesVerified,
          missingExternal: report.missingExternalDatasets.length,
        },
        readOnly: report.readOnly,
        ...(report.readOnlyReason ? { readOnlyReason: report.readOnlyReason } : {}),
        trusted: report.trusted,
        warnings: report.issues,
        report,
      };
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
  }

  if (cmd === "web") {
    const hostDir = await ensureHost(process.env.ADEPT_HOST_DIR);
    const info = readHostConnectionInfo(hostDir);
    let projectId: string | undefined;
    const projectRoot = args[0] ? path.resolve(args[0]) : undefined;
    if (projectRoot) {
      const { client } = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "cli" });
      try {
        const opened = await openProject(client, projectRoot);
        projectId = opened.projectId;
      } finally {
        client.close();
      }
    }
    const hash = new URLSearchParams({
      ws: info.wsUrl,
      token: info.token,
      host: info.hostId,
      ...(projectRoot ? { project: projectRoot } : {}),
    });
    return {
      url: `${info.httpUrl}/#${hash.toString()}`,
      wsUrl: info.wsUrl,
      httpUrl: info.httpUrl,
      ...(projectRoot ? { project: projectRoot, projectId } : {}),
    };
  }

  if ((cmd === "trust" || cmd === "untrust") && (!args[0] || !args[0].trim())) {
    throw new ServiceError("INVALID_REQUEST", `Usage: adept ${cmd} <projectDir>`);
  }

  // Before the host is contacted, and started if it is not running.
  const numbers = numberArgs(cmd, args);
  const options = readOptions(cmd, args);
  const payload = turnPayload(cmd, args);
  const zotero = zoteroRequest(cmd, args);
  const client = await connectCliHost(cmd !== "host-shutdown" && cmd !== "shutdown");
  try {
    if (cmd === "trust" || cmd === "untrust") {
      const opened = await client.request("host.projects.open", {
        root: path.resolve(args[0]),
        mustExist: true,
      });
      return await client.request("host.projects.trust.set", {
        projectId: opened.projectId,
        trusted: cmd === "trust",
      });
    }
    if (cmd === "citation" && (args[0] === "import" || args[0] === "export")) {
      const [action, root, target, option] = args;
      if (!target) throw Error("adept citation import PROJECT FILE.bib [--preview] | export PROJECT DIRECTORY");
      const fs = await import("node:fs/promises");
      const { projectId } = await openProject(client, root);
      if (action === "export") {
        const text = await client.request("citation.exportBibTeX", {}, { projectId });
        const file = path.resolve(target, "references.bib");
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, text, { flag: "wx" });
        return { file };
      }
      if (option && option !== "--preview") throw Error("Unknown import option");
      if ((await fs.stat(target)).size > 4000000) throw Error("BibTeX import exceeds 4 MB");
      const text = await fs.readFile(target, "utf8");
      const records = await client.request("citation.import.preview", { text }, { projectId });
      if (option === "--preview") return records;
      const imported = [];
      for (const source of records) {
        const citationId = randomUUID();
        try {
          await client.request(
            "citation.import.apply",
            { source, citationId, expectedRevision: 0 },
            { projectId, requestId: randomUUID() },
          );
          imported.push({ citationId, citeKey: source.citeKey });
        } catch (error) {
          throw Error(
            "Imported " +
              imported.length +
              " of " +
              records.length +
              " records. Stopped at " +
              source.citeKey +
              ". " +
              String(error),
          );
        }
      }
      return { imported };
    }
    if (cmd === "citation" && args[0] === "verify") {
      const [, root, citationId, provider] = args;
      if (!citationId) throw Error("adept citation verify PROJECT ID [Crossref|DataCite|arXiv]");
      const { projectId } = await openProject(client, root);
      const source = await client.request("citation.get", { citationId }, { projectId });
      return await client.request(
        "citation.verify",
        {
          citationId,
          expectedRevision: source.revision,
          // The host refuses another name.
          provider: (provider as CitationCheck["provider"]) ?? (source.doi ? "Crossref" : "arXiv"),
        },
        { projectId },
      );
    }
    if (cmd === "citation" && args[0] === "attach") {
      const [, root, citationId, file] = args;
      if (!file) throw Error("adept citation attach PROJECT ID FILE.pdf");
      const { projectId } = await openProject(client, root);
      const { revision } = await client.request("citation.get", { citationId }, { projectId });
      return await client.request(
        "library.attachment.import",
        { citationId, expectedRevision: revision, file: path.resolve(file) },
        { projectId, requestId: randomUUID() },
      );
    }
    if (cmd === "tex") {
      if (args[0] === "status") return await client.request("tex.status", {});
      const [action, root, manuscriptId, destination] = args;
      if (action !== "compile" || !root || !manuscriptId || !destination)
        throw Error("adept tex compile PROJECT DOCUMENT NEW_PDF");
      const { projectId } = await openProject(client, root);
      const doc = await client.request("manuscript.document.get", { manuscriptId }, { projectId });
      const { pdf, ...result } = await client.request(
        "tex.compile",
        { manuscriptId, baseDigest: doc.baseDigest, expectedRevision: doc.revision, mode: "final" },
        { projectId, requestId: randomUUID() },
      );
      const fs = await import("node:fs/promises");
      await fs.writeFile(destination, Buffer.from(pdf, "base64"), { flag: "wx" });
      return result;
    }
    if (zotero) {
      const { root, method, params, requestId } = zotero;
      const { projectId } = await openProject(client, root);
      try {
        return await client.requestByName(method, params, { projectId, requestId });
      } catch (error) {
        throw withConflictHint(error);
      }
    }
    if (cmd === "zotero") {
      if (args[0] === "status") return await client.request("zotero.status", {});
      if (process.stdin.isTTY) throw Error("Supply a Zotero Web API key via stdin");
      let key = "";
      for await (const chunk of process.stdin) {
        key += chunk;
        if (key.length > 256) throw Error("Invalid key");
      }
      return await client.request("zotero.connect", { key: key.trim() });
    }
    if (cmd === "manuscript") {
      const [action, root, manuscriptId, a, b] = args;
      if (!root) throw Error("adept manuscript ACTION PROJECT [DOCUMENT]");
      const { projectId } = await openProject(client, root);
      const call = (method: string, params: Record<string, unknown> = {}) =>
        client.requestByName("manuscript." + method, params, { projectId, requestId: randomUUID() });
      if (action === "list") return await call("document.list");
      if (action === "create")
        return await call("document.create", {
          expectedRevision: 0,
          manuscriptId: randomUUID(),
          document: { title: manuscriptId || "Manuscript", text: "" },
        });
      if (!manuscriptId) throw Error("Missing document ID");
      if (action === "validate") return await call("validate", { manuscriptId });
      if (action === "history") return await call("revision.list", { manuscriptId });
      if (action === "diff")
        return await call("revision.diff", { manuscriptId, a: numbers.REVISION_A, b: numbers.REVISION_B });
      if (action === "export" && a) {
        const doc = await call("document.get", { manuscriptId });
        return await call("export", {
          manuscriptId,
          expectedRevision: doc.revision,
          baseDigest: doc.baseDigest,
          dest: path.resolve(a),
          mode: b === "--pdf" ? "final" : b || "final",
          includePdf: args.slice(4).includes("--pdf"),
        });
      }
      throw Error("Invalid manuscript action or missing arguments");
    }
    if (cmd === "import-dir") {
      const jsonFlag = args.includes("--json");
      if (jsonFlag) cliForceJsonOutput = true;
      const positional = args.filter(a => a !== "--json");
      if (!positional[0] || !positional[1] || positional.length !== 2) {
        throw new ServiceError("INVALID_REQUEST", "adept import-dir DIRECTORY NEW_DIRECTORY [--json]");
      }
      const res = await client.request("project.importDirectory", {
        src: path.resolve(positional[0]),
        dest: path.resolve(positional[1]),
      });
      return jsonFlag ? { ...res, version: 2, code: "OK", warnings: [] } : res;
    }
    if (cmd === "export-dir") {
      const jsonFlag = args.includes("--json");
      if (jsonFlag) cliForceJsonOutput = true;
      const positional = args.filter(a => a !== "--json");
      if (!positional[0] || !positional[1] || positional.length !== 2) {
        throw new ServiceError("INVALID_REQUEST", "adept export-dir PROJECT DIRECTORY [--json]");
      }
      const { projectId } = await openProject(client, positional[0]);
      const res = await client.request("project.exportDirectory", { dest: path.resolve(positional[1]) }, { projectId });
      return jsonFlag ? { ...res, version: 2, code: "OK", warnings: [] } : res;
    }
    if (cmd === "data") {
      const { projectId } = await openProject(client, args[0]);
      return await client.requestByName(args[1], JSON.parse(args[2] || "{}"), { projectId, requestId: randomUUID() });
    }
    if (cmd === "artifact-get" || cmd.startsWith("epistemic-") || cmd.startsWith("manuscript-")) {
      const [root, first, second] = args;
      if (!root) throw new ServiceError("INVALID_REQUEST", "Project path required");
      const { projectId } = await openProject(client, root);
      const methods: Record<string, string> = {
        "artifact-get": "graph.artifact.get",
        "epistemic-record": "graph.epistemic.record",
        "epistemic-list": "graph.epistemic.list",
        "epistemic-history": "graph.epistemic.history",
        "epistemic-get": "graph.epistemic.get",
        "manuscript-bind": "manuscript.bind",
        "manuscript-list": "manuscript.list",
        "manuscript-get": "manuscript.get",
        "manuscript-history": "manuscript.history",
        "manuscript-propose-update": "manuscript.proposeUpdate",
        "manuscript-accept-update": "manuscript.acceptUpdate",
        "manuscript-keep-previous": "manuscript.keepPrevious",
        "manuscript-mark-historical": "manuscript.markHistorical",
        "manuscript-export": "manuscript.export",
        "manuscript-export-preview": "manuscript.export.preview",
      };
      const method = methods[cmd];
      if (!method) throw new ServiceError("INVALID_REQUEST", "Unknown command");
      const params =
        cmd === "artifact-get"
          ? { attemptId: first, artifactId: second, ...options }
          : cmd === "manuscript-export"
            ? { dest: first && path.resolve(first), ...options }
            : cmd === "manuscript-export-preview"
              ? options
              : /-(get|history)$/.test(cmd)
                ? { [cmd.startsWith("epistemic") ? "nodeId" : "fragmentId"]: first }
                : JSON.parse(first ?? "{}");
      return await client.requestByName(method, params, { projectId, requestId: params.requestId ?? randomUUID() });
    }
    switch (cmd) {
      // --- Host & Control Plane ---
      case "host-info":
        return await client.request("host.info");
      case "host-projects":
        return await client.request("host.projects.list");
      case "host-open":
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept host-open PROJECT");
        return await client.request("host.projects.open", { root: path.resolve(args[0]) });
      case "host-close":
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept host-close PROJECT_OR_ID");
        return await client.request("host.projects.close", { projectId: args[0] });
      case "host-inbox":
        return await client.request("host.inbox.list");
      case "host-shutdown":
      case "shutdown":
        return await client.request("host.shutdown");
      case "ping":
        return await client.request("host.ping");

      // --- Harnesses ---
      case "harness-list":
        return await client.request("harness.catalog.list");
      case "harness-probe":
        return await client.request("harness.profile.probe", args[0] ? { profileId: args[0] } : {});
      case "harness-register": {
        let profile: CustomAcpProfileInput;
        try {
          profile = JSON.parse(args[0] || "");
        } catch {
          throw new ServiceError("INVALID_REQUEST", "Expected a JSON custom ACP profile");
        }
        return await client.request("harness.profile.register", { profile });
      }
      case "harness-remove":
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept harness-remove PROFILE_ID");
        return await client.request("harness.profile.remove", { profileId: args[0] });
      case "harness-turn": {
        const opened = await openProject(client, args[0]);
        let sessionId = payload.sessionId;
        if (!sessionId) {
          const started = await client.request(
            "harness.session.start",
            {
              profileId: payload.profileId,
              model: payload.model ?? null,
              permissionMode: payload.permissionMode,
              allowUnverifiedAuth: payload.allowUnverifiedAuth,
            },
            { projectId: opened.projectId },
          );
          sessionId = started.sessionId;
        }
        return await client.request(
          "harness.turn.send",
          {
            sessionId,
            prompt: payload.prompt,
            pinnedModel: payload.pinnedModel,
            awaitCompletion: true,
          },
          { projectId: opened.projectId },
        );
      }
      case "harness-approve": {
        const [root, jsonArg] = args;
        if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept harness-approve PROJECT JSON");
        // The user's JSON, sent on as it is: the host checks it.
        let payload: Omit<RpcParamsOf<"harness.approval.decide">, "projectId">;
        try {
          payload = JSON.parse(jsonArg);
        } catch {
          throw new ServiceError("INVALID_REQUEST", "Expected a JSON approval payload");
        }
        const opened = await openProject(client, root);
        return await client.request("harness.approval.decide", payload, { projectId: opened.projectId });
      }
      case "harness-cancel": {
        const [root, sessionId, turnId] = args;
        if (!root || !sessionId) {
          throw new ServiceError("INVALID_REQUEST", "adept harness-cancel PROJECT SESSION_ID [TURN_ID]");
        }
        const opened = await openProject(client, root);
        return await client.request("harness.turn.cancel", { sessionId, turnId }, { projectId: opened.projectId });
      }
      case "harness-wire": {
        const [root, sessionId] = args;
        if (!root || !sessionId) {
          throw new ServiceError("INVALID_REQUEST", "adept harness-wire PROJECT SESSION_ID [AFTER_SEQ]");
        }
        const opened = await openProject(client, root);
        return await client.request(
          "harness.wire.read",
          { sessionId, afterSeq: numbers.AFTER_SEQ ?? 0 },
          { projectId: opened.projectId },
        );
      }

      // --- Research Graph & Provenance ---
      case "graph": {
        if (args[0] !== "impact" || !args[1] || !args[2])
          throw new ServiceError("INVALID_REQUEST", "adept graph impact PROJECT NODE_ID");
        const { projectId } = await openProject(client, args[1]);
        return await client.request("graph.impact", { nodeId: args[2] }, { projectId });
      }
      case "graph-snapshot": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept graph-snapshot PROJECT");
        const opened = await openProject(client, args[0]);
        return await client.request("graph.snapshot", {}, { projectId: opened.projectId });
      }
      case "graph-lineage": {
        const [root, nodeId] = args;
        if (!root || !nodeId) throw new ServiceError("INVALID_REQUEST", "adept graph-lineage PROJECT NODE_OR_BINDING");
        const opened = await openProject(client, root);
        return await client.request("graph.lineage.get", { nodeId }, { projectId: opened.projectId });
      }
      case "artifact-list":
      case "artifact-describe": {
        const { projectId } = await openProject(client, args[0]);
        const all: ArtifactListItem[] = [];
        for (;;) {
          const page: RpcResultOf<"graph.artifacts.list"> = await client.request(
            "graph.artifacts.list",
            { attemptId: args[1], offset: all.length },
            { projectId },
          );
          all.push(...page.items);
          if (all.length >= page.total) break;
        }
        if (cmd === "artifact-list") return all;
        const ref = all.find(a => a.artifactId === args[2]);
        if (!ref) throw new ServiceError("ARTIFACT_NOT_FOUND", "Unknown artifact");
        return await client.request("graph.artifact.describe", ref, { projectId });
      }
      case "compare-v2":
      case "comparison-export": {
        const fs = await import("node:fs/promises");
        const spec = JSON.parse(await fs.readFile(args[0], "utf8"));
        const projectId = spec.ownerProjectId;
        const report = await client.request("graph.compare.v2", spec, { projectId });
        const token = report.table?.token;
        try {
          if (report.table) delete report.table.token;
          if (cmd === "comparison-export") {
            const dest = path.resolve(args[1]);
            await fs.mkdir(dest);
            const json = JSON.stringify(report, null, 2);
            await fs.writeFile(path.join(dest, "comparison.json"), json, { flag: "wx" });
            await fs.writeFile(
              path.join(dest, "comparison.md"),
              (await import("../packages/contracts/src/comparison-report.ts")).comparisonMarkdown(report),
              { flag: "wx" },
            );
            if (token)
              await client.request(
                "comparison.export",
                { token, dest: path.join(dest, "differences.csv") },
                { projectId },
              );
          }
          return report;
        } finally {
          if (token) await client.request("comparison.release", { token }, { projectId });
        }
      }
      case "graph-compare": {
        const [root, leftId, rightId] = args;
        if (!root || !leftId || !rightId) {
          throw new ServiceError("INVALID_REQUEST", "adept graph-compare PROJECT LEFT_ATTEMPT RIGHT_ATTEMPT");
        }
        const opened = await openProject(client, root);
        return await client.request("graph.compare", { leftId, rightId }, { projectId: opened.projectId });
      }
      case "graph-evidence":
      case "evidence": {
        const [root, attemptId] = args;
        if (!root || !attemptId) throw new ServiceError("INVALID_REQUEST", "adept evidence PROJECT ATTEMPT_ID");
        const opened = await openProject(client, root);
        return await client.request("graph.evidence.get", { attemptId }, { projectId: opened.projectId });
      }

      // --- Science Worker ---
      case "science-oscillator": {
        const [root, jsonArg] = args;
        if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept science-oscillator PROJECT JSON");
        const opened = await openProject(client, root);
        return await client.request("science.oscillator.run", JSON.parse(jsonArg), { projectId: opened.projectId });
      }
      case "science-cas": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept science-cas JSON");
        return await client.request("science.cas.verify", JSON.parse(args[0]));
      }
      case "science-units": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept science-units JSON");
        return await client.request("science.units.check", JSON.parse(args[0]));
      }

      // --- Project & Review (Unified over apps/server v1) ---
      case "inspect": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept inspect PROJECT");
        const opened = await openProject(client, args[0]);
        return await client.request("project.inspect", {}, { projectId: opened.projectId });
      }
      case "demo": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept demo PROJECT");
        const opened = await openProject(client, args[0]);
        return await client.request("project.demo", {}, { projectId: opened.projectId });
      }
      case "verify": {
        const jsonFlag = args.includes("--json");
        if (jsonFlag) cliForceJsonOutput = true;
        const positional = args.filter(a => a !== "--json");
        if (!positional[0] || positional.length !== 1) {
          throw new ServiceError("INVALID_REQUEST", "adept verify PROJECT [--json]");
        }
        const opened = await openProject(client, positional[0]);
        const verified = await client.request("journal.verify", {}, { projectId: opened.projectId });
        const projectsList = await client.request("host.projects.list");
        const entry = projectsList.projects.find(p => p.projectId === opened.projectId);
        const readOnly = entry?.readOnly === true;
        const readOnlyReason = entry?.readOnlyReason;
        if (readOnly && readOnlyReason === "EXTERNAL_DATA_MISSING") {
          cliExitCodeOverride = CLI_EXIT_RESTRICTED;
        }
        return jsonFlag
          ? {
              ...verified,
              version: 1,
              code: readOnly ? (readOnlyReason ?? "EXTERNAL_DATA_MISSING") : "OK",
              readOnly,
              ...(readOnly && readOnlyReason ? { readOnlyReason } : {}),
              counts: {
                objectsVerified: verified.objectsVerified,
                totalBytes: verified.totalBytes,
                replayedIntoIndex: verified.replayedIntoIndex,
              },
              warnings: readOnly
                ? [
                    {
                      code: "EXTERNAL_DATA_MISSING",
                      severity: "warning",
                      message: "Project has missing external dataset links and is locked read-only",
                    },
                  ]
                : [],
            }
          : verified;
      }
      case "rerun-verify": {
        const root = args.length >= 2 ? args[0] : process.cwd();
        const attemptId = args.length >= 2 ? args[1] : args[0];
        if (!attemptId) {
          throw new ServiceError("INVALID_REQUEST", "adept rerun-verify [PROJECT] ATTEMPT_ID");
        }
        const opened = await openProject(client, root);
        return await client.request("project.rerunVerify", { attemptId }, { projectId: opened.projectId });
      }
      case "worktree": {
        const [action, root, ...options] = args;
        if (action === "git-preview" && root && options.length === 1) {
          const { projectId } = await openProject(client, root);
          return await client.request("worktree.git.preview", { projectId, worktreeId: options[0] });
        }
        if (action === "git-confirm" && root && options.length === 3) {
          const { projectId } = await openProject(client, root);
          const [worktreeId, step, reviewDigest] = options;
          if (step !== "author" && step !== "experiment" && step !== "merge")
            throw new ServiceError("INVALID_REQUEST", "Unknown Git decision");
          return await client.request("worktree.git.confirm", {
            projectId,
            worktreeId,
            step,
            reviewDigest,
            requestId: randomUUID(),
          });
        }
        if (action === "checkpoints" && root && !options.length) {
          const { projectId } = await openProject(client, root);
          return await client.request("worktree.checkpoints", { projectId });
        }
        if (action === "apply-selection" && root && options.length === 1) {
          const { projectId } = await openProject(client, root);
          let selection: Record<string, unknown>;
          try {
            const parsed: unknown = JSON.parse(options[0]);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw new ServiceError("INVALID_REQUEST", "apply-selection expects a JSON object");
            }
            selection = parsed as Record<string, unknown>;
          } catch (e) {
            if (e instanceof ServiceError) throw e;
            throw new ServiceError("INVALID_REQUEST", "Invalid JSON for apply-selection");
          }
          return await client.request("worktree.apply", { ...selection, projectId, requestId: randomUUID() } as never);
        }
        if (action === "apply" && root && options.length >= 3) {
          const { projectId } = await openProject(client, root);
          const [worktreeId, reviewDigest, ...paths] = options;
          return await client.request("worktree.apply", {
            projectId,
            requestId: randomUUID(),
            worktreeId,
            reviewDigest,
            paths,
          });
        }
        if (action === "remove" && root && options.length === 2) {
          const { projectId } = await openProject(client, root);
          return await client.request("worktree.remove", {
            projectId,
            requestId: randomUUID(),
            worktreeId: options[0],
            snapshot: options[1],
          });
        }
        if (action === "restore" && root && options.length === 1) {
          const { projectId } = await openProject(client, root);
          return await client.request("worktree.restore", {
            projectId,
            requestId: randomUUID(),
            checkpointId: options[0],
          });
        }
        if (action === "diff" && root && options.length === 1) {
          const { projectId } = await openProject(client, root);
          return await client.request("worktree.diff", { projectId, worktreeId: options[0] });
        }
        if (!root || !["list", "preview", "create"].includes(action))
          throw new ServiceError(
            "INVALID_REQUEST",
            "adept worktree list|preview|create PROJECT [SHA256] [--include=PATH] [--exclude=PATH]",
          );
        const reviewDigest = action === "create" ? options.shift() : undefined;
        if (action === "create" && !reviewDigest)
          throw new ServiceError("INVALID_REQUEST", "Missing reviewed snapshot digest");
        const includeNew: string[] = [],
          excludeTracked: string[] = [];
        for (const option of options) {
          if (action !== "list" && option.startsWith("--include=")) includeNew.push(option.slice(10));
          else if (action !== "list" && option.startsWith("--exclude=")) excludeTracked.push(option.slice(10));
          else throw new ServiceError("INVALID_REQUEST", "Unexpected worktree argument");
        }
        const { projectId } = await openProject(client, root);
        if (action === "list") return await client.request("worktree.list", { projectId });
        if (reviewDigest)
          return await client.request("worktree.create", {
            projectId,
            requestId: randomUUID(),
            reviewDigest,
            includeNew,
            excludeTracked,
          });
        return await client.request("worktree.preview", { projectId, includeNew, excludeTracked });
      }
      case "lean": {
        const [action, root, attemptId, artifactId] = args;
        if (!root || !attemptId || !artifactId || args.length !== 4 || !["check", "latest"].includes(action))
          throw new ServiceError(
            "INVALID_REQUEST",
            "adept lean install | lake ROOT ENTRY CONFIG [MODULE...] | check|latest PROJECT ATTEMPT ARTIFACT",
          );
        const { projectId } = await openProject(client, root);
        const ev = await client.request("graph.evidence.get", { attemptId }, { projectId });
        const proof = ev.manifest.artifacts.find(a => a.artifactId === artifactId);
        if (proof?.kind !== "proof") throw new ServiceError("INVALID_REQUEST", "Expected a Lean proof");
        const target = { projectId, attemptId, artifactId, sourceDigest: proof.sourceDigest };
        return action === "latest"
          ? await client.request("science.lean.latest", target)
          : await client.request("science.lean.check", { ...target, requestId: randomUUID() });
      }
      case "skill": {
        if (args[0] === "fetch" && (args.length === 4 || (args.length === 5 && args[4] === "--allow-copy"))) {
          const { projectId } = await openProject(client, args[1]);
          return await client.request(
            "skill.library",
            { command: { kind: "preview", id: args[2], remote: args[3], allowCopy: args.length === 5 } },
            { projectId },
          );
        }
        if (args[0] === "activate" && args.length === 3) {
          const { projectId } = await openProject(client, args[1]);
          return await client.request(
            "skill.library",
            { command: { kind: "activate", reviewDigest: args[2] } },
            { projectId },
          );
        }
        const [action, root, skillId, version, digest, expected] = args;
        if (action === "portability" && root && args.length === 2) {
          const { projectId } = await openProject(client, root);
          const [catalog, pins, rules] = await Promise.all([
            client.request("skill.list", {}, { projectId }),
            client.request("skill.pins", {}, { projectId }),
            client.request("skill.policies", {}, { projectId }),
          ]);
          return { ...skillPortability(catalog.skills, pins, rules), issues: catalog.issues };
        }
        if ((action === "list" || action === "pins") && root && args.length === 2) {
          const { projectId } = await openProject(client, root);
          return await client.request(action === "list" ? "skill.list" : "skill.pins", {}, { projectId });
        }
        if (action === "units" && root && skillId && version?.trim() && digest && expected && args.length === 6) {
          const value = numberArg("VALUE", version);
          if (value === undefined) throw new ServiceError("INVALID_REQUEST", "VALUE must be a number");
          const { projectId } = await openProject(client, root);
          return await client.request("skill.runUnits", {
            projectId,
            requestId: randomUUID(),
            pinEventId: skillId,
            input: { value, fromUnit: digest, toUnit: expected },
          });
        }
        if (
          action === "pin" &&
          root &&
          skillId &&
          version &&
          digest &&
          expected &&
          (args.length === 6 || args.length === 7)
        ) {
          const { projectId } = await openProject(client, root);
          return await client.request("skill.pin", {
            projectId,
            requestId: randomUUID(),
            pin: { sourceId: args[6] ?? "project", skillId, version, digest },
            expectedEventId: expected === "new" ? null : expected,
          });
        }
        throw new ServiceError(
          "INVALID_REQUEST",
          "adept skill list|pins|portability PROJECT, pin PROJECT ID VERSION SHA256 new|PREVIOUS_EVENT_ID [SOURCE_ID], or units PROJECT PIN_EVENT_ID VALUE FROM TO",
        );
      }
      case "environment": {
        if (args.length !== 2 || args[0] !== "list")
          throw new ServiceError("INVALID_REQUEST", "adept environment list PROJECT");
        const { projectId } = await openProject(client, args[1]);
        return await client.request("environment.list", { projectId });
      }
      case "notebook": {
        if (!args.length) return await client.request("project.notebook");
        const [action, root, versionId, option, ...rest] = args;
        if (!root)
          throw new ServiceError(
            "INVALID_REQUEST",
            "adept notebook import|export|history|run|live|session|runs|result|capture|parameter|propose|cancel PROJECT ...",
          );
        const { projectId } = await openProject(client, root);
        if (action === "session" && !versionId) return await client.request("notebook.session", { projectId });
        if (action === "history" && !versionId) return await client.request("notebook.history", { projectId });
        if (action === "cancel" && versionId && !option)
          return await client.request("notebook.cancel", { projectId, runId: versionId });
        if (action === "runs" && versionId && !option)
          return await client.request("notebook.runs", { projectId, versionId });
        if (
          action === "propose" &&
          versionId &&
          option &&
          (!rest.length || (rest.length === 2 && rest[0] === "--replaces"))
        )
          return await client.request("notebook.propose", {
            replaces: rest[1],
            projectId,
            versionId,
            runId: option,
            requestId: randomUUID(),
          });
        if (action === "parameter" && versionId && option && rest.length === 4 && /^[1-9][0-9]*$/.test(rest[1])) {
          const [name, cell, variable, raw] = rest;
          const position = Number(cell) - 1;
          const run = await client.request("notebook.result", { projectId, versionId, runId: option });
          const widget = run.controls?.find(c => c.position === position && c.widget.variable === variable)?.widget;
          if (!widget) throw new ServiceError("INVALID_REQUEST", "No matching widget at this cell");
          let value: unknown;
          try {
            value = JSON.parse(raw);
          } catch {
            throw new ServiceError("INVALID_REQUEST", "Expected a compatible JSON parameter value");
          }
          const updated = widgetControl.safeParse({ ...widget, value });
          if (!updated.success)
            throw new ServiceError("INVALID_REQUEST", "Expected a compatible JSON parameter value for " + widget.kind);
          return await client.request("notebook.capture", {
            projectId,
            versionId,
            runId: option,
            name,
            requestId: randomUUID(),
            parameter: {
              position,
              widget: updated.data,
            },
          });
        }
        if (action === "capture" && versionId && option && rest.length <= 1)
          return await client.request("notebook.capture", {
            name: rest[0],
            projectId,
            versionId,
            runId: option,
            requestId: randomUUID(),
          });
        if (action === "result" && versionId && option && !rest.length)
          return await client.request("notebook.result", { projectId, versionId, runId: option });
        const useMathlib = action === "run" && option === "lean4" && rest[0] === "--mathlib";
        const cellArgs = useMathlib ? rest.slice(1) : rest;
        if (
          (action === "run" || (action === "live" && option !== "lean4" && cellArgs.length === 2)) &&
          versionId &&
          (option === "python" || option === "lean4" || option === "r" || option === "julia") &&
          cellArgs.length &&
          (action === "live" ? cellArgs.slice(0, 1) : cellArgs).every(v => /^[1-9][0-9]*$/.test(v))
        ) {
          const inventory = await client.request("environment.list", { projectId });
          if (!inventory.trusted)
            throw new ServiceError("UNAUTHORIZED", "Notebook execution requires a trusted project");
          const profile = inventory.profiles.find(p => p.engine === option);
          if (profile?.state !== "installed")
            throw new ServiceError("INVALID_REQUEST", "Check adept environment list PROJECT");
          return await client.request("notebook.run", {
            profileDigest: profile.profileDigest,
            projectId,
            versionId,
            engine: option,
            ...(useMathlib ? { mathlib: true } : {}),
            ...(action === "live"
              ? { live: { after: cellArgs[1] === "new" ? null : cellArgs[1] }, positions: [Number(cellArgs[0]) - 1] }
              : { positions: cellArgs.map(n => Number(n) - 1) }),
            requestId: randomUUID(),
          });
        }
        if (action === "import" && versionId && !option) {
          const file = path.resolve(versionId);
          const info = fs.statSync(file);
          if (!info.isFile() || info.size > notebookLimit)
            throw new ServiceError("INVALID_REQUEST", "Expected a notebook up to 16 MiB");
          const bytes = fs.readFileSync(file);
          inspectNotebook(bytes);
          const uploadId = randomUUID();
          try {
            for (let offset = 0; offset < bytes.length; offset += notebookChunk)
              await client.request("notebook.upload", {
                projectId,
                uploadId,
                offset,
                base64: bytes.subarray(offset, offset + notebookChunk).toString("base64"),
              });
            return await client.request("notebook.save", {
              projectId,
              uploadId,
              requestId: randomUUID(),
              notebookId: randomUUID(),
              name: path.basename(file),
              size: bytes.length,
              digest: digest(bytes),
              previous: null,
            });
          } finally {
            await client.request("notebook.discard", { projectId, uploadId }).catch(() => {});
          }
        }
        if (action === "export" && versionId && option && !rest.length) {
          const version = (await client.request("notebook.history", { projectId })).find(v => v.eventId === versionId);
          if (!version) throw new ServiceError("INVALID_REQUEST", "Unknown notebook version");
          const bytes = Buffer.alloc(version.size);
          for (let offset = 0; offset < version.size; offset += notebookChunk)
            Buffer.from(
              await client.request("notebook.read", { projectId, eventId: versionId, offset }),
              "base64",
            ).copy(bytes, offset);
          if (digest(bytes) !== version.digest) throw new ServiceError("CORRUPT_STORE", "Notebook digest mismatch");
          fs.writeFileSync(path.resolve(option), bytes, { flag: "wx" });
          return version;
        }
        throw new ServiceError(
          "INVALID_REQUEST",
          "Expected notebook command. For execution use run PROJECT VERSION python|lean4|r|julia CELL_NUMBER ...",
        );
      }
      case "export": {
        let jsonFlag = false;
        let gitBundle = false;
        let formatFlag: "json" | "adept" | undefined;
        const includeDatasets: string[] = [];
        const positional: string[] = [];

        for (let i = 0; i < args.length; i++) {
          const a = args[i];
          if (a === "--json") {
            jsonFlag = true;
            cliForceJsonOutput = true;
          } else if (a === "--git-bundle") {
            gitBundle = true;
          } else if (a === "--include-dataset") {
            const val = args[++i];
            if (!val) throw new ServiceError("INVALID_REQUEST", "Missing value for --include-dataset ID@REV");
            includeDatasets.push(val);
          } else if (a.startsWith("--include-dataset=")) {
            includeDatasets.push(a.slice("--include-dataset=".length));
          } else if (a === "--format") {
            const val = args[++i];
            if (val !== "json" && val !== "adept") {
              throw new ServiceError("INVALID_REQUEST", "Expected --format json|adept");
            }
            formatFlag = val;
          } else if (a.startsWith("--format=")) {
            const val = a.slice("--format=".length);
            if (val !== "json" && val !== "adept") {
              throw new ServiceError("INVALID_REQUEST", "Expected --format json|adept");
            }
            formatFlag = val;
          } else if (a.startsWith("--")) {
            throw new ServiceError("INVALID_REQUEST", `Unknown export option: ${a}`);
          } else {
            positional.push(a);
          }
        }

        const [root, dest] = positional;
        if (!root || !dest || positional.length !== 2) {
          throw new ServiceError(
            "INVALID_REQUEST",
            "adept export PROJECT FILE.adept [--include-dataset ID@REV] [--git-bundle] [--format json|adept] [--json]",
          );
        }

        const resolvedDest = path.resolve(dest);
        const useLegacyJson =
          formatFlag === "json" ||
          (formatFlag === undefined &&
            resolvedDest.toLowerCase().endsWith(".json") &&
            !gitBundle &&
            includeDatasets.length === 0);

        const opened = await openProject(client, root);
        if (useLegacyJson) {
          const res = await client.request("project.export", { dest: resolvedDest }, { projectId: opened.projectId });
          return jsonFlag
            ? {
                version: 2,
                code: "OK",
                exported: res.exported,
                format: "json",
                projectId: opened.projectId,
                warnings: [],
              }
            : res;
        }

        const gitOpt = gitBundle ? { mode: "bundle" as const } : undefined;
        let plan = await client.request("project.transfer.plan", {
          direction: "export",
          sourceProjectId: opened.projectId,
          localDestPath: resolvedDest,
          options: {
            format: "adept",
            ...(gitOpt ? { git: gitOpt } : {}),
          },
        });

        if (includeDatasets.length > 0) {
          const externalData: ExternalDataChoice[] = [];
          for (const spec of includeDatasets) {
            const at = spec.lastIndexOf("@");
            if (at <= 0 || at === spec.length - 1) {
              throw new ServiceError("INVALID_REQUEST", `Expected --include-dataset ID@REV, got: ${spec}`);
            }
            const datasetId = spec.slice(0, at);
            const revStr = spec.slice(at + 1);
            if (!/^[1-9]\d*$/.test(revStr)) {
              throw new ServiceError("INVALID_REQUEST", `Invalid dataset revision in --include-dataset: ${spec}`);
            }
            const revision = Number(revStr);
            const found = plan.externalDatasets.find(d => d.datasetId === datasetId && d.revision === revision);
            if (!found) {
              throw new ServiceError("INVALID_REQUEST", `External dataset revision not found in project: ${spec}`);
            }
            externalData.push({
              datasetId: found.datasetId,
              revision: found.revision,
              digest: found.digest,
              mode: "embed",
            });
          }
          plan = await client.request("project.transfer.plan", {
            direction: "export",
            sourceProjectId: opened.projectId,
            localDestPath: resolvedDest,
            options: {
              format: "adept",
              externalData,
              ...(gitOpt ? { git: gitOpt } : {}),
            },
          });
        }

        const started = await client.request("project.transfer.start", {
          planId: plan.planId,
          planDigest: plan.planDigest,
          requestId: randomUUID(),
          localDestPath: resolvedDest,
        });

        const finalProgress = await waitForTransferCompletion(client, started);
        if (finalProgress.state === "cancelled") {
          throw new ServiceError("CANCEL_BLOCKED", finalProgress.errorMessage || "Export cancelled", {
            cancelled: true,
          });
        }
        if (finalProgress.state === "failed") {
          throw new ServiceError(
            (finalProgress.errorCode as FailureCode | undefined) || "SERVICE_ERROR",
            finalProgress.errorMessage || "Export failed",
          );
        }

        const report = await client.request("project.transfer.report", { operationId: started.operationId });
        return {
          version: 1,
          code: "OK",
          exported: resolvedDest,
          format: "adept",
          projectId: report.projectId,
          sequence: report.sequence,
          ...(report.archiveSha256 ? { hash: report.archiveSha256 } : {}),
          ...(report.archiveBytes ? { bytes: report.archiveBytes } : {}),
          counts: {
            objectsVerified: report.objectsVerified,
            entriesVerified: report.entriesVerified,
          },
          warnings: report.issues,
          report,
        };
      }
      case "accept":
      case "reject": {
        const [root, candidate, expectedTarget, expectedAccepted, requestId, reason] = args;
        // FUN-02 (#79): the host refuses a rejection without a reason (INVALID_REQUEST), and an acceptance with one.
        if (!root)
          throw new ServiceError(
            "INVALID_REQUEST",
            `adept ${cmd} PROJECT CANDIDATE TARGET ACCEPTED REQ_ID${cmd === "reject" ? " REASON" : ""}`,
          );
        const opened = await openProject(client, root);
        return await client.request(
          "review.submit",
          {
            projectId: opened.projectId,
            bindingId,
            requestId,
            decision: cmd === "accept" ? "Accepted" : "Rejected",
            candidate,
            expectedTarget,
            expectedAccepted: expectedAccepted === "null" ? null : expectedAccepted,
            ...(reason !== undefined ? { reason } : {}),
          },
          { projectId: opened.projectId, requestId },
        );
      }
      case "withdraw": {
        const [root, candidate, expectedTarget, expectedAccepted, requestId, withdrawnEventId, reason] = args;
        // #110: the event ID is that of the decision, from its receipt.
        if (!root || !withdrawnEventId || !reason)
          throw new ServiceError(
            "INVALID_REQUEST",
            "adept withdraw PROJECT CANDIDATE TARGET ACCEPTED REQ_ID DECISION_EVENT_ID REASON",
          );
        const opened = await openProject(client, root);
        return await client.request(
          "review.withdraw",
          {
            projectId: opened.projectId,
            bindingId,
            requestId,
            candidate,
            withdrawnEventId,
            expectedTarget,
            expectedAccepted: expectedAccepted === "null" ? null : expectedAccepted,
            reason,
          },
          { projectId: opened.projectId, requestId },
        );
      }
      case "review":
      case "review-submit": {
        const [root, jsonArg] = args;
        if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept review-submit PROJECT JSON");
        // The user's JSON: the host checks it.
        let payload: Omit<RpcParamsOf<"review.submit">, "projectId"> & { projectId?: string };
        try {
          payload = JSON.parse(jsonArg);
        } catch {
          throw new ServiceError("INVALID_REQUEST", "Expected a JSON review command");
        }
        const opened = await openProject(client, root);
        return await client.request(
          "review.submit",
          { ...payload, projectId: payload.projectId ?? opened.projectId },
          { projectId: opened.projectId, requestId: payload.requestId },
        );
      }
      case "review-record": {
        const [root, jsonArg] = args;
        if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept review-record PROJECT JSON");
        const opened = await openProject(client, root);
        return await client.request("review.record", JSON.parse(jsonArg), { projectId: opened.projectId });
      }
      case "objection-decide": {
        const [root, jsonArg] = args;
        if (!root || !jsonArg) throw new ServiceError("INVALID_REQUEST", "adept objection-decide PROJECT JSON");
        const opened = await openProject(client, root);
        return await client.request("review.objection.decide", JSON.parse(jsonArg), { projectId: opened.projectId });
      }
      case "receipt": {
        const [root, requestId, explicitProjectId] = args;
        if (!root) throw new ServiceError("INVALID_REQUEST", "adept receipt PROJECT REQUEST_ID");
        const opened = await openProject(client, root);
        if (explicitProjectId && explicitProjectId !== opened.projectId) {
          throw new ServiceError("PROJECT_MISMATCH", "Project id mismatch");
        }
        return await client.request("journal.receipt", { requestId }, { projectId: opened.projectId });
      }
      case "subscribe": {
        const [root, afterArg, explicitProjectId] = args;
        if (!root) throw new ServiceError("INVALID_REQUEST", "adept subscribe PROJECT AFTER_SEQ [PROJECT_ID]");
        if (!/^\d+$/.test(afterArg || "")) {
          throw new ServiceError("INVALID_REQUEST", "Invalid subscribe sequence: " + afterArg);
        }
        const opened = await openProject(client, root);
        if (explicitProjectId && explicitProjectId !== opened.projectId) {
          throw new ServiceError("PROJECT_MISMATCH", "Project id mismatch");
        }
        return await client.request(
          "journal.subscribe",
          { afterSequence: numbers.AFTER_SEQ },
          { projectId: opened.projectId },
        );
      }

      // --- Execution & Sandbox ---
      case "sandbox-probe": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept sandbox-probe PROJECT");
        const opened = await openProject(client, args[0]);
        return await client.request("exec.sandbox.probe", {}, { projectId: opened.projectId });
      }
      case "run": {
        const [root, specArg, workspaceRoot] = args;
        if (!root || !specArg)
          throw new ServiceError("INVALID_REQUEST", "adept run PROJECT SPEC_JSON [WORKSPACE_ROOT]");
        // The user's JSON: the host checks it.
        let spec: ScriptRunSpec;
        try {
          spec = JSON.parse(specArg);
        } catch {
          throw new ServiceError("INVALID_REQUEST", "Expected a JSON script run specification");
        }
        const opened = await openProject(client, root);
        return await client.request(
          "exec.run.start",
          { spec, ...(workspaceRoot ? { workspaceRoot: path.resolve(workspaceRoot) } : {}) },
          { projectId: opened.projectId },
        );
      }
      case "run-status": {
        const [root, attemptId] = args;
        if (!root || !attemptId) throw new ServiceError("INVALID_REQUEST", "adept run-status PROJECT ATTEMPT_ID");
        const opened = await openProject(client, root);
        return await client.request("exec.run.status", { attemptId }, { projectId: opened.projectId });
      }
      case "run-logs": {
        const [root, attemptId, stream] = args;
        if (!root || !attemptId)
          throw new ServiceError("INVALID_REQUEST", "adept run-logs PROJECT ATTEMPT_ID [STREAM] [OFFSET] [MAX]");
        const opened = await openProject(client, root);
        return await client.request(
          "exec.run.logs",
          {
            attemptId,
            // The host refuses any other name.
            stream: (stream || "stdout") as LogStreamName,
            byteOffset: numbers.OFFSET ?? 0,
            maxBytes: numbers.MAX ?? 65536,
          },
          { projectId: opened.projectId },
        );
      }
      case "run-cancel": {
        const [root, attemptId] = args;
        if (!root || !attemptId) throw new ServiceError("INVALID_REQUEST", "adept run-cancel PROJECT ATTEMPT_ID");
        const opened = await openProject(client, root);
        return await client.request("exec.run.cancel", { attemptId }, { projectId: opened.projectId });
      }

      // --- Log Benchmark Jobs (P0/V-07) ---
      case "load": {
        const [root] = args;
        if (!root) throw new ServiceError("INVALID_REQUEST", "adept load PROJECT [COUNT] [DELAY]");
        const opened = await openProject(client, root);
        return await client.request(
          "jobs.load",
          { count: numbers.COUNT ?? 100000, delay: numbers.DELAY ?? 5 },
          { projectId: opened.projectId },
        );
      }
      case "job": {
        if (!args[0]) throw new ServiceError("INVALID_REQUEST", "adept job PROJECT");
        const opened = await openProject(client, args[0]);
        return await client.request("jobs.status", {}, { projectId: opened.projectId });
      }
      case "lines": {
        const [root, jobId] = args;
        if (!root || !jobId) throw new ServiceError("INVALID_REQUEST", "adept lines PROJECT JOB_ID [FROM] [LIMIT]");
        const opened = await openProject(client, root);
        return await client.request(
          "jobs.lines",
          { jobId, from: numbers.FROM ?? 0, limit: numbers.LIMIT ?? 2000 },
          { projectId: opened.projectId },
        );
      }
      case "cancel": {
        const [root, jobId] = args;
        if (!root || !jobId) throw new ServiceError("INVALID_REQUEST", "adept cancel PROJECT JOB_ID");
        const opened = await openProject(client, root);
        return await client.request("jobs.cancel", { jobId }, { projectId: opened.projectId });
      }

      // --- Secrets, Host Config & Harness Conformance (V-06.2) ---
      case "secret": {
        const [sub, envRef] = args;
        if (sub === "status") {
          return await client.request("keychain.status", {});
        }
        if (sub === "set") {
          if (!envRef) throw new ServiceError("INVALID_REQUEST", "adept secret set ENV_REF");
          // The prompt shows the name, so it is checked first: it may be a secret entered in the wrong place.
          const value = await readSecretFromStdin(validateEnvRef(envRef));
          if (!value) throw new ServiceError("INVALID_REQUEST", "Secret value must be non-empty");
          return await client.request("keychain.setLocal", { envRef, value });
        }
        if (sub === "delete") {
          if (!envRef) throw new ServiceError("INVALID_REQUEST", "adept secret delete ENV_REF");
          return await client.request("keychain.deleteLocal", { envRef });
        }
        throw new ServiceError("INVALID_REQUEST", "adept secret <status|set|delete> [ENV_REF]");
      }
      case "config": {
        const [sub, patchJson] = args;
        if (sub === "get") {
          return await client.request("host.config.get", {});
        }
        if (sub === "set") {
          if (!patchJson) throw new ServiceError("INVALID_REQUEST", "adept config set PATCH_JSON");
          let patch: HostConfigPatch;
          try {
            patch = JSON.parse(patchJson);
          } catch {
            throw new ServiceError("INVALID_REQUEST", "Expected a JSON object for config patch");
          }
          return await client.request("host.config.update", { patch });
        }
        throw new ServiceError("INVALID_REQUEST", "adept config <get|set> [PATCH_JSON]");
      }
      case "harness-conformance": {
        const [profileId] = args;
        if (!profileId) throw new ServiceError("INVALID_REQUEST", "adept harness-conformance PROFILE_ID");
        return await client.request("harness.conformance.run", { profileId });
      }

      default:
        throw new ServiceError("INVALID_REQUEST", "Unknown command: " + cmd);
    }
  } finally {
    client.close();
  }
}

async function readSecretFromStdin(envRef: string): Promise<string> {
  if (!process.stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks)
      .toString("utf8")
      .replace(/[\r\n]+$/, "");
  }
  return await new Promise<string>((resolve, reject) => {
    process.stderr.write(`Enter secret value for ${envRef} (input hidden): `);
    let value = "";
    const stdin = process.stdin;
    stdin.setRawMode?.(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const onData = (ch: string) => {
      if (ch === "\r" || ch === "\n") {
        stdin.setRawMode?.(false);
        stdin.pause();
        stdin.off("data", onData);
        process.stderr.write("\n");
        resolve(value);
      } else if (ch === "\u0003") {
        stdin.setRawMode?.(false);
        stdin.pause();
        stdin.off("data", onData);
        process.stderr.write("\n");
        reject(new ServiceError("INVALID_REQUEST", "Secret input cancelled"));
      } else if (ch === "\u007f" || ch === "\b") {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

async function waitForTransferCompletion(client: HostClient, initial: TransferProgress): Promise<TransferProgress> {
  if (initial.state === "completed" || initial.state === "cancelled" || initial.state === "failed") {
    return initial;
  }
  const operationId = initial.operationId;
  return await new Promise<TransferProgress>((resolve, reject) => {
    let settled = false;
    let pollTimer: NodeJS.Timeout | undefined;
    const finish = (value?: TransferProgress, err?: unknown) => {
      if (settled) return;
      settled = true;
      clearInterval(pollTimer);
      unsub();
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
      if (err !== undefined) reject(err);
      else resolve(value!);
    };
    const inspectProgress = (p: TransferProgress | null) => {
      if (!p || p.operationId !== operationId) return;
      if (p.state === "completed" || p.state === "cancelled" || p.state === "failed") {
        finish(p);
      }
    };
    const onSignal = () => {
      void client.request("project.transfer.cancel", { operationId }).catch(() => {});
    };
    const unsub = client.onAnyEvent(frame => {
      if (frame.topic !== TRANSFER_PROGRESS_TOPIC || frame.streamId !== operationId) return;
      inspectProgress(frame.payload as TransferProgress);
    });
    process.once("SIGINT", onSignal);
    process.once("SIGTERM", onSignal);
    pollTimer = setInterval(() => {
      void client
        .request("project.transfer.status", { operationId })
        .then(res => inspectProgress(res.operation))
        .catch(err => finish(undefined, err));
    }, 100);
  });
}

try {
  if (!command) throw new ServiceError("INVALID_REQUEST", "adept COMMAND [PROJECT] [ARGUMENTS]");
  const result = await runCommand(command, rest);
  if (command !== "restore" || cliForceJsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  }
  if (cliExitCodeOverride !== undefined) {
    process.exitCode = cliExitCodeOverride;
  } else {
    process.exitCode = CLI_EXIT_OK;
  }
} catch (error) {
  const failure = failureOf(error, "TRANSPORT_ERROR");
  const isCancelled =
    failure.code === "CANCEL_BLOCKED" && (failure.details as { cancelled?: boolean } | undefined)?.cancelled === true;
  console.error(JSON.stringify(failure));
  process.exitCode = isCancelled ? CLI_EXIT_CANCELLED : CLI_EXIT_ERROR;
}
