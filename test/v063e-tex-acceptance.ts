import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { templates } from "../packages/contracts/src/paper.ts";
import { publicationFixture } from "./tex-assets.ts";
import { paperTex } from "../apps/server/src/paperTex.ts";
import { compilePaper } from "../apps/server/src/texRuntime.ts";

const [kit, output] = process.argv.slice(2);
assert(
  kit && output,
  "Usage: node test/v063e-tex-acceptance.ts KIT NEW_OUTPUT",
);
await mkdir(output);
const report = [];
for (const template of templates) {
  for (const language of ["ru", "en"] as const) {
    const title = language === "ru" ? "Период колебаний" : "Oscillation period";
    const source = paperTex(
      {
        title,
        authors: language === "ru" ? "И. Иванов" : "I. Ivanov",
        language,
        template,
        text: "# " + title + "\n\n**T** $T=2\\pi\\sqrt{m/k}$ [@fixture, p. 5]\n\n| Phase | Value |\n|:---|---:|\n| **A** | $\\alpha_1$ |\n\n$$a=b \\tag{1}$$\n\n| Sample | Observation |\n|---|---:|\n"+
          Array.from({length:96},(_,i)=>"| Record | "+(i===95?"endmarker":i)+" |").join("\n"),
      },
      "",
      [
        {
          citeKey: "fixture",
          authors: "A. Author",
          title: "Test & measurement",
          year: "2026",
        },
      ],
      publicationFixture(template, language),
    );
    const start = performance.now();
    const {
      bytes,
      hash,
      kit: runtime,
    } = await compilePaper(source, new AbortController().signal, kit);
    const name = template + "-" + language;
    await writeFile(path.join(output, name + ".pdf"), bytes);
    report.push({ name, hash, runtime, ms: performance.now() - start });
    await writeFile(
      path.join(output, "report.json"),
      JSON.stringify(report, null, 2),
    );
    console.log("PASS", name, hash);
  }
}
