import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { normalizeSandboxGrant } from "../../contracts/src/index.ts";
import { cleanupDirectory } from "./snapshot.ts";
import { prepareLeanAuditSandbox, prepareLeanSandbox } from "./sandbox.ts";
import { executeSandboxedOnce, sandboxedRunError } from "./sandbox-runner.ts";

const digest = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const allowed = new Set(["propext", "Classical.choice", "Quot.sound"]);
const name = /^[A-Za-z_][A-Za-z0-9_']*(?:\.[A-Za-z_][A-Za-z0-9_']*)*$/;
type Message = { severity: string; data: string; pos: { line: number; column: number }; kind?: string };

const oleanAuditDriver = String.raw`import Lean.Environment
import Lean.Data.Json
import Lean.Util.Path
open Lean

def parseName (s : String) : Name :=
  (s.splitOn ".").foldl Name.str Name.anonymous

partial def collectAxioms (env : Environment) (c : Name) (visited : NameSet) (axs : Array Name) : NameSet × Array Name :=
  if visited.contains c then (visited, axs)
  else
    let visited := visited.insert c
    let walk (cs : Array Name) (vis : NameSet) (acc : Array Name) : NameSet × Array Name :=
      cs.foldl (fun (v, a) n => collectAxioms env n v a) (vis, acc)
    match env.find? c with
    | some (.axiomInfo _) => (visited, axs.push c)
    | some (.defnInfo v) =>
      let (visited, axs) := walk v.type.getUsedConstants visited axs
      walk v.value.getUsedConstants visited axs
    | some (.thmInfo v) =>
      let (visited, axs) := walk v.type.getUsedConstants visited axs
      walk v.value.getUsedConstants visited axs
    | some (.opaqueInfo v) =>
      let (visited, axs) := walk v.type.getUsedConstants visited axs
      walk v.value.getUsedConstants visited axs
    | some (.quotInfo v) => walk v.type.getUsedConstants visited axs
    | some (.inductInfo v) =>
      let (visited, axs) := walk v.type.getUsedConstants visited axs
      v.ctors.foldl (fun (vis, a) n => collectAxioms env n vis a) (visited, axs)
    | some (.ctorInfo v) => walk v.type.getUsedConstants visited axs
    | some (.recInfo v) =>
      let (visited, axs) := walk v.type.getUsedConstants visited axs
      v.rules.foldl (fun (vis, a) r => walk r.rhs.getUsedConstants vis a) (visited, axs)
    | none => (visited, axs)

def main (args : List String) : IO Unit := do
  let [thmStr, nonce] := args | throw <| IO.userError "bad args"
  let some dir ← IO.getEnv "ADEPT_INPUT_DIR" | throw <| IO.userError "missing input dir"
  let app ← IO.appPath
  let some binDir := app.parent | throw <| IO.userError "missing bin dir"
  let some sysroot := binDir.parent | throw <| IO.userError "missing sysroot"
  initSearchPath sysroot
  searchPathRef.modify (System.FilePath.mk dir :: ·)
  let env : Environment ← importModules #[{ module := Name.mkSimple "UserProof" }] {}
  let thm : Name := parseName thmStr
  match env.find? thm with
  | some (.thmInfo _) =>
    let (_, rawAxs) := collectAxioms env thm {} #[]
    let axs : Array Json := rawAxs.map (fun (a : Name) => Json.str a.toString)
    let out : Json := Json.mkObj [
      ("isTheorem", Json.bool true),
      ("theorem", Json.str thm.toString),
      ("axioms", Json.arr axs)
    ]
    IO.println s!"ADEPT_LEAN_AUDIT_{nonce}={out.compress}"
  | _ =>
    let out : Json := Json.mkObj [
      ("isTheorem", Json.bool false),
      ("theorem", Json.str thm.toString),
      ("axioms", Json.arr #[])
    ]
    IO.println s!"ADEPT_LEAN_AUDIT_{nonce}={out.compress}"
`;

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

export function parseLeanOleanAudit(stdout: string, theorem: string, nonce: string, sorryCount = 0) {
  if (!name.test(theorem) || !/^[a-f0-9]{16,64}$/.test(nonce)) return null;
  const prefix = "ADEPT_LEAN_AUDIT_" + nonce + "=";
  const line = stdout.split(/\r?\n/).findLast(row => row.startsWith(prefix));
  if (!line) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.slice(prefix.length));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  if (obj.isTheorem !== true || obj.theorem !== theorem || !Array.isArray(obj.axioms)) return null;
  const axioms: string[] = [];
  for (const ax of obj.axioms) {
    if (typeof ax !== "string" || !name.test(ax)) return null;
    axioms.push(ax);
  }
  const unapprovedAxioms = axioms.filter(x => !allowed.has(x));
  return {
    axioms,
    unapprovedAxioms,
    usesNativeDecide: axioms.some(
      x => x.includes(".native_decide.") || x === "Lean.ofReduceBool" || x === "Lean.ofReduceNat",
    ),
    sorryCount,
    declaration: "theorem " + theorem,
  };
}

function parseJsonDiagnostics(stdout: string): Message[] | null {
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
  return messages;
}

// A host-supplied private installation. This type is deliberately absent from the public RPC.
export type LeanInstallation = { prefix: string; version: string; executableSha256: string };
function validateLeanExe(installation: LeanInstallation) {
  const root = fs.realpathSync(installation.prefix);
  const exe = path.join(root, "bin", process.platform === "win32" ? "lean.exe" : "lean");
  for (const item of ["bin", "lib", "lib/lean", "lib/lean/Init", path.relative(root, exe)]) {
    const p = path.join(root, item);
    if (fs.realpathSync(p) !== p || fs.lstatSync(p).isSymbolicLink()) throw new Error("Invalid Lean toolchain layout");
  }
  if (digest(fs.readFileSync(exe)) !== installation.executableSha256)
    throw new Error("Lean executable digest mismatch");
  return exe;
}

async function compileLean(
  installation: LeanInstallation,
  opts: {
    source: string;
    theorem?: string;
    stagingRoot: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    emitOlean?: boolean;
  },
) {
  opts.signal?.throwIfAborted();
  if (
    (opts.theorem !== undefined && (!name.test(opts.theorem) || opts.theorem.length > 256)) ||
    Buffer.byteLength(opts.source) > 1024 * 1024 ||
    opts.source.includes("\0")
  )
    throw new Error("Invalid Lean input");
  const exe = validateLeanExe(installation);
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
    const source = opts.source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n") + "\n";
    const entrypointLogical = opts.emitOlean ? "UserProof.lean" : "Proof.lean";
    const inputDir = process.platform === "linux" ? "/work/in" : attemptIn;
    fs.writeFileSync(path.join(attemptIn, entrypointLogical), source);
    const spec = prepareLeanSandbox(
      {
        attemptDir,
        attemptIn,
        attemptOut,
        attemptTmp,
        entrypointLogical,
        grant,
        scriptArgs: opts.emitOlean ? ["-R", inputDir, "-o", "UserProof.olean"] : [],
      },
      exe,
      installation.version,
    );
    const start = performance.now();
    const res = await executeSandboxedOnce(spec, grant, opts.signal);
    const error = sandboxedRunError(res);
    const stdout = res.stdout.toString("utf8");
    let oleanBytes: Buffer | null = null;
    if (opts.emitOlean && !error) {
      const oleanPath = path.join(attemptOut, "UserProof.olean");
      try {
        const st = fs.lstatSync(oleanPath);
        if (st.isFile() && st.nlink === 1 && st.size > 0 && st.size <= 32 * 1024 * 1024) {
          oleanBytes = fs.readFileSync(oleanPath);
        }
      } catch {
        oleanBytes = null;
      }
    }
    return {
      exe,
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
      oleanBytes,
    };
  } finally {
    cleanupDirectory(attemptDir);
  }
}

export async function checkLeanFile(
  installation: LeanInstallation,
  opts: { source: string; theorem: string; stagingRoot: string; signal?: AbortSignal; timeoutMs?: number },
) {
  const compiled = await compileLean(installation, { ...opts, emitOlean: true });
  const { exe, oleanBytes, ...result } = compiled;
  const messages = result.error ? null : parseJsonDiagnostics(result.stdout);
  const hasError = !messages || messages.some(m => m.severity === "error");
  const sorryCount = messages ? messages.filter(m => m.kind === "hasSorry").length : 0;
  if (result.error || hasError || !oleanBytes) {
    return { ...result, status: "blocked" as const, theorem: opts.theorem, audit: null };
  }
  const grant = normalizeSandboxGrant({
    requireOsSandbox: true,
    requiredControls: ["fs-ro-inputs", "fs-staging-only", "net-deny", "proc-tree-kill"],
    network: "deny",
    timeoutMs: opts.timeoutMs ?? 30000,
    maxMemoryMiB: 2048,
    maxProcesses: 16,
    maxOutputBytes: 4194304,
  });
  const auditDir = fs.mkdtempSync(path.join(opts.stagingRoot, "lean-audit-"));
  let audit: ReturnType<typeof parseLeanOleanAudit> = null;
  let auditFailure: string | undefined;
  try {
    const [auditIn, auditOut, auditTmp] = ["in", "out", "tmp"].map(x => {
      const p = path.join(auditDir, x);
      fs.mkdirSync(p);
      return p;
    });
    fs.writeFileSync(path.join(auditIn, "UserProof.olean"), oleanBytes, { flag: "wx" });
    fs.writeFileSync(path.join(auditIn, "AdeptAudit.lean"), oleanAuditDriver, { flag: "wx" });
    const nonce = randomBytes(16).toString("hex");
    const spec = prepareLeanAuditSandbox(
      {
        attemptDir: auditDir,
        attemptIn: auditIn,
        attemptOut: auditOut,
        attemptTmp: auditTmp,
        entrypointLogical: "AdeptAudit.lean",
        grant,
        scriptArgs: [opts.theorem, nonce],
      },
      exe,
      installation.version,
    );
    const auditRes = await executeSandboxedOnce(spec, grant, opts.signal);
    const auditErr = sandboxedRunError(auditRes);
    if (!auditErr) {
      audit = parseLeanOleanAudit(auditRes.stdout.toString("utf8"), opts.theorem, nonce, sorryCount);
    } else {
      const detail = [auditRes.stderr.toString("utf8"), auditRes.stdout.toString("utf8")]
        .filter(Boolean)
        .join("\n")
        .replaceAll(auditDir, "<stage>")
        .replaceAll(opts.stagingRoot, "<host>")
        .slice(0, 1200);
      auditFailure = auditErr + (detail ? ": " + detail : "");
    }
  } finally {
    cleanupDirectory(auditDir);
  }
  const status = !audit || audit.unapprovedAxioms.length || audit.sorryCount ? "blocked" : "verified";
  return { ...result, ...(auditFailure ? { error: auditFailure } : {}), status, theorem: opts.theorem, audit };
}

// Compile the explicit selection once. Positions in the combined source are
// translated back to cell-local lines. This trace never certifies a proof.
export async function runLeanCells(
  installation: LeanInstallation,
  stagingRoot: string,
  sources: string[],
  signal?: AbortSignal,
) {
  if (sources.length === 0) throw new Error("Expected at least one Lean cell");
  const normalized = sources.map(s => s.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"));
  const source = normalized.join("\n");
  const { exe: _exe, oleanBytes: _olean, ...result } = await compileLean(installation, { source, stagingRoot, signal });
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
