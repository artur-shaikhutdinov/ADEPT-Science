import { publicationFixture } from "./tex-assets.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { templates } from "../packages/contracts/src/paper.ts";
import { paperTex } from "../apps/server/src/paperTex.ts";

const sample = {
  title: "Период колебаний",
  authors: "И. Иванов",
  language: "ru" as const,
  text: "# Измерения\n\n**Период** $T=2\\pi\\sqrt{m/k}$.",
};
test("Publication TeX preserves math and prevents commands in source text", () => {
  for (const template of templates) {
    const source = paperTex({ ...sample, template });
    assert.ok(source.includes("\\(T=2\\pi\\sqrt{m/k}\\)"));
    assert.ok(source.includes("\\section{Измерения}"));
    assert.throws(() =>
      paperTex({ ...sample, template, text: "$\\input{foreign}$" }),
    );
    assert.throws(() =>
      paperTex({ ...sample, template, text: "$^^5cinput{foreign}$" }),
    );
    assert.ok(
      !paperTex({
        ...sample,
        template,
        title: "\\input{x}",
        text: "\\write18{x}",
      }).includes("\\input"),
    );
  }
});
// Test-only smoke check. Only fixed fixtures are passed to the compiler.
const engine = process.env.ADEPT_TEST_TECTONIC,
  bundle = process.env.ADEPT_TEST_TEX_BUNDLE;
test(
  "Eight template fixtures compile with a fresh local TeX cache",
  { skip: !engine || !bundle },
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "Статья ADEPT "));
    t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
    fs.cpSync(bundle!, path.join(dir, "bundle"), { recursive: true });
    for (const template of templates) {
      const tex = template + ".tex";
      fs.writeFileSync(
        path.join(dir, tex),
        paperTex(
          { ...sample, template, text: sample.text + " [@fixture, p. 5]" },
          "",
          [
            {
              citeKey: "fixture",
              authors: "A. Author",
              title: "Test & measurement",
              year: "2026",
            },
          ],
          publicationFixture(template, "ru"),
        ),
      );
      const result = spawnSync(
        path.resolve(engine!),
        ["--only-cached", "--untrusted", "-b", "bundle", tex],
        {
          cwd: dir,
          timeout: 60000,
          encoding: "utf8",
          env: {
            SystemRoot: process.env.SystemRoot,
            HOME: dir,
            LOCALAPPDATA: dir,
            APPDATA: dir,
            TEMP: dir,
            TMP: dir,
            TECTONIC_CACHE_DIR: dir,
            PATH: "",
          },
        },
      );
      assert.equal(
        result.status,
        0,
        template + " " + (result.error || result.stderr),
      );
      assert.doesNotMatch(
        result.stderr,
        /missing character|undefined references|undefined citations/i,
      );
      assert.equal(
        fs
          .readFileSync(path.join(dir, template + ".pdf"))
          .subarray(0, 5)
          .toString(),
        "%PDF-",
      );
    }
  },
);

test("TeX runtime refuses unpinned resources before starting the engine", async (t) => {
  const { verifyKit } = await import("../apps/server/src/texRuntime.ts");
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-engine-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, "files.json"), "[]");
  await assert.rejects(verifyKit(root), /manifest mismatch/);
});

test("TeX staging checks engine notices before loading bundle files", {skip:!engine || !bundle}, async t=>{
  const { verifyKit }=await import("../apps/server/src/texRuntime.ts");
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"adept-tex-notices-"));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  fs.copyFileSync(engine!,path.join(root,"tectonic.exe"));
  fs.copyFileSync(path.join(bundle!,"..","files.json"),path.join(root,"files.json"));
  fs.writeFileSync(path.join(root,"engine-notices.txt"),"changed");
  await assert.rejects(verifyKit(root),/Invalid TeX resource engine-notices/);
});
