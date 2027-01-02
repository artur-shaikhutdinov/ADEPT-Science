import assert from "node:assert/strict";
import { test } from "node:test";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";
import { runLeanCells, checkLeanFile, parseLeanAudit, parseLeanOleanAudit } from "../packages/execution/src/lean.ts";

test("Lean olean audit requires exact nonce, theorem kind, and approved axioms", () => {
  const nonce = "0123456789abcdef0123456789abcdef";
  const ok = `ADEPT_LEAN_AUDIT_${nonce}=${JSON.stringify({ isTheorem: true, theorem: "target", axioms: ["propext"] })}`;
  assert.deepEqual(parseLeanOleanAudit(ok, "target", nonce)?.unapprovedAxioms, []);
  const badAx = `ADEPT_LEAN_AUDIT_${nonce}=${JSON.stringify({ isTheorem: true, theorem: "target", axioms: ["sorryAx"] })}`;
  assert.deepEqual(parseLeanOleanAudit(badAx, "target", nonce)?.unapprovedAxioms, ["sorryAx"]);
  const native = `ADEPT_LEAN_AUDIT_${nonce}=${JSON.stringify({ isTheorem: true, theorem: "target", axioms: ["Lean.ofReduceBool"] })}`;
  assert.equal(parseLeanOleanAudit(native, "target", nonce)?.usesNativeDecide, true);
  assert.equal(parseLeanOleanAudit(ok, "target", "f".repeat(32)), null);
  assert.equal(
    parseLeanOleanAudit(
      `ADEPT_LEAN_AUDIT_${nonce}=${JSON.stringify({ isTheorem: false, theorem: "target", axioms: [] })}`,
      "target",
      nonce,
    ),
    null,
  );
});

test("Lean audit requires exact declaration, unique compiler reports and positions", () => {
  const message = (data: string, line: number) =>
    JSON.stringify({ severity: "information", pos: { line, column: 0 }, data });
  const head = message("theorem target : True := True.intro", 3);
  const tail = message("'target' depends on axioms: [Classical.choice, sorryAx]", 4);
  const output = head + "\n" + tail;
  assert.deepEqual(parseLeanAudit(output, "target", 3)?.unapprovedAxioms, ["sorryAx"]);
  for (const value of [
    head,
    tail,
    output + "\n" + tail,
    output.replace("theorem", "def"),
    output.replace("target", "target2"),
    output + "\nnot-json",
  ])
    assert.equal(parseLeanAudit(value, "target", 3), null);
  assert.equal(parseLeanAudit(output, "target", 2), null);
});

const prefix = process.env.ADEPT_TEST_LEAN_PREFIX;
const executableSha256 = process.env.ADEPT_TEST_LEAN_DIGEST;
test("Lean fails closed without a toolchain", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "missing-lean-"));
  try {
    await assert.rejects(
      checkLeanFile(
        { prefix: root, version: "4.37.1", executableSha256: "" },
        { source: "", theorem: "target", stagingRoot: root },
      ),
      /ENOENT/,
    );
  } finally {
    fs.rmdirSync(root);
  }
});
test(
  "Lean 4 isolated compiler, transitive checks, cancellation and fresh rerun",
  { skip: !prefix || !executableSha256 },
  async () => {
    const stagingRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT доказательства "));
    try {
      const run = (source: string, signal?: AbortSignal, timeoutMs?: number) =>
        checkLeanFile(
          { prefix: prefix!, executableSha256: executableSha256!, version: "4.37.1" },
          { source, theorem: "target", stagingRoot, signal, timeoutMs },
        );
      const cells = (sources: string[]) =>
        runLeanCells({ prefix: prefix!, executableSha256: executableSha256!, version: "4.37.1" }, stagingRoot, sources);
      const pass = await cells(["def n : Nat := 40", "#eval n+2"]);
      assert.equal(pass.status, "unchecked");
      assert.equal(pass.rows[1].status, "ok");
      assert.match(pass.rows[1].outputs[0].text, /^1:.*42/);
      if (process.platform === "win32") {
        // Lake uses IO.Process.output without input. Compare a pipe to the Windows null device.
        const probe = await cells([
          `#eval show IO Unit from do
  for input in [some "", none] do
    try
      let out ← IO.Process.output { cmd := (← IO.appPath).toString, args := #["--version"] } input
      IO.println s!"piped={input.isSome} exit={out.exitCode}"
    catch e =>
      IO.println s!"piped={input.isSome} {e}"`,
        ]);
        const diagnostic = probe.rows[0].outputs.map(o => o.text).join(" ");
        console.log("Lean subprocess control", diagnostic);
        assert.match(diagnostic, /piped=true exit=0/);
      }
      const broken = await cells(["def n : Nat := 40", "theorem bad : n = 1 := rfl"]);
      assert.equal(broken.rows[1].status, "error");
      assert.match(broken.rows[1].outputs[0].text, /^1:/);
      const admitted = await cells(["theorem admitted : False := by sorry"]);
      assert.equal(admitted.rows[0].status, "error");
      const good = "theorem target : 1 = 1 := rfl";
      const first = await run(good);
      assert.equal(first.status, "verified", JSON.stringify(first));
      assert.notEqual(first.sandbox, "none");
      const bad = await run("theorem target : 1 = 2 := rfl");
      assert.equal(bad.status, "blocked");
      assert.notEqual(bad.exitCode, 0);
      assert.notEqual(first.sourceDigest, bad.sourceDigest);
      const indirect = await run("theorem step : False := by sorry\ntheorem target : False := step");
      assert.deepEqual(indirect.audit?.unapprovedAxioms, ["sorryAx"]);
      assert.equal(indirect.status, "blocked");
      const axiom = await run("axiom assumed : False\ntheorem target : False := assumed");
      assert.deepEqual(axiom.audit?.unapprovedAxioms, ["assumed"]);
      assert.equal(axiom.status, "blocked");
      const native = await run("theorem target : 1 = 1 := by native_decide");
      assert.equal(native.audit?.usesNativeDecide, true);
      assert.equal(native.status, "blocked");
      assert.equal((await run("#check True\n" + good)).status, "verified");
      const realistic = await run("\uFEFF-- comment\ntheorem target (n : Nat) : n + 0 = n := by\n  simp");
      assert.equal(realistic.status, "verified", JSON.stringify(realistic));
      const nonTheorem = await run("def target : True := True.intro");
      assert.equal(nonTheorem.status, "blocked");
      const spoofed = await run("theorem target : False := by sorry");
      assert.equal(spoofed.status, "blocked");
      assert.deepEqual(spoofed.audit?.unapprovedAxioms, ["sorryAx"]);
      const slow = "#eval IO.sleep 10000\n" + good;
      await assert.rejects(run(slow, AbortSignal.timeout(250)), { name: "TimeoutError" });
      assert.match((await run(slow, undefined, 1000)).error ?? "", /Timed out/);
      assert.equal((await run(good)).status, "verified");
      assert.deepEqual(fs.readdirSync(stagingRoot), []);
    } finally {
      fs.rmSync(stagingRoot, { recursive: true, force: true });
    }
  },
);
