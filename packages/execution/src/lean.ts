import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeSandboxGrant } from "../../contracts/src/index.ts";
import { cleanupDirectory } from "./snapshot.ts";
import { prepareLeanSandbox } from "./sandbox.ts";
import { executeSandboxedOnce, sandboxedRunError } from "./sandbox-runner.ts";

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const allowed = new Set(["propext", "Classical.choice", "Quot.sound"]);
const name = /^[A-Za-z_][A-Za-z0-9_']*(?:\.[A-Za-z_][A-Za-z0-9_']*)*$/;
type Message = { severity: string; data: string; pos: { line: number; column: number }; kind?: string };

export function parseLeanAudit(stdout: string, theorem: string, line: number) {
  const messages: Message[] = [];
  for (const row of stdout.split(/\r?\n/)) {
    if (!row.trim()) continue;
    try {
      const m = JSON.parse(row);
      if (
        typeof m?.data !== "string" ||
        !["information", "warning", "error"].includes(m.severity) ||
        !Number.isInteger(m.pos?.line) ||
        !Number.isInteger(m.pos?.column)
      )
        return null;
      messages.push({
        severity: m.severity,
        data: m.data,
        pos: { line: m.pos.line, column: m.pos.column },
        kind: m.kind,
      });
    } catch {
      return null;
    }
  }
  const at = (n: number) =>
    messages.filter(m => m.pos.line === n && m.pos.column === 0 && m.severity === "information");
  const decl = at(line),
    report = at(line + 1);
  if (!name.test(theorem) || decl.length !== 1 || report.length !== 1 || messages.some(m => m.severity === "error"))
    return null;
  const header = decl[0].data.replace(/^(?:@\[[^\]]+\]\s+)*/, "");
  if (!header.startsWith("theorem " + theorem + " ")) return null;
  const prefix = "'" + theorem + "' depends on axioms: [";
  const data = report[0].data.trim();
  let axioms: string[] = [];
  if (data.startsWith(prefix) && data.endsWith("]")) {
    axioms = data
      .slice(prefix.length, -1)
      .split(",")
      .map(x => x.trim());
    if (!axioms.every(x => name.test(x))) return null;
  } else if (data !== "'" + theorem + "' does not depend on any axioms") return null;
  const unapprovedAxioms = axioms.filter(x => !allowed.has(x));
  return {
    axioms,
    unapprovedAxioms,
    usesNativeDecide: axioms.some(
      x => x.includes(".native_decide.") || x === "Lean.ofReduceBool" || x === "Lean.ofReduceNat",
    ),
    sorryCount: messages.filter(m => m.kind === "hasSorry").length,
    declaration: header,
  };
}

// A host-supplied private installation. This type is deliberately absent from the public RPC.
export type LeanInstallation = { prefix: string; version: string; executableSha256: string };
async function compileLean(
  installation: LeanInstallation,
  opts: { source: string; theorem?: string; stagingRoot: string; signal?: AbortSignal; timeoutMs?: number },
) {
  opts.signal?.throwIfAborted();
  if (
    (opts.theorem !== undefined && (!name.test(opts.theorem) || opts.theorem.length > 256)) ||
    Buffer.byteLength(opts.source) > 1024 * 1024 ||
    opts.source.includes("\0")
  )
    throw new Error("Invalid Lean input");
  const root = fs.realpathSync(installation.prefix);
  const exe = path.join(root, "bin", process.platform === "win32" ? "lean.exe" : "lean");
  for (const item of ["bin", "lib", "lib/lean", "lib/lean/Init", path.relative(root, exe)]) {
    const p = path.join(root, item);
    if (fs.realpathSync(p) !== p || fs.lstatSync(p).isSymbolicLink()) throw new Error("Invalid Lean toolchain layout");
  }
  if (digest(fs.readFileSync(exe)) !== installation.executableSha256)
    throw new Error("Lean executable digest mismatch");
  const grant = normalizeSandboxGrant({
    requireOsSandbox: true,
    requiredControls: ["fs-ro-inputs", "fs-staging-only", "net-deny", "proc-tree-kill"],
    network: "deny",
    timeoutMs: opts.timeoutMs ?? 30000,
    maxMemoryMiB: 2048,
    maxProcesses: 16,
    maxOutputBytes: 4194304,
  });
  const attemptDir = fs.mkdtempSync(path.join(opts.stagingRoot, "lean-"));
  try {
    const [attemptIn, attemptOut, attemptTmp] = ["in", "out", "tmp"].map(x => {
      const p = path.join(attemptDir, x);
      fs.mkdirSync(p);
      return p;
    });
    const source = opts.source.replace(/\r\n?/g, "\n") + "\n";
    const entrypointLogical = "Proof.lean";
    fs.writeFileSync(
      path.join(attemptIn, entrypointLogical),
      opts.theorem ? source + "#print " + opts.theorem + "\n#print axioms " + opts.theorem + "\n" : source,
    );
    const spec = prepareLeanSandbox(
      { attemptDir, attemptIn, attemptOut, attemptTmp, entrypointLogical, grant, scriptArgs: [] },
      exe,
      installation.version,
    );
    const start = performance.now();
    const res = await executeSandboxedOnce(spec, grant, opts.signal);
    const error = sandboxedRunError(res);
    const stdout = res.stdout.toString("utf8");
    return {
      error,
      exitCode: res.exitCode,
      elapsedMs: Math.round(performance.now() - start),
      sandbox: res.sandbox.driver,
      sourceDigest: digest(opts.source),

      leanVersion: installation.version,
      executableSha256: installation.executableSha256,
      allowedAxioms: [...allowed],

      stdout,
      stderr: res.stderr.toString("utf8"),
    };
  } finally {
    cleanupDirectory(attemptDir);
  }
}

export async function checkLeanFile(
  installation: LeanInstallation,
  opts: { source: string; theorem: string; stagingRoot: string; signal?: AbortSignal; timeoutMs?: number },
) {
  const result = await compileLean(installation, opts);
  const { error, stdout } = result;
  const source = opts.source.replace(/\r\n?/g, "\n") + "\n";
  const audit = error ? null : parseLeanAudit(stdout, opts.theorem, source.split("\n").length);
  // Compiler messages from unrestricted metaprograms cannot certify themselves.
  const plain =
    source
      .split("\n")
      .some(s => s.startsWith("theorem " + opts.theorem + " : ") || s.startsWith("theorem " + opts.theorem + " (")) &&
    opts.source
      .split(/\r?\n/)
      .every(
        row =>
          !row.trim() ||
          /^(?:theorem|axiom) [A-Za-z_][A-Za-z0-9_]*(?: \([A-Za-z_]+ : (?:Nat|Int|Bool)\))* : [A-Za-z0-9 =+()*]+(?::= (?:by )?(?:exact )?[A-Za-z_][A-Za-z0-9_]*)?$/.test(
            row,
          ),
      );
  const status =
    !audit || audit.unapprovedAxioms.length || audit.sorryCount ? "blocked" : plain ? "verified" : "unchecked";

  return { ...result, status, theorem: opts.theorem, audit };
}

// Compile the explicit selection once. Positions in the combined source are
// translated back to cell-local lines. This trace never certifies a proof.
export async function runLeanCells(
  installation: LeanInstallation,
  stagingRoot: string,
  sources: string[],
  signal?: AbortSignal,
) {
  const normalized = sources.map(s => s.replace(/\r\n?/g, "\n"));
  const source = normalized.join("\n");
  const result = await compileLean(installation, { source, stagingRoot, signal });
  let next = 1;
  const rows = normalized.map((text, i) => {
    const line = next;
    next += text.split("\n").length;
    return {
      line,
      message: "lean/" + i,
      status: "ok" as "ok" | "error",
      outputs: [] as Array<{ output_type: "stream"; name: "stdout" | "stderr"; text: string }>,
    };
  });
  for (const line of result.stdout.split(/\r?\n/)) {
    if (!line) continue;
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      m = null;
    }
    const pos = m?.pos?.line;
    const row = (Number.isInteger(pos) ? rows.findLast(r => r.line <= pos) : undefined) ?? rows[0];
    const failure = m?.severity === "error" || m?.kind === "hasSorry";
    if (failure) row.status = "error";
    const message =
      typeof m?.data === "string" && Number.isInteger(pos)
        ? pos - row.line + 1 + ":" + (m.pos.column ?? 0) + " " + m.severity + " " + m.data
        : line;
    row.outputs.push({ output_type: "stream", name: failure ? "stderr" : "stdout", text: message + "\n" });
  }
  if (result.error || result.exitCode !== 0) {
    const row = rows.find(r => r.status === "error") ?? rows[rows.length - 1];
    row.status = "error";
    row.outputs.push({
      output_type: "stream",
      name: "stderr",
      text: [result.error, result.stderr].filter(Boolean).join("\n"),
    });
  }
  return {
    rows,
    engine: "lean4",
    status: "unchecked",
    elapsedMs: result.elapsedMs,
    executableDigest: result.executableSha256,
    leanVersion: result.leanVersion,
    sourceDigest: result.sourceDigest,
    sandbox: result.sandbox,
    exitCode: result.exitCode,
  };
}
