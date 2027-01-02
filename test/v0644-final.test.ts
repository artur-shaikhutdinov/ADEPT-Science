// @story US-086, US-111
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  batchSchema,
  insertParameter,
  inspectNotebook,
  parameterSource,
  widgetControl,
  type WidgetControl,
} from "../packages/contracts/src/index.ts";
import { isMathlibCached, mathlibPlan } from "../packages/execution/src/mathlib.ts";
import { rPlan, rResolvePlan } from "../packages/execution/src/r-install.ts";
import { collectRSourceFiles, detectRCompilerProfile } from "../packages/execution/src/r-source.ts";
import { environmentManager } from "../apps/server/src/environment-manager.ts";
import { Project } from "../packages/storage/src/index.ts";
import { startBatch } from "../apps/server/src/kernel.ts";

const SHA_A = "a".repeat(64);

test("V-06.4.4 widgets: all 12 standard ipywidgets validate, reject unsafe values, and generate injection-safe Python literals", () => {
  const valid: WidgetControl[] = [
    { kind: "Checkbox", variable: "flag", description: "Flag", value: true },
    { kind: "ToggleButton", variable: "toggle", description: "Toggle", value: false },
    { kind: "IntSlider", variable: "n", description: "Count", min: 0, max: 10, step: 1, value: 5 },
    { kind: "FloatSlider", variable: "alpha", description: "Alpha", min: 0, max: 1, step: 0.1, value: 0.5 },
    { kind: "BoundedIntText", variable: "steps", description: "Steps", min: 1, max: 100, step: 1, value: 25 },
    { kind: "BoundedFloatText", variable: "tol", description: "Tolerance", min: 0, max: 1, step: 0.01, value: 0.05 },
    { kind: "IntText", variable: "seed", description: "Seed", value: -42 },
    { kind: "FloatText", variable: "temp", description: "Temp", value: 273.15 },
    { kind: "Dropdown", variable: "method", description: "Method", options: ["rk45", "bdf", 2, true], value: "bdf" },
    { kind: "RadioButtons", variable: "mode", description: "Mode", options: ["fast", "exact"], value: "exact" },
    { kind: "Select", variable: "basis", description: "Basis", options: ["sto3g", "cc-pvdz"], value: "sto3g" },
    { kind: "Text", variable: "label", description: "Label", value: 'line1\n"quoted"\\path\u2028ok' },
  ];

  for (const w of valid) {
    assert.equal(widgetControl.safeParse(w).success, true, `Expected valid widget: ${w.kind}`);
  }

  // Safe Python literal generation (no raw newline or code breakouts).
  assert.equal(parameterSource(valid[0]), "flag.value = True");
  assert.equal(parameterSource(valid[1]), "toggle.value = False");
  assert.equal(parameterSource(valid[6]), "seed.value = -42");
  assert.equal(parameterSource(valid[8]), 'method.value = "bdf"');
  const textSrc = parameterSource(valid[11]);
  assert.ok(textSrc.startsWith('label.value = "') && textSrc.endsWith('"'));
  assert.ok(!textSrc.includes("\n") && !textSrc.includes("\u2028"));

  // Round-trip insertParameter for Dropdown and Text.
  const baseNb = new TextEncoder().encode(
    JSON.stringify({
      nbformat: 4,
      nbformat_minor: 5,
      metadata: {},
      cells: [
        { id: "c1", cell_type: "code", metadata: {}, source: "method = None", execution_count: null, outputs: [] },
      ],
    }),
  );
  const patched = insertParameter(baseNb, 0, valid[8], "p1");
  const parsed = inspectNotebook(patched);
  assert.equal(parsed.cells.length, 2);
  assert.equal(parsed.cells[1].source, 'method.value = "bdf"');

  // Reject invalid values: option not in list, out-of-range, oversized Text, non-finite float.
  assert.equal(
    widgetControl.safeParse({
      kind: "Dropdown",
      variable: "m",
      description: "",
      options: ["a", "b"],
      value: "c",
    }).success,
    false,
  );
  assert.equal(
    widgetControl.safeParse({
      kind: "BoundedIntText",
      variable: "k",
      description: "",
      min: 0,
      max: 5,
      step: 1,
      value: 6,
    }).success,
    false,
  );
  assert.equal(
    widgetControl.safeParse({ kind: "Text", variable: "s", description: "", value: "x".repeat(1025) }).success,
    false,
  );
  assert.equal(
    widgetControl.safeParse({ kind: "FloatText", variable: "f", description: "", value: Number.NaN }).success,
    false,
  );
});

test("V-06.4.4 Lean Mathlib notebook cells: schema, cache check and engine validation", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0644-mathlib-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  // batchSchema accepts mathlib: true.
  const verId = randomUUID();
  assert.equal(
    batchSchema.safeParse({ versionId: verId, engine: "lean4", mathlib: true, positions: [0] }).success,
    true,
  );

  // Empty host has isMathlibCached === false.
  assert.equal(await isMathlibCached(dir), false);

  // Populating all 9 pinned archives with exact sizes makes isMathlibCached === true.
  const cacheDir = path.join(dir, "toolchains", "archives", "mathlib");
  await fsp.mkdir(cacheDir, { recursive: true });
  for (const pkg of mathlibPlan().packages) {
    const f = path.join(cacheDir, pkg.sha256 + ".tgz");
    const fh = await fsp.open(f, "w");
    await fh.truncate(pkg.size);
    await fh.close();
  }
  assert.equal(await isMathlibCached(dir), true);

  // startBatch rejects mathlib: true on non-lean4 engine.
  const projDir = path.join(dir, "proj");
  fs.mkdirSync(projDir, { recursive: true });
  const project = new Project(projDir);
  try {
    const nbBytes = Buffer.from(
      JSON.stringify({
        nbformat: 4,
        nbformat_minor: 5,
        metadata: {},
        cells: [{ id: "c1", cell_type: "code", metadata: {}, source: "1 + 1", execution_count: null, outputs: [] }],
      }),
    );
    const nbDigest = project.put(nbBytes);
    const saved = project.commit({
      requestId: randomUUID(),
      type: "NotebookSaved",
      data: {
        notebookId: randomUUID(),
        name: "demo.ipynb",
        digest: nbDigest,
        size: nbBytes.length,
        cells: 1,
        previous: null,
        revision: 1,
      },
    });
    assert.throws(
      () =>
        startBatch(project, dir, randomUUID(), {
          versionId: saved.eventId,
          engine: "python",
          mathlib: true,
          positions: [0],
        }),
      /only supported for Lean 4/i,
    );
  } finally {
    project.close();
  }
});

test("V-06.4.4 managed native R compilation: compiler profile detection, strict allowlists and consent plans", async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v0644-rnative-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));

  // 1. rResolvePlan with compilers: true produces a distinct consent plan including compiler packages.
  const plainPlan = rResolvePlan("linux-x64");
  const compPlan = rResolvePlan("linux-x64", undefined, true);
  assert.notEqual(compPlan.planDigest, plainPlan.planDigest);
  assert.ok(compPlan.specs.includes("c-compiler"));
  assert.ok(compPlan.specs.includes("make"));

  // rPlan validates unpinned compiler packages alongside pinned base packages.
  const resolved = rPlan(
    "linux-x64",
    [
      {
        name: "r-base",
        version: "4.6.2",
        url: "https://conda.anaconda.org/conda-forge/linux-64/r-base-4.6.2-0.conda",
        sha256: SHA_A,
        size: 100,
      },
      {
        name: "r-irkernel",
        version: "1.3.2",
        url: "https://conda.anaconda.org/conda-forge/noarch/r-irkernel-1.3.2-0.conda",
        sha256: SHA_A,
        size: 100,
      },
      {
        name: "r-renv",
        version: "1.3.1",
        url: "https://conda.anaconda.org/conda-forge/noarch/r-renv-1.3.1-0.conda",
        sha256: SHA_A,
        size: 100,
      },
      {
        name: "c-compiler",
        version: "1.7.0",
        url: "https://conda.anaconda.org/conda-forge/linux-64/c-compiler-1.7.0-0.conda",
        sha256: SHA_A,
        size: 100,
      },
      {
        name: "cxx-compiler",
        version: "1.7.0",
        url: "https://conda.anaconda.org/conda-forge/linux-64/cxx-compiler-1.7.0-0.conda",
        sha256: SHA_A,
        size: 100,
      },
      {
        name: "make",
        version: "4.4.1",
        url: "https://conda.anaconda.org/conda-forge/linux-64/make-4.4.1-0.conda",
        sha256: SHA_A,
        size: 100,
      },
    ],
    undefined,
    true,
  );
  assert.equal(resolved.compilers, true);

  // 2. detectRCompilerProfile returns null on empty profile (never falls back to host PATH).
  const emptyProfile = path.join(dir, "empty-r");
  await fsp.mkdir(emptyProfile, { recursive: true });
  assert.equal(await detectRCompilerProfile(emptyProfile), null);

  // 3. collectRSourceFiles native input allows C sources and rejects configure / shell scripts / binaries.
  const pkgSrc = path.join(dir, "nativepkg");
  await fsp.mkdir(path.join(pkgSrc, "R"), { recursive: true });
  await fsp.mkdir(path.join(pkgSrc, "src"), { recursive: true });
  await fsp.writeFile(path.join(pkgSrc, "DESCRIPTION"), "Package: nativepkg\nVersion: 0.1.0\n");
  await fsp.writeFile(path.join(pkgSrc, "NAMESPACE"), "useDynLib(nativepkg)\n");
  await fsp.writeFile(path.join(pkgSrc, "R", "fn.R"), "add_c <- function(a, b) .Call('c_add', a, b)\n");
  await fsp.writeFile(path.join(pkgSrc, "src", "add.c"), "int c_add(int a, int b) { return a + b; }\n");
  const nativeScan = await collectRSourceFiles(pkgSrc, undefined, undefined, "native");
  assert.equal(nativeScan.name, "nativepkg");
  assert.ok(nativeScan.inventory.some(i => i.file === "src/add.c"));

  // Reject configure script in native source input.
  const badConfigure = path.join(dir, "bad-cfg");
  await fsp.cp(pkgSrc, badConfigure, { recursive: true });
  await fsp.writeFile(path.join(badConfigure, "configure"), "#!/bin/sh\necho pwn\n");
  await assert.rejects(collectRSourceFiles(badConfigure, undefined, undefined, "native"), /Unsupported package root/i);

  // Reject shell script inside src/.
  const badSrcScript = path.join(dir, "bad-src");
  await fsp.cp(pkgSrc, badSrcScript, { recursive: true });
  await fsp.writeFile(path.join(badSrcScript, "src", "hack.sh"), "#!/bin/sh\n");
  await assert.rejects(
    collectRSourceFiles(badSrcScript, undefined, undefined, "native"),
    /Unsupported native R source/i,
  );

  // 4. Native output allowlist accepts libs/nativepkg.so and rejects foreign .so or .exe.
  const installedGood = path.join(dir, "inst-good");
  const copyGood = path.join(dir, "copy-good");
  await fsp.mkdir(path.join(installedGood, "libs"), { recursive: true });
  await fsp.mkdir(copyGood, { recursive: true });
  await fsp.writeFile(path.join(installedGood, "DESCRIPTION"), "Package: nativepkg\nVersion: 0.1.0\n");
  await fsp.writeFile(path.join(installedGood, "NAMESPACE"), "useDynLib(nativepkg)\n");
  await fsp.writeFile(path.join(installedGood, "libs", "nativepkg.so"), "ELF-stub");
  const copied = await collectRSourceFiles(installedGood, undefined, copyGood, "native", "nativepkg");
  assert.ok(copied.inventory.some(i => i.file === "libs/nativepkg.so"));

  const installedForeignLib = path.join(dir, "inst-bad-lib");
  const copyBad1 = path.join(dir, "copy-bad-1");
  await fsp.cp(installedGood, installedForeignLib, { recursive: true });
  await fsp.mkdir(copyBad1, { recursive: true });
  await fsp.writeFile(path.join(installedForeignLib, "libs", "other.so"), "ELF-stub");
  await assert.rejects(
    collectRSourceFiles(installedForeignLib, undefined, copyBad1, "native", "nativepkg"),
    /Unexpected shared library/i,
  );

  const installedExe = path.join(dir, "inst-bad-exe");
  const copyBad2 = path.join(dir, "copy-bad-2");
  await fsp.cp(installedGood, installedExe, { recursive: true });
  await fsp.mkdir(copyBad2, { recursive: true });
  await fsp.writeFile(path.join(installedExe, "libs", "evil.exe"), "MZ");
  await assert.rejects(
    collectRSourceFiles(installedExe, undefined, copyBad2, "native", "nativepkg"),
    /Forbidden executable/i,
  );

  // 5. environmentManager passes compilers: true into offline R resolveOnly plan with zero network I/O.
  const manage = environmentManager();
  const planReply = await manage(
    dir,
    "proj-r",
    { engine: "r", operationId: randomUUID(), action: { kind: "plan", compilers: true } },
    () => {},
  );
  assert.equal(planReply.kind, "plan");
  assert.equal(planReply.resolveOnly, true);
  assert.equal(fs.existsSync(path.join(dir, "toolchains")), false);
  assert.ok(
    planReply.packages.some(p => p === "c-compiler" || p === "m2w64-gcc"),
    "Expected compiler package in R resolve plan",
  );
});
