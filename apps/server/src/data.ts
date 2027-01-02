import { transferredSkills } from "../../../packages/domain/src/skill-selection.ts";
import fs from "node:fs";
import { AsyncLocalStorage } from "node:async_hooks";
type Job = {
  id: string;
  state: "running" | "done" | "cancelled" | "failed";
  rows: number;
  controller: AbortController;
  child?: ReturnType<typeof spawn>;
  /** The name that the client gave it: an `operationKey`, or the token of an import. */
  token?: string;
  /** The host has cancelled it because it stops, and not a client. */
  hostStopped?: boolean;
  /** Ends with the operation, whatever its outcome is: its last event is in the journal by then. */
  ended: Promise<void>;
};
const running = new AsyncLocalStorage<Job>();
const checkCancel = () => running.getStore()?.controller.signal.throwIfAborted();
export function hasActiveData(p: Project) {
  return jobs.get(p)?.state === "running" || waiting.some(w => w.projects.includes(p));
}
/** The projects whose host stops. They get no new operation: nobody would wait for its end. */
const stopping = new WeakSet<Project>();
async function track<T>(p: Project, fn: () => Promise<T>, token?: string) {
  if (stopping.has(p)) throw new ServiceError("TRANSPORT_ERROR", "The host is stopping");
  if (jobs.get(p)?.state === "running") invalid("Operation running");
  const { promise: ended, resolve: end } = Promise.withResolvers<void>();
  const job: Job = { id: uid(), state: "running", rows: 0, controller: new AbortController(), token, ended };
  jobs.set(p, job);
  try {
    const result = await running.run(job, fn);
    job.state = "done";
    return result;
  } catch (err) {
    job.state = job.controller.signal.aborted ? "cancelled" : "failed";
    throw err;
  } finally {
    end();
  }
}
/**
 * Cancels the operation on the tables of `p` because the host stops, and waits for its end until `deadline`
 * (`performance.now()` time). One that a client has cancelled already keeps that reason. Then the files go that only this
 * host knows: the uploads and the prepared comparisons. It never throws: a calibration that does not end in time gets no
 * end here, and the next opening of the project marks it unknown.
 */
export async function cancelDataForHostStop(p: Project, deadline: number) {
  stopping.add(p);
  for (const request of waiting) if (request.projects.includes(p)) request.cancelled = true;
  const job = jobs.get(p);
  if (job?.state === "running") {
    if (!job.controller.signal.aborted) {
      job.hostStopped = true;
      job.controller.abort();
    }
    // Python has nothing to save: what it writes is a temporary file until it has ended.
    job.child?.kill("SIGKILL");
    await endsWithin(job.ended, deadline - performance.now());
  }
  const files: string[] = [];
  for (const [token, upload] of uploads) {
    if (upload.project !== p) continue;
    uploads.delete(token);
    if (!upload.local) files.push(upload.file);
  }
  const prepared = comparisons.get(p);
  for (const { db } of prepared?.values() ?? []) files.push(db);
  prepared?.clear();
  await Promise.all(files.map(discard));
}
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";

import { Project } from "../../../packages/storage/src/index.ts";
import {
  canonical,
  digest,
  failureOf,
  logFailure,
  scientificTableSchema,
  ServiceError,
  type FileProblem,
  type ImportProblem,
  type FailureCode,
  type CalibrationReport,
  type DatasetDescriptor,
  type ScienceEnvironment,
  type TableSource,
  type TypedArtifactRef,
} from "../../../packages/contracts/src/index.ts";
import { field } from "../../../packages/harness/src/json-field.ts";
import {
  assertProjectWritable,
  linkDataFile,
  linkedDataFile,
  refreshProjectReadOnlyState,
  resolvedExternalDataFile,
} from "./dataLinks.ts";
import type { RpcParams, RpcResult } from "./rpc-params.ts";
import { endsWithin } from "../../../packages/execution/src/index.ts";
import { REQUEST_PER_FILE, ScienceWorkerClient } from "../../../packages/science/src/index.ts";

const worker = new ScienceWorkerClient();
const script = path.join(path.dirname(worker.workerPath), "table_worker.py");
const fp = fs.promises;
const uid = () => randomUUID();
function invalid(msg: string): never {
  throw new ServiceError("INVALID_REQUEST", msg);
}
export function cas(p: Project, h: string) {
  if (!/^[a-f0-9]{64}$/.test(h)) invalid("Digest");
  return path.join(p.dir, "objects", "sha256", h.slice(0, 2), h);
}
// A fixed buffer bounds native allocations even if GC is delayed during multi-GiB transfers.
export async function hash(file: string, dest?: string) {
  const h = createHash("sha256");
  const input = await fp.open(file, "r");
  try {
    const output = dest ? await fp.open(dest, "wx") : undefined;
    try {
      const buf = Buffer.allocUnsafe(64 * 1024);
      for (;;) {
        checkCancel();
        const { bytesRead } = await input.read(buf, 0, buf.length, null);
        if (!bytesRead) break;
        h.update(buf.subarray(0, bytesRead));
        if (output)
          for (let offset = 0; offset < bytesRead;) {
            const { bytesWritten } = await output.write(buf, offset, bytesRead - offset, null);
            if (!bytesWritten) throw Error("Short write");
            offset += bytesWritten;
          }
      }
      if (output) await output.sync();
    } finally {
      await output?.close();
    }
  } finally {
    await input.close();
  }
  return h.digest("hex");
}
async function copy(src: string, dest: string) {
  await fp.mkdir(path.dirname(dest), { recursive: true });
  return hash(src, dest);
}
/** Refuses a file that the user has chosen. The window has a text of its own for the problem. */
function wrongFile(fileProblem: FileProblem["fileProblem"], message: string, file: string): never {
  const details: FileProblem = { fileProblem, file: path.basename(file) };
  throw new ServiceError("INVALID_REQUEST", message, details);
}
function wrongImport(
  importProblem: ImportProblem["importProblem"],
  message: string,
  extra?: Omit<ImportProblem, "importProblem">,
): never {
  const details: ImportProblem = { importProblem, ...extra };
  throw new ServiceError("INVALID_REQUEST", message, details);
}
function classifyTableWorkerError(message: string): ImportProblem | undefined {
  if (message === "No data" || message === "Empty table") return { importProblem: "empty_table" };
  if (message === "Line too long") return { importProblem: "line_too_long" };
  const widthMatch = /^Row (\d+): invalid width$/.exec(message);
  if (widthMatch) return { importProblem: "row_width", row: Number(widthMatch[1]) };
  const cellMatch = /^Row (\d+), ([^:]+): expected (\S+)$/.exec(message);
  if (cellMatch) {
    return {
      importProblem: "invalid_cell",
      row: Number(cellMatch[1]),
      column: cellMatch[2],
      expectedType: cellMatch[3],
    };
  }
  if (/UnicodeDecodeError|codec can't decode|invalid continuation byte/i.test(message)) {
    return { importProblem: "invalid_encoding" };
  }
  if (
    /^(Delimiter|Invalid table schema|Inconsistent keys|Expected table object|Trailing JSON|Expected |Nested cell|Unsafe integer|Non-finite|Type)/.test(
      message,
    ) ||
    /JSONDecodeError/i.test(message)
  ) {
    return { importProblem: "invalid_format" };
  }
  return undefined;
}
async function runImport<T>(p: Project, args: WorkerArgs): Promise<T> {
  try {
    return await run<T>(p, args);
  } catch (error) {
    if (error instanceof ServiceError && error.failure.code === "INVALID_REQUEST" && !error.failure.details) {
      const classified = classifyTableWorkerError(error.failure.message);
      if (classified) {
        const { importProblem, ...extra } = classified;
        wrongImport(importProblem, error.failure.message, extra);
      }
    }
    throw error;
  }
}
const inTheWay = (file: string) => wrongFile("exists", "File exists: " + path.basename(file), file);
/** Removes a file that the host has made itself. If that fails, the result of the command is still the one to report. */
const discard = (file: string) =>
  fp.rm(file, { force: true }).catch(err => logFailure("FILE_NOT_REMOVED", `${file} is left over`, err));
/**
 * Gives finished files their names, all of them or none. A name that is taken is refused: a rename would replace that
 * file. Each pair is the temporary file, which stays, and the name.
 */
async function placeNew(files: [temp: string, dest: string][]) {
  const placed: string[] = [];
  try {
    for (const [temp, dest] of files) {
      // Not every file system has hard links, for example exFAT.
      await fp.link(temp, dest).catch(() => fp.copyFile(temp, dest, fs.constants.COPYFILE_EXCL));
      placed.push(dest);
    }
  } catch (error) {
    for (const file of placed) await discard(file);
    if ((error as NodeJS.ErrnoException).code === "EEXIST") inTheWay(files[placed.length][1]);
    throw error;
  }
}
/** Stores the file under its digest. `accept` gets the digest before anything is stored, and can throw to refuse it. */
export async function publish(p: Project, src: string, packaged = true, accept?: (digest: string) => void) {
  const tmp = path.join(p.dir, uid() + ".part");
  try {
    const h = packaged ? await copy(src, tmp) : await hash(src);
    accept?.(h);
    if (packaged) {
      const dest = cas(p, h);
      await fp.mkdir(path.dirname(dest), { recursive: true });
      if (!fs.existsSync(dest)) await fp.rename(tmp, dest);
      if ((await hash(dest)) !== h) throw new ServiceError("CORRUPT_STORE", "Digest mismatch");
    }
    return h;
  } finally {
    await fp.rm(tmp, { force: true });
  }
}
const jobs = new WeakMap<Project, Job>();
const UUID = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const stagingFile = new RegExp(`^(${UUID}\\.(upload|part)|diff-${UUID}\\.sqlite)$`);
const tableFile = new RegExp(`^${UUID}\\.csv$`);
/** How the tables begin that a calibration and its sample write next to the journal. */
const tableHeads = ["id,x,y,sigma,fit,residual\r\n", "V,K,sigma\n"];
/** Whether the file begins as such a table does. One that was cut off in its first line does so too. */
function isStagingTable(file: string) {
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(64);
    const start = buffer.toString("latin1", 0, fs.readSync(fd, buffer, 0, buffer.length, 0));
    return tableHeads.some(head => start.startsWith(head) || head.startsWith(start));
  } finally {
    fs.closeSync(fd);
  }
}
// Call once after acquiring the project writer lock. A crashed browser upload
// or an abandoned staging copy is never part of a committed dataset. A calibration
// that the host did not finish gets its end in the journal, as reconcile() does for a script.
export function recoverDataStaging(p: Project) {
  for (const [attemptId, job] of p.jobs)
    if (isCalibration(job.bindingId) && !p.results.has(attemptId) && !p.terminals.has(attemptId))
      p.commit({
        requestId: `reconcile/${attemptId}/unknown`,
        type: "AttemptTerminal",
        data: {
          attempt: attemptId,
          outcome: "unknown",
          exitCode: null,
          signal: null,
          reason: "The host stopped before the calibration ended; start a new attempt ID to rerun",
        },
      });
  for (const entry of fs.readdirSync(p.dir, { withFileTypes: true })) {
    const file = path.join(p.dir, entry.name);
    try {
      if (entry.isFile() && (stagingFile.test(entry.name) || (tableFile.test(entry.name) && isStagingTable(file))))
        fs.rmSync(file, { force: true });
    } catch {
      // On Windows the Python of the host that crashed may still have it open. The next opening tries again.
    }
  }
}
const uploads = new Map<string, { project: Project; file: string; local: boolean }>();
type Block = { digest: string; bytes: number; rows: number };
// A request to the table worker (packages/science/python/table_worker.py). The host builds each one, and `query`
// carries the client's params on. The worker is part of ADEPT, so its reply is typed by the action, as
// ScienceWorkerClient.call() does.
type WorkerArgs = { action: string; db?: string; [key: string]: unknown };
// The reply of the worker's "fit" action (fit() in table_worker.py).
type FitReport = CalibrationReport & { points: number[][] };
/** `before` gets the versions that the process has loaded. Its work starts when that returns, and not at all if it throws. */
function run<T = unknown>(
  p: Project,
  args: WorkerArgs,
  before?: (environment: ScienceEnvironment) => void,
): Promise<T> {
  if (!running.getStore()) return track(p, () => run<T>(p, args, before));
  checkCancel();
  const files = before ? ["-c", REQUEST_PER_FILE, worker.workerPath, script] : [script];
  const child = spawn(worker.pythonBin, ["-I", "-X", "utf8", ...files], {
    windowsHide: true,
    env: {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([key]) =>
          /^(path|systemroot|windir|temp|tmp|tmpdir|home|userprofile|localappdata|appdata|lang|lc_all|virtual_env|ld_library_path)$/i.test(
            key,
          ),
        ),
      ),
      OPENBLAS_NUM_THREADS: "1",
      MKL_NUM_THREADS: "1",
    },
  });
  const job = running.getStore()!;
  job.child = child;
  return new Promise((resolve, reject) => {
    let buf = "",
      err = "",
      first = before;
    child.stdout.on("data", b => {
      buf += b;
      if (buf.length > 12000000) child.kill();
      const start = first;
      const end = buf.indexOf("\n");
      if (!start || end < 0) return;
      first = undefined;
      try {
        checkCancel();
        start(JSON.parse(buf.slice(0, end)));
        buf = buf.slice(end + 1);
        child.stdin.end(JSON.stringify(args) + "\n");
      } catch (e) {
        reject(e);
        child.kill();
      }
    });
    child.stderr.on("data", b => {
      err = String(b);
      if (+err) job.rows = +err;
    });
    // A worker that ends early closes the pipe. Its exit code and output say what happened.
    child.stdin.on("error", () => {});
    child.stdout.setEncoding("utf8");
    child.once("error", reject);
    child.once("close", code => {
      job.child = undefined;
      if (args.db && code !== 0) fs.rmSync(args.db + ".building", { force: true });
      try {
        if (code !== 0) invalid("Cancelled or failed: " + err.slice(-300));
        const res = JSON.parse(buf);
        if (res?.error) {
          if (args.db) fs.rmSync(args.db + ".building", { force: true });
          invalid(res.error);
        }
        checkCancel();
        resolve(res);
      } catch (e) {
        reject(e);
      }
    });
    if (before) child.stdin.write(JSON.stringify({ action: "environment" }) + "\n");
    else child.stdin.end(JSON.stringify(args));
  });
}
function history(p: Project): DatasetDescriptor[] {
  return p.events
    .filter(e => ["DatasetRegistered", "DatasetRevisionAdded"].includes(e.type))
    .map(e => e.data.data as DatasetDescriptor);
}
// `s` is the client's reference to a table: { attemptId, artifactId, digest } or { datasetId, revision, digest }.
export function source(p: Project, s: unknown): TableSource {
  if (sourceKind(s) === "artifact") {
    const a = p.results
      .get(String(field(s, "attemptId")))
      ?.artifacts.find(a => a.artifactId === field(s, "artifactId"));
    if (a?.kind !== "table" || a.digest !== field(s, "digest")) invalid("Unknown table");
    return { ...a, packaged: true, options: { format: a.format } };
  }
  const d = history(p).find(
    d =>
      d.datasetId === field(s, "datasetId") && d.revision === field(s, "revision") && d.digest === field(s, "digest"),
  );
  if (!d) invalid("Unknown dataset revision");
  return d;
}
/**
 * What a client's reference names: an artifact of a result by `attemptId`, or a revision of a dataset by `datasetId`. Only
 * a result has checks and objections, so who judges a reference and who reads it must both ask here. One that names both
 * is refused: the window never sends such a reference, and whichever half counted, the client could mean the other one.
 */
export function sourceKind(ref: unknown): "artifact" | "dataset" {
  const artifact = Boolean(field(ref, "attemptId"));
  if (artifact && field(ref, "datasetId")) invalid("Name a result or a dataset, not both");
  return artifact ? "artifact" : "dataset";
}
/**
 * Refuses a column that the table does not have, and for a calibration also one of text. The worker finds both too, but only
 * at work: it says "x is not in list", and a calibration has a failed run in the journal by then. A column that the method
 * does not read is not looked at, because the window sends its whole view with every request.
 */
function checkColumns(d: TableSource, method: string, q: RpcParams) {
  const known = new Set(d.columns.map(c => c.id));
  const check = (field: string, ids: string[]) => {
    for (const id of ids) if (!known.has(id)) invalid(`Unknown column "${id}" in ${field}`);
  };
  const one = (field: string) => check(field, q[field] ? [q[field]] : []);
  const list = (field: string, items: { id: string }[] | undefined) =>
    check(
      field,
      (items ?? []).map(item => item.id),
    );
  list("filters", q.filters);
  list("sort", q.sort);
  check("columns", q.columns ?? []);
  if (method === "data.export" && q.xRange) {
    if (!q.x) invalid("x is required with xRange");
    one("x");
  }
  const plots = method.startsWith("plot.");
  if (!plots && method !== "calibration.preview" && method !== "science.calibration.run") return;
  one("x");
  one("sigma");
  // A run that an older version has made of numbers in a column of text can still be repeated.
  if (!plots && !q.rerun)
    for (const field of ["x", "y", "sigma"]) {
      const c = d.columns.find(c => c.id === q[field]);
      if (c?.type !== "string" && c?.type !== "datetime") continue;
      const name = c.label === c.id ? `"${c.id}"` : `"${c.label}" (${c.id})`;
      invalid(`${field} is the column ${name} of the type ${c.type}, and a calibration needs numbers`);
    }
  // With `ys`, a plot reads `y` only to find the line that is meant.
  if (!plots || !q.ys?.length || (method === "plot.nearest" && !q.pickY)) one("y");
  if (plots) {
    check("ys", q.ys ?? []);
    for (const field of ["low", "high", "pickY"]) one(field);
  }
}
async function indexArgs(p: Project, d: TableSource, verify = false) {
  const dir = path.join(p.dir, "indexes");
  fs.mkdirSync(dir, { recursive: true });
  const db = path.join(dir, d.digest + "-" + digest(canonical([d.options, d.columns])) + ".sqlite");
  let file = cas(p, d.digest);
  let fromEmbeddedCas = false;
  if (!d.packaged) {
    const linked = linkedDataFile(p, d.digest);
    if (linked) {
      if (!fs.existsSync(linked)) throw new ServiceError("EXTERNAL_DATA_MISSING", "Relink dataset");
      file = linked;
    } else {
      const resolved = resolvedExternalDataFile(p, d.digest);
      if (!resolved || !fs.existsSync(resolved)) throw new ServiceError("EXTERNAL_DATA_MISSING", "Relink dataset");
      file = resolved;
      fromEmbeddedCas = resolved === cas(p, d.digest);
    }
  }
  if (!fs.existsSync(file))
    throw new ServiceError(
      d.packaged || fromEmbeddedCas ? "CORRUPT_STORE" : "EXTERNAL_DATA_MISSING",
      "Dataset missing",
    );
  if ((!fs.existsSync(db) || verify) && (await hash(file)) !== d.digest)
    throw new ServiceError(
      d.packaged || fromEmbeddedCas ? "CORRUPT_STORE" : "EXTERNAL_DATA_MISSING",
      "Changed dataset",
    );
  const parts: string[] = [];
  if (d.blocks) {
    if (!fs.existsSync(db) || verify) {
      const manifest = JSON.parse(await fp.readFile(file, "utf8"));
      if (
        manifest.schema !== "adept.blocks.v1" ||
        manifest.rowCount !== d.rowCount ||
        canonical(manifest.blocks) !== canonical(d.blocks)
      )
        throw new ServiceError("CORRUPT_STORE", "Block manifest mismatch");
    }
    for (const b of d.blocks) {
      const name = cas(p, b.digest);
      if (
        (!fs.existsSync(db) || verify) &&
        (!fs.existsSync(name) || (await fp.stat(name)).size !== b.bytes || (await hash(name)) !== b.digest)
      )
        throw new ServiceError("CORRUPT_STORE", "Table block mismatch");
      parts.push(name);
    }
  }
  return { db, file: parts.length ? parts : file, options: d.options, columns: d.columns };
}
async function register(p: Project, src: string, q: RpcParams, id: string) {
  const options = q.options,
    columns = scientificTableSchema.parse({ schema: "adept.table.v1", columns: q.columns, rows: [] }).columns;
  const packaged = q.packaged !== false;
  const size = (await fp.stat(src)).size;
  const disk = await fp.statfs(p.dir);
  if (disk.bavail * disk.bsize < size * (packaged ? 2 : 1)) wrongImport("disk_space", "Disk space");
  const h = await publish(p, src, packaged);
  const schemaDigest = digest(canonical({ columns, options }));
  const log = history(p);
  const datasetId = q.datasetId || uid();
  if (!/^[a-z0-9_-]{1,64}$/.test(datasetId)) wrongImport("invalid_dataset_id", "Dataset ID");
  const previous = log.filter(r => r.datasetId === datasetId).at(-1);
  const same = log.find(
    r => r.digest === h && r.schemaDigest === schemaDigest && (!q.datasetId || r.datasetId === datasetId),
  );
  if (same) {
    // The user has chosen this file again, for example since its link does not count any more.
    if (!packaged && !same.packaged) linkDataFile(p, h, src);
    return same;
  }
  if (previous && previous.revision !== q.expectedRevision) wrongImport("revision_conflict", "Revision conflict");
  const revision = (previous?.revision || 0) + 1;
  const data: DatasetDescriptor = {
    datasetId,
    revision,
    digest: h,
    bytes: size,
    columns,
    options,
    schemaDigest,
    packaged,
    label: String(q.label || datasetId),
    author: q.author || "",
    method: q.method || "",
    license: q.license || "",
    source: q.origin || "",
    createdAt: new Date().toISOString(),
    rowCount: 0,
    validated: true,
  };
  if (!packaged) linkDataFile(p, h, src);
  const args = await indexArgs(p, data);
  data.rowCount = await runImport<number>(p, { action: "index", ...args });
  checkCancel();
  if (
    history(p)
      .filter(r => r.datasetId === datasetId)
      .at(-1)?.revision !== previous?.revision
  )
    wrongImport("revision_conflict", "Revision conflict");
  if (!packaged && (await hash(src)) !== h) {
    await fp.rm(args.db, { force: true });
    wrongImport("source_changed", "Source changed during indexing");
  }
  const nodeId = "ep:dataset:" + datasetId + ":" + revision;
  p.commit({
    type: previous ? "DatasetRevisionAdded" : "DatasetRegistered",
    requestId: id,
    data: {
      kind: "dataset",
      nodeId,
      label: data.label,
      digest: h,
      data,
      edges: previous ? [{ kind: "supersedes", targetId: "ep:dataset:" + datasetId + ":" + previous.revision }] : [],
    },
  });
  return data;
}
// The inputs of a calibration, as its run keeps them. A field that is left out is the same as its default value.
const calibrationInputs = (q: RpcParams) => ({
  source: q.source,
  x: q.x,
  y: q.y,
  sigma: q.sigma || null,
  filters: q.filters || [],
  search: q.search || "",
  any: !!q.any,
  model: q.model,
  block: !!q.block,
});
// Without a name of its own an attempt gets one from its request, so that a repeat of the request means the same attempt.
const calibrationAttempt = (q: RpcParams, id: string): string =>
  q.rerun || q.attemptId || "CAL-" + digest(id).slice(0, 12);
/** What a calibration request asks for, as one text: equal requests have the same one. */
const calibrationKey = (rerun: boolean, attemptId: string, inputs: string) => canonical([rerun, attemptId, inputs]);
const calibrationBinding = (parts: unknown[]) => "calibration." + digest(canonical(parts)).slice(0, 24);
const isCalibration = (bindingId: unknown) => /^calibration\.[0-9a-f]{24}$/.test(String(bindingId));
type CalibrationAnswer = { key: string | null; answer: () => RpcResult };
/** What the journal has under the ID of a calibration request. The key is null if it is no calibration. */
function committedCalibration(p: Project, id: string): CalibrationAnswer | undefined {
  const event = p.events.find(e => e.requestId === id);
  if (event?.type === "ResultCommitted") {
    const { attempt, execution, metadata } = JSON.parse(p.bytes(String(event.data.manifest)).toString());
    if (execution?.engineId === "adept.science.calibration")
      return {
        key: calibrationKey(false, attempt.attemptId, attempt.inputRevision),
        answer: () => ({ attemptId: attempt.attemptId, report: metadata.report }),
      };
  }
  if (event?.type === "AttemptTerminal") {
    const attemptId = String(event.data.attempt);
    const job = p.jobs.get(attemptId);
    const { code, reason } = event.data;
    // Only a calibration ends under the ID of its request, and then the event has the code of the answer.
    if (job && isCalibration(job.bindingId) && typeof code === "string")
      return {
        key: calibrationKey(false, attemptId, job.target),
        answer: () => {
          throw new ServiceError(code as FailureCode, String(reason));
        },
      };
  }
  if (event?.type === "ReproducibilityVerified") {
    const attemptId = String(event.data.attemptId);
    const inputs = p.results.get(attemptId)?.attempt.inputRevision;
    if (inputs) return { key: calibrationKey(true, attemptId, inputs), answer: () => event.data };
  }
  if (event) return { key: null, answer: () => undefined };
  const started = p.events.find(e => e.requestId === id + "/run");
  if (started?.type !== "RunRequested" || !isCalibration(started.data.bindingId)) return undefined;
  return {
    key: calibrationKey(false, String(started.data.attempt), String(started.data.target)),
    answer: () => {
      throw new ServiceError(
        "ATTEMPT_UNCERTAIN",
        "The host stopped during this calibration. Start it again with a new request ID and a new attempt ID.",
      );
    },
  };
}
const calibrating = new WeakMap<Project, Map<string, CalibrationAnswer>>();
/** A request that was sent again gets the answer of the first one, also while that one is still calculated. */
async function calibrateOnce(p: Project, q: RpcParams, id: string, start: () => Promise<RpcResult>) {
  if (typeof id !== "string") invalid("requestId must be a string");
  const inputs = digest(canonical(calibrationInputs(q)));
  const key = calibrationKey(!!q.rerun, calibrationAttempt(q, id), inputs);
  // Older versions took the beginning of the request ID.
  const olderKey = q.rerun || q.attemptId ? key : calibrationKey(false, "CAL-" + id.slice(0, 8), inputs);
  const active = calibrating.get(p) ?? new Map<string, CalibrationAnswer>();
  calibrating.set(p, active);
  const prior = active.get(id) ?? committedCalibration(p, id);
  if (prior) {
    if (prior.key !== key && prior.key !== olderKey)
      throw new ServiceError("REQUEST_ID_REUSED", "The request ID belongs to another request");
    return prior.answer();
  }
  const answer = start();
  active.set(id, { key, answer: () => answer });
  try {
    return await answer;
  } finally {
    active.delete(id);
  }
}
// `q` is the checked params of the method, without the project and the request ID: the worker and the provenance get all of
// it. Only the host itself calls it with others. `operationKey` is the name of the operation for `data.operation.cancel`.
export async function dataRpc(
  p: Project,
  method: string,
  q: RpcParams,
  id: string = uid(),
  local = false,
  operationKey?: string,
): Promise<RpcResult> {
  if (method.startsWith("data.operation.")) {
    if (method.endsWith("cancel") && !q.id && !q.token) invalid("Name the operation to cancel by its id or its token");
    const queued = q.token && waiting.find(w => w.owner === p && w.token === q.token);
    if (queued) {
      // It has no ID yet, so a request with one means another operation.
      if (method.endsWith("cancel") && !q.id) queued.cancelled = true;
      return { state: queued.cancelled ? "cancelled" : "queued", rows: 0 };
    }
    const job = jobs.get(p);
    if (!job) return { state: "idle" };
    if (
      method.endsWith("cancel") &&
      job.state === "running" &&
      (!q.id || q.id === job.id) &&
      (!q.token || q.token === job.token)
    ) {
      job.controller.abort();
      job.child?.kill();
    }
    return { id: job.id, state: job.state, rows: job.rows };
  }
  if (method === "dataset.list") return [...new Map(history(p).map(d => [d.datasetId, d])).values()];
  if (method === "dataset.history") return history(p).filter(d => d.datasetId === q.datasetId);
  if (method.startsWith("dataset.import.")) {
    if (method.endsWith("begin")) {
      const token = uid();
      if (q.file && !local) wrongImport("local_only", "Local only");
      assertProjectWritable(p);
      const file = q.file ? path.resolve(q.file) : path.join(p.dir, token + ".upload");
      if (!q.file) fs.writeFileSync(file, "", { flag: "wx" });
      uploads.set(token, { project: p, file, local: !!q.file });
      return { token };
    }
    const up = uploads.get(q.token);
    const active = jobs.get(p);
    if (method.endsWith("cancel") && active?.state === "running" && active.token === q.token && up) {
      active.controller.abort();
      active.child?.kill();
      return true;
    }
    if (!up || up.project !== p) wrongImport("invalid_upload", "Upload");
    if (method.endsWith("append")) {
      if (up.local || q.offset !== fs.statSync(up.file).size || q.data.length > 1400000)
        wrongImport("invalid_upload", "Offset");
      const bytes = Buffer.from(q.data, "base64");
      // Node leaves out what it cannot read, and the table would lose a part without a word.
      if (bytes.toString("base64") !== q.data) wrongImport("invalid_base64", "data must be base64");
      await fp.appendFile(up.file, bytes);
      return true;
    }
    if (method.endsWith("preview")) return runImport(p, { action: "preview", file: up.file, options: q.options });
    if (method.endsWith("commit") && q.packaged === false && !up.local)
      wrongImport("local_only", "External source requires local input");
    if (!method.endsWith("cancel") && !method.endsWith("commit")) wrongImport("invalid_upload", "Upload action");
    if (method.endsWith("commit")) {
      try {
        const result = await track(p, () => register(p, up.file, q, id), q.token);
        if (!up.local) await fp.rm(up.file, { force: true });
        uploads.delete(q.token);
        return result;
      } catch (error) {
        if (jobs.get(p)?.state === "cancelled") {
          if (!up.local) await fp.rm(up.file, { force: true });
          uploads.delete(q.token);
        }
        throw error;
      }
    }
    const result = true;
    if (!up.local) await fp.unlink(up.file);
    uploads.delete(q.token);
    return result;
  }
  if (!running.getStore() && !["table.describe", "dataset.get"].includes(method)) {
    const start = () => track(p, () => dataRpc(p, method, q, id, local), operationKey);
    return method === "science.calibration.run" ? calibrateOnce(p, q, id, start) : start();
  }
  const d = source(p, q.source);
  if (method === "science.calibration.run" && q.rerun) {
    const result = p.results.get(q.rerun);
    if (
      result?.execution?.engineId !== "adept.science.calibration" ||
      canonical(p.evidence(q.rerun).input) !==
        canonical(Object.fromEntries(Object.entries(q).filter(([k]) => k !== "rerun")))
    )
      invalid("Run mismatch");
  }
  if (
    method === "science.calibration.run" &&
    !q.rerun &&
    d.datasetId &&
    history(p)
      .filter(x => x.datasetId === d.datasetId)
      .at(-1)?.revision !== d.revision
  )
    invalid("Select current dataset revision");
  if (method === "dataset.relink") {
    if (!local || d.packaged) invalid("Cannot relink");
    const lst = await fp.lstat(q.file).catch(() => null);
    if (!lst || lst.isSymbolicLink() || !lst.isFile())
      wrongFile("contents", "Cannot relink: the file has other contents than the dataset", q.file);
    if ("bytes" in d && typeof d.bytes === "number" && lst.size !== d.bytes)
      wrongFile("contents", "Cannot relink: the file has other contents than the dataset", q.file);
    if ((await hash(q.file)) !== d.digest)
      wrongFile("contents", "Cannot relink: the file has other contents than the dataset", q.file);
    linkDataFile(p, d.digest, q.file);
    // Full re-verification before lifting read-only EXTERNAL_DATA_MISSING lock (Doc 51 §4.1);
    // ProjectTrustStore is never modified here.
    p.verify();
    refreshProjectReadOnlyState(p);
    return true;
  }
  if (method === "dataset.get" || method === "table.describe") return d;
  // The file as it is has no columns to choose.
  if (method !== "dataset.verify" && !(method === "data.export" && q.rawBytes)) checkColumns(d, method, q);
  const args = await indexArgs(
    p,
    d,
    method === "dataset.verify" || method === "science.calibration.run" || method === "data.export",
  );
  if (method === "dataset.verify") return { ok: true };
  if (method === "science.calibration.run") return calibration(p, q, d, args, id);
  if (
    !["calibration.preview", "table.query", "table.statistics", "plot.nearest", "plot.query", "data.export"].includes(
      method,
    )
  )
    invalid("Dataset method");
  if (method === "data.export") {
    if (!local || !q.dest) invalid("Local output required");
    const dest = path.resolve(q.dest);
    const raw = q.rawBytes === true;
    const provenance = dest + ".provenance.json";
    for (const file of raw ? [dest] : [dest, provenance]) if (fs.existsSync(file)) inTheWay(file);
    const temp = dest + "." + uid() + ".tmp";
    const provenanceTemp = temp + ".json";
    try {
      if (raw) {
        let sha: string;
        if (Array.isArray(args.file)) {
          const digest = createHash("sha256");
          const stream = await fp.open(temp, "wx");
          try {
            for (const part of args.file)
              for await (const chunk of fs.createReadStream(part)) {
                checkCancel();
                await stream.writeFile(chunk);
                digest.update(chunk);
              }
          } finally {
            await stream.close();
          }
          sha = digest.digest("hex");
        } else {
          sha = await copy(args.file, temp);
          if (sha !== d.digest) invalid("Changed during export");
        }
        await placeNew([[temp, dest]]);
        return { digest: sha };
      }
      const result = await run<{ rows: number }>(p, { ...args, query: q, action: method, out: temp });
      const sha = await hash(temp);
      await fp.writeFile(
        provenanceTemp,
        JSON.stringify({ source: q.source, sha, rows: result.rows, query: { ...q, dest: undefined } }),
        { flag: "wx" },
      );
      // The provenance first: if the host ends between the two, no table is left that looks complete without it.
      await placeNew([
        [provenanceTemp, provenance],
        [temp, dest],
      ]);
      return result;
    } finally {
      for (const file of [temp, provenanceTemp]) await discard(file);
    }
  }
  return run(p, { ...args, query: q, action: method });
}
// Numeric worker output has one CRLF-delimited record per observation.
// Split only at complete records. Concatenation reproduces the exact source bytes.
async function storeObservations(p: Project, out: string, rowCount: number) {
  if (rowCount <= 65536) return { digest: await publish(p, out) };
  const blocks: { digest: string; bytes: number; rows: number }[] = [];
  let tail = Buffer.alloc(0);
  const emit = (data: Buffer) => {
    let rows = blocks.length ? 0 : -1;
    for (let i = data.indexOf(10); i !== -1; i = data.indexOf(10, i + 1)) rows++;
    if (rows <= 0) invalid("Incomplete observation block");
    blocks.push({ digest: p.put(data), bytes: data.length, rows });
  };
  for await (const buf of fs.createReadStream(out, { highWaterMark: 4 * 1024 * 1024 })) {
    checkCancel();
    const data = Buffer.concat([tail, buf]);
    const end = data.lastIndexOf(10) + 1;
    if (!end) invalid("Invalid observation record");
    emit(data.subarray(0, end));
    tail = Buffer.from(data.subarray(end));
  }
  if (tail.length || blocks.reduce((s, b) => s + b.rows, 0) !== rowCount) invalid("Invalid observation count");
  return { blocks, digest: p.json({ schema: "adept.blocks.v1", blocks, rowCount }) };
}
async function calibration(
  p: Project,
  q: RpcParams,
  d: TableSource,
  args: Awaited<ReturnType<typeof indexArgs>>,
  id: string,
) {
  if (q.attemptId && !/^[A-Za-z0-9_-]{1,96}$/.test(q.attemptId)) invalid("Attempt ID");
  const orig = q.rerun ? p.results.get(q.rerun) : null;
  const attemptId = calibrationAttempt(q, id);
  const checkFree = () => {
    if (!orig && p.jobs.has(attemptId)) invalid("Attempt already exists");
  };
  checkFree();
  const sourceDigest = p.put(fs.readFileSync(script));
  const fitted = [q.x, q.y, q.sigma]
    .filter(Boolean)
    .map(k => d.columns.find(c => c.id === k) ?? invalid("Unknown column"));
  const units = fitted.map(c => c.unit || "1");
  const out = path.join(p.dir, uid() + ".csv");
  const bindingId = calibrationBinding([d.datasetId || d.digest, q.x, q.y, q.model]);
  const target = p.json(calibrationInputs(q));
  const setTarget = () =>
    p.commit({ type: "BindingTargetChanged", requestId: id + "/target", data: { bindingId, target } });
  // A new target makes the results of the old one outdated. So it waits for the result: a fit that fails must not cost
  // the user the last good one. The first target has none, and the graph links the run to a binding that is there.
  const oldTarget = p.bindings.get(bindingId)?.target;
  const targetWaits = Boolean(oldTarget) && oldTarget !== target;
  let environmentDigest = "";
  let requested = false;
  try {
    const fit = { ...args, action: "fit", query: { ...q, units }, out };
    const { points, ...report } = await run<FitReport>(p, fit, environment => {
      environmentDigest = p.json(environment);
      if (orig) return;
      // Another run may have taken the ID while Python started.
      checkFree();
      if (!targetWaits) setTarget();
      p.commit({
        type: "RunRequested",
        requestId: id + "/run",
        data: { attempt: attemptId, bindingId, target, source: sourceDigest, environment: environmentDigest },
      });
      requested = true;
    });
    if (orig) {
      const old = orig.metadata?.report as Omit<FitReport, "points">;
      const environmentMatched = environmentDigest === orig.environmentDigest;
      const passed =
        environmentMatched &&
        sourceDigest === orig.sourceDigest &&
        old.selectionDigest === report.selectionDigest &&
        old.n === report.n &&
        old.dof === report.dof &&
        old.covariance.every((row, i) =>
          row.every((v, j) => Math.abs(v - report.covariance[i][j]) <= 1e-12 + 1e-6 * Math.abs(v)),
        ) &&
        old.parameters.every((v, i) => Math.abs(report.parameters[i] - v) <= 1e-10 + 1e-7 * Math.abs(v));
      const record = {
        verificationId: id,
        attemptId,
        passed,
        environmentMatched,
        criterion: "numerical" as const,
        runsExecuted: 1,
        verifiedAt: new Date().toISOString(),
        details: "Parameters and selected rows",
      };
      p.recordReproducibilityVerification(id, record);
      return record;
    }
    const stored = await storeObservations(p, out, report.n);
    const base = { artifactSchemaVersion: 2, packaged: true, mediaType: "application/json" } as const;
    const axis = (id: string, unit: string) => {
      const c = d.columns.find(c => c.id === id);
      if (!c) invalid("Unknown column");
      return { label: c.label, semanticId: c.semanticId || id, unit };
    };
    const xAxis = axis(q.x, units[0]),
      yAxis = axis(q.y, units[1]);
    const col = (i: number) => points.map(r => r[i]);
    const xs = col(1);
    const series = [
      { id: "data", label: "Y", role: "data", x: xs, y: col(2), ...(q.sigma ? { yErr: col(3) } : {}) },
      { id: "fit", label: "Fit", role: "fit", x: xs, y: col(4) },
      { id: "residual", label: "Residual", role: "residual", x: xs, y: col(5) },
    ];
    const names = q.model === "quadratic" ? ["a", "b", "c"] : ["a", "b"];
    const coeff = names.map((name, j) => {
      const power = names.length - 1 - j;
      const unit = ["power", "exponential"].includes(q.model)
        ? j
          ? "1"
          : units[1]
        : power
          ? "(" + units[1] + ")/(" + units[0] + ")**" + power
          : units[1];
      return {
        ...base,
        kind: "quantity" as const,
        artifactId: name,
        label: name,
        semanticId: q.model + "." + name,
        unit,
        value: report.parameters[j],
        uncertaintyGUM: report.uncertainty[j],
        digest: p.json({ name, value: report.parameters[j], unit }),
      };
    });
    const cols = ["id", "x", "y", "sigma", "fit", "residual"].map((k, j) => ({
      id: k,
      label: k,
      type: j ? ("number" as const) : ("integer" as const),
      nullable: j === 3,
      unit: j === 0 ? "1" : j === 1 ? units[0] : units[1],
    }));
    const cov = names.map(k => ({ id: k, label: k, type: "number" as const, nullable: false }));
    const figs = ["fit", "residuals"].map((title, i) => {
      const yy = i ? col(5) : col(4),
        lo = Math.min(...yy),
        hi = Math.max(...yy),
        xl = Math.min(...xs),
        xh = Math.max(...xs);
      const coords = xs
        .map((x, j) => [10 + (480 * (x - xl)) / (xh - xl || 1), 190 - (180 * (yy[j] - lo)) / (hi - lo || 1)].join(","))
        .join(" ");
      const svg =
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 500 200"><polyline fill="none" stroke="#5287ea" points="' +
        coords +
        '"/></svg>';
      return {
        ...base,
        kind: "figure" as const,
        artifactId: title,
        label: title,
        origin: "numeric" as const,
        xAxis,
        yAxis,
        mediaType: "image/svg+xml" as const,
        digest: p.put(Buffer.from(svg)),
        seriesDigest: p.json({
          schema: "adept.plot.v1",
          title,
          xAxis,
          yAxis,
          series: i ? [{ ...series[2], role: "data" }] : series,
        }),
        metadata: { total: report.n, tableId: "observations" },
      };
    });
    const artifacts: TypedArtifactRef[] = [
      ...coeff,
      ...figs,
      {
        ...base,
        kind: "table",
        artifactId: "observations",
        label: "Observations",
        format: "csv",
        columns: cols,
        rowCount: report.n,
        ...stored,
        mediaType: "text/csv",
      },
      {
        ...base,
        kind: "table",
        artifactId: "covariance",
        label: "Covariance",
        format: "json",
        columns: cov,
        rowCount: names.length,
        digest: p.json({ schema: "adept.table.v1", columns: cov, rows: report.covariance }),
      },
      {
        ...base,
        kind: "dataset_ref",
        artifactId: "inputs",
        label: d.label,
        digest: d.digest,
        ...(d.datasetId
          ? { dataset: { datasetId: d.datasetId, revision: d.revision, schemaDigest: d.schemaDigest } }
          : {}),
        bytes: Array.isArray(args.file)
          ? (d.blocks?.reduce((n, b) => n + b.bytes, 0) ?? 0)
          : fs.statSync(args.file).size,
        packaged: d.packaged,
        ...(!d.packaged ? { externalUri: "adept:" + d.datasetId } : {}),
      },
      {
        ...base,
        kind: "custom",
        display: "json",
        artifactId: "report",
        label: "Fit",
        digest: p.json(report),
      },
    ];
    const datasetNode = d.datasetId
      ? "ep:dataset:" + d.datasetId + ":" + d.revision
      : "artifact:" + encodeURIComponent(q.source.attemptId) + ":" + encodeURIComponent(q.source.artifactId);
    checkCancel();
    if (targetWaits) setTarget();
    p.finishV2(id, {
      schema: 2,
      domain: "engineering",
      bindingId,
      attempt: { attemptId, inputRevision: target, source: sourceDigest, environment: environmentDigest },
      sourceDigest,
      environmentDigest,
      inputDigests: { target, dataset: d.digest },
      execution: {
        engineId: "adept.science.calibration",
        engineVersion: "1",
        entrypoint: "table_worker.py",
        sourceDigest,
        environmentDigest,
      },
      reproducibility: {
        criterion: "numerical",
        conditions: ["deterministic_local"],
        atol: 1e-10,
        rtol: 1e-7,
        seeds: {},
        knownNondeterminism: [],
        environmentDigest,
      },
      metadata: { datasetNode, report },
      primaryArtifactId: "a",
      artifacts,
      checks: [
        {
          name: "Rank",
          criterion: "positive degrees of freedom, finite covariance",
          observed: report.dof,
          passed: report.dof > 0 && report.uncertainty.every(Number.isFinite),
          engine: "metrology",
        },
        {
          name: "Units",
          criterion: "Pint parsing and sigma compatibility",
          // A column without a unit counts as dimensionless, and nobody has said that it is.
          observed: fitted.map(c => c.unit || `1 (assumed: "${c.label}" has no unit)`).join(", "),
          passed: units.length >= 2,
          engine: "units",
        },
      ],
    });
    return { attemptId, report };
  } catch (error) {
    if (!requested) throw error;
    const job = running.getStore();
    const cancelled = job?.controller.signal.aborted;
    // The words that a script run has for it in the journal.
    const by = job?.hostStopped ? "because the host stopped" : "by client request";
    const { code, message } = cancelled
      ? { code: "INVALID_REQUEST" as const, message: "Cancelled " + by }
      : failureOf(error);
    try {
      // Under the ID of the request, where its result would be: a repeat gets the same answer.
      p.commit({
        type: "AttemptTerminal",
        requestId: id,
        data: {
          attempt: attemptId,
          outcome: cancelled ? "cancelled" : "failed",
          exitCode: null,
          signal: null,
          reason: message,
          code,
        },
      });
    } catch {
      // The journal cannot be written, or the project is closed. The next opening ends the run as unknown.
    }
    throw new ServiceError(code, message);
  } finally {
    await fp.rm(out, { force: true });
  }
}
export async function rerunCalibration(p: Project, attemptId: string, id: string) {
  return dataRpc(p, "science.calibration.run", { ...p.evidence(attemptId).input, rerun: attemptId }, id);
}
export async function sampleCalibration(p: Project) {
  // An attempt that failed or was cut short keeps its ID, so the next one gets another.
  let attemptId = "CAL1";
  for (let n = 2; p.jobs.has(attemptId); n++) {
    if (p.results.has(attemptId)) return;
    attemptId = "CAL1-" + n;
  }
  const file = path.join(p.dir, uid() + ".csv");
  let seed = 6303;
  const rand = () => ((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) + 1) / 4294967297;
  try {
    fs.writeFileSync(
      file,
      "V,K,sigma\n" +
        Array.from({ length: 101 }, (_, i) => {
          const x = i / 10,
            s = 0.1 + x * 0.015;
          return [
            x,
            273.15 + 3 * x + 0.12 * x * x + s * Math.sqrt(-2 * Math.log(rand())) * Math.cos(2 * Math.PI * rand()),
            s,
          ].join(",");
        }).join("\n"),
    );
    const d = await register(
      p,
      file,
      {
        datasetId: "sensor",
        label: "Synthetic • V → K",
        method: "LCG 6303, Box-Muller, T=273.15+3V+0.12V², σ=0.1+0.015V",
        columns: ["V", "K", "sigma"].map((id, i) => ({
          id,
          label: id,
          type: "number",
          unit: i ? "K" : "V",
          nullable: false,
        })),
        options: { format: "csv" },
      },
      "sensor",
    );
    await dataRpc(
      p,
      "science.calibration.run",
      {
        source: { datasetId: d.datasetId, digest: d.digest, revision: d.revision },
        x: "V",
        y: "K",
        sigma: "sigma",
        model: "quadratic",
        attemptId,
      },
      "sample-" + attemptId.toLowerCase(),
    );
  } finally {
    fs.rmSync(file, { force: true });
  }
}

function isInside(parent: string, child: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

// A portable directory contains only replay inputs. Rebuild every derived database.
export async function moveSnapshot(src: string, dest: string, project?: Project) {
  src = path.resolve(src);
  dest = path.resolve(dest);
  const srcReal = await fp.realpath(src);
  const destParent = await fp.realpath(path.dirname(dest)).catch(() => path.dirname(dest));
  const destCanon = path.join(destParent, path.basename(dest));
  if (fs.existsSync(dest) || destCanon === srcReal || isInside(srcReal, destCanon)) invalid("New directory required");
  const tmp = await fp.mkdtemp(path.join(path.dirname(dest), ".adept-transfer-"));
  try {
    const hashes: Record<string, string> = {};
    const safe = async (name: string) => {
      if (
        !/^(project\.json|threads\.json|events\/seg-\d+\.ndjson|objects\/sha256\/[0-9a-f]{2}\/[0-9a-f]{64}|snapshot\.json)$/.test(
          name,
        )
      )
        invalid("Unexpected file");
      let f = src;
      for (const part of name.split("/")) {
        f = path.join(f, part);
        if ((await fp.lstat(f)).isSymbolicLink()) invalid("Linked file");
      }
      if (!(await fp.stat(f)).isFile()) invalid("Regular file required");
      return f;
    };
    if (project) {
      const seq = project.events.length;
      const files = [
        "project.json",
        ...(fs.existsSync(path.join(src, "threads.json")) ? ["threads.json"] : []),
        ...fs
          .readdirSync(path.join(src, "events"))
          .filter(n => /^seg-\d+\.ndjson$/.test(n))
          .map(n => "events/" + n),
        ...[...project.reachableHashes()].map(h => "objects/sha256/" + h.slice(0, 2) + "/" + h),
      ];
      for (const name of files) {
        const h = await copy(await safe(name), path.join(tmp, name));
        if (name.startsWith("objects/") && !name.endsWith(h)) throw Error("CAS checksum");
        hashes[name] = h;
      }
      if (
        seq !== project.events.length ||
        (hashes["threads.json"] && hashes["threads.json"] !== (await hash(path.join(src, "threads.json"))))
      )
        invalid("Project changed");
      await fp.writeFile(
        path.join(tmp, "snapshot.json"),
        JSON.stringify({ schema: 2, seq, hashes, skills: transferredSkills(project.events) }),
      );
    } else {
      const meta = JSON.parse(await fp.readFile(await safe("snapshot.json"), "utf8"));
      if (meta.schema !== 2 || !meta.hashes?.["project.json"] || "snapshot.json" in meta.hashes)
        invalid("Invalid snapshot");
      const store = path.join(tmp, ".adept");
      for (const [name, h] of Object.entries(meta.hashes)) {
        if ((await copy(await safe(name), path.join(store, name))) !== h) throw Error("Transfer checksum mismatch");
      }
      const opened = new Project(tmp);
      try {
        const verification = opened.verify();
        if (!verification.ok || verification.sequence !== meta.seq) throw Error("Project verification failed");
        if (meta.skills === undefined || canonical(meta.skills) !== canonical(transferredSkills(opened.events)))
          throw Error("Skill transfer report mismatch");
        for (const d of history(opened))
          if (d.packaged) await run(opened, { action: "index", ...(await indexArgs(opened, d)) });
      } finally {
        opened.close();
      }
    }
    await fp.rename(tmp, dest);
    return { dest };
  } finally {
    await fp.rm(tmp, { recursive: true, force: true });
  }
}

const waiting: { projects: Project[]; owner: Project; token: string; cancelled: boolean }[] = [];
const comparisons = new WeakMap<Project, Map<string, { db: string; refs: unknown[]; query: unknown }>>();
function comparisonCache(owner: Project) {
  const cache = comparisons.get(owner) ?? new Map<string, { db: string; refs: unknown[]; query: unknown }>();
  comparisons.set(owner, cache);
  return cache;
}
// A series point of a figure, read from its adept.plot.v1 series file instead of a dataset.
type SeriesSource = { seriesFile: string; digest: string; columns: { type: string; id: string; unit: string }[] };
// comparison.release, comparison.page and comparison.export on a prepared comparison; any other method prepares one.
export async function compareTables(
  owner: Project,
  projects: Project[],
  method: string,
  q: RpcParams,
  local = false,
): Promise<RpcResult> {
  const cache = comparisonCache(owner);
  const prior = cache.get(q.token);
  if (method === "comparison.release") {
    if (prior) {
      cache.delete(q.token);
      await fp.rm(prior.db, { force: true });
    }
    return true;
  }
  if (method === "comparison.page" || method === "comparison.export") {
    if (!prior) invalid("Expired comparison");
    if (method === "comparison.export" && (!local || typeof q.dest !== "string")) invalid("Local output required");
    const offset = q.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0) invalid("Invalid page");
    if (method === "comparison.page") return run(owner, { action: "differences", db: prior.db, query: { offset } });
    if (fs.existsSync(q.dest)) inTheWay(q.dest);
    const tmp = q.dest + "." + uid() + ".part";
    try {
      await run(owner, { action: "differences", db: prior.db, query: { offset: 0, safe: q.safe !== false }, out: tmp });
      await placeNew([[tmp, q.dest]]);
      return true;
    } finally {
      await fp.rm(tmp, { force: true });
    }
  }
  return prepareComparison(owner, projects, q);
}
// Compares two tables, or a figure series with a table, and keeps the differences for comparison.page. `q.refs` are
// the two resources and `q.query` the keys, columns and tolerances, as the client sent them.
export async function prepareComparison(owner: Project, projects: Project[], q: RpcParams) {
  const cache = comparisonCache(owner);
  const refs = q.refs;
  const descriptors = projects.map((p, i): SeriesSource | TableSource => {
    const ref = refs[i];
    const a =
      sourceKind(ref) === "artifact"
        ? p.results.get(ref.attemptId)?.artifacts.find(x => x.artifactId === ref.artifactId)
        : undefined;
    if (a?.kind === "figure" && a.digest === ref.digest && a.seriesDigest && a.xAxis && a.yAxis && q.query.seriesId) {
      return {
        seriesFile: cas(p, a.seriesDigest),
        digest: a.seriesDigest,
        columns: [a.xAxis, a.yAxis].map((axis, j) => ({
          type: "number",
          id: j ? "y" : "x",
          unit: axis.unit || "1",
        })),
      };
    }
    return source(p, ref);
  });
  const locked = [...new Set([owner, ...projects])].sort((a, b) => a.projectId.localeCompare(b.projectId));
  if (locked.some(hasActiveData)) {
    const req = { projects: locked, owner, token: q.operationKey, cancelled: false };
    waiting.push(req);
    try {
      while (
        locked.some(p => jobs.get(p)?.state === "running") ||
        waiting.slice(0, waiting.indexOf(req)).some(w => w.projects.some(p => locked.includes(p)))
      ) {
        await new Promise(resolve => setTimeout(resolve, 100));
        if (req.cancelled) invalid("Cancelled");
      }
    } finally {
      waiting.splice(waiting.indexOf(req), 1);
    }
  }
  return track(
    owner,
    async () => {
      const job = running.getStore()!;
      locked.forEach(p => jobs.set(p, job));
      const token = uid(),
        db = path.join(owner.dir, "diff-" + token + ".sqlite");
      try {
        const sides = [];
        for (const [i, p] of projects.entries()) {
          const d = descriptors[i];
          if ("seriesFile" in d) {
            if (!fs.existsSync(d.seriesFile) || (await hash(d.seriesFile)) !== d.digest)
              throw new ServiceError("CORRUPT_STORE", "Invalid series digest");
            sides.push(d);
            continue;
          }
          const opts = await indexArgs(p, d, true);
          if (!fs.existsSync(opts.db)) await run(p, { ...opts, action: "index" });
          sides.push({ db: opts.db, columns: opts.columns });
        }
        const counts = await run<Record<string, number>>(owner, { action: "compare", db, sides, query: q.query });
        const rows = await run<Record<string, unknown>[]>(owner, { action: "differences", db, query: {} });
        const oldest = cache.size >= 20 ? cache.entries().next().value : undefined;
        if (oldest) {
          await fp.rm(oldest[1].db, { force: true });
          cache.delete(oldest[0]);
        }
        cache.set(token, { db, refs, query: q.query });
        return { token, counts, rows };
      } catch (e) {
        await fp.rm(db, { force: true });
        throw e;
      }
    },
    q.operationKey,
  );
}
