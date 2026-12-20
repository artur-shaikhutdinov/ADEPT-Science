// Aggregate test evidence without exposing log contents, credentials or personal library IDs.
// node test/v063-final-acceptance.ts LOG_DIRECTORY > evidence.json
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
if (!directory) throw Error("Supply a directory containing the acceptance logs");
type Checks = Record<string, string[]>;
const cases: [string, Checks][] = [
  [
    "V2 artifacts",
    {
      stand: [
        "PASS GUM1",
        "PASS LEAN1",
        "PASS ML1",
        "PASS CUSTOM3",
        "PASS DATA1",
        "PASS TABLE1",
        "PASS FIG1",
        "PASS cross-project and digest",
      ],
    },
  ],
  ["Metrology", { unit: ["correlated GUM vs MC", "near-zero guard"] }],
  [
    "Plots",
    { unit: ["LTTB retains endpoints", "spatial sample preserves separated gaps"], plots: ["PASS PDF and provenance"] },
  ],
  [
    "Large tables",
    {
      gib1: ["observations 1048576", "CSV 1048576", "verified", "corrupt block detected"],
      gib5: ["observations 5242880", "CSV 5242880", "verified", "corrupt block detected"],
    },
  ],
  ["Calibration", { unit: ["four block models agree", "CAL1 weighted SciPy", "cancel import and calibration"] }],
  ["Units", { unit: ["Metrology preserves absolute vs interval", "mixed-unit SI normalization"] }],
  [
    "Comparisons",
    {
      electron: ["PASS objection blocks new comparisons without invalidating prior snapshots"],
      stand: [
        "PASS TABLE1 TABLE2",
        "PASS TIME1 TIME2",
        "PASS bidirectional exact figure/table comparison",
        "PASS mixed GUI",
      ],
    },
  ],
  ["Workbench", { stand: ["PASS fixed history and tab scrolling", "PASS active and background tabs, permanent chat"] }],
  [
    "Editor",
    {
      electron: [
        "PASS editor open, save and host readback",
        "PASS concurrent draft conflict and manual merge",
        "PASS cross-project manuscript inbox navigation",
        "PASS live manuscript inbox stale, replacement, proposal and resolution",
      ],
      layout: [],
    },
  ],
  [
    "P1-07",
    {
      electron: [
        "PASS live R1, independent input edit, stale, draft, R2 review and author decision",
        "PASS linked publication PDFs for both revisions",
        "PASS rendered PDF pages and navigation",
      ],
    },
  ],
  ["History", { unit: ["Impact respects independent evidence", "Superseded manuscript revisions stay in history"] }],
  [
    "Citations",
    {
      unit: [
        "BibTeX, stable source ID",
        "Paged library search reaches late sources",
        "DataCite checks returned DOI",
        "arXiv Atom lookup",
      ],
    },
  ],
  [
    "Epistemic graph",
    {
      unit: [
        "multi-evidence claims, cycles, and dead_end preservation",
        "Graph views isolate shared citations",
        "Graph hypothesis view follows branches",
      ],
      electron: ["PASS six provenance graph modes and navigation"],
    },
  ],
  ["Plan Gate isolation", { unit: ["Scenario #14: approving Plan P1"] }],
  ["Plan Gate revision", { unit: ["Scenario #15: revising a plan"] }],
  [
    "Zotero",
    {
      unit: [
        "Zotero selected notes and highlights survive transfer",
        "Zotero remembers agreed fields across restarts",
        "Zotero batch rejects changed instances",
        "Lost acknowledgement stops a Zotero batch",
      ],
      desktop: [
        "PASS collection created",
        "PASS item created",
        "PASS import",
        "PASS version conflict and updated record readback desktop",
      ],
      web: [
        "PASS collection created",
        "PASS item created",
        "PASS import",
        "PASS version conflict and updated record readback web",
      ],
    },
  ],
  ["Offline TeX", { unit: ["Eight template fixtures compile", "TeX runtime refuses unpinned resources"] }],
  [
    "Publication",
    {
      electron: [
        "PASS comparison snapshot replay, verification and directory transfer",
        "PASS restored publication history and independent calibration",
      ],
      unit: ["Number scan distinguishes formulas"],
    },
  ],
];
const files = new Map<string, { sha256: string; text: string }>();
const scenarios = cases.map(([name, checks], i) => {
  const missing: string[] = [];
  for (const [key, markers] of Object.entries(checks)) {
    if (!files.has(key)) {
      const file = join(directory, key + ".log");
      try {
        const bytes = readFileSync(file);
        files.set(key, { sha256: createHash("sha256").update(bytes).digest("hex"), text: bytes.toString("utf8") });
      } catch {
        missing.push(key + ".log");
        continue;
      }
    }
    const { text } = files.get(key)!;
    if (key === "unit" && !/^ℹ fail 0\s*$/m.test(text)) missing.push("clean unit suite");
    if (key === "layout") {
      const combinations = new Set();
      for (const line of text.split(/\r?\n/)) {
        if (!line.startsWith("{")) continue;
        const row = JSON.parse(line);
        if (row.collision === false && row.overflow === 0 && row.buttons === 0 && row.page === 0)
          combinations.add(JSON.stringify(row.args));
      }
      for (const [width, height] of [
        [820, 520],
        [1024, 768],
        [1362, 863],
        [1920, 1080],
        [2560, 1440],
      ])
        for (const zoom of [1, 1.5, 2])
          for (const lang of ["ru", "en"])
            for (const theme of ["dark", "light"]) {
              const args = JSON.stringify([width, height, zoom, lang, theme]);
              if (!combinations.has(args)) missing.push(args);
            }
    }
    if (/^(?:✖|FAIL\b|AssertionError)/m.test(text)) missing.push(key + " failure");
    for (const marker of markers)
      if (
        !text
          .split(/\r?\n/)
          .some(line =>
            key === "unit"
              ? line.startsWith("✔ ") && line.includes(marker)
              : line === marker || line.startsWith(marker + " "),
          )
      )
        missing.push(marker);
  }
  return {
    number: i + 1,
    name,
    logs: Object.keys(checks),
    evidence: missing.length ? "incomplete" : "observed",
    missing,
  };
});
const hashes = Object.fromEntries(Array.from(files, ([name, { sha256 }]) => [name + ".log", sha256]));
console.log(
  JSON.stringify(
    { scope: "Log evidence only. Release and manual acceptance require independent review.", hashes, scenarios },
    null,
    2,
  ),
);
if (scenarios.some(s => s.missing.length)) process.exitCode = 1;
