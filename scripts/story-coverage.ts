import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

type StoryPriority = "Must" | "Should" | "Could";
type StoryStatus = "Implemented" | "Partial" | "Planned";
type ParsedStoryStatus = StoryStatus | "Unspecified";

type TestCaseRef = {
  file: string;
  title: string;
};

type ParsedStory = {
  id: string;
  epic: string;
  priority: StoryPriority;
  status: ParsedStoryStatus;
  role: string;
  title: string;
};

type StoryCoverageEntry = ParsedStory & {
  testFiles: string[];
  testCases: TestCaseRef[];
};

type SummaryRow = {
  implemented: number;
  partial: number;
  planned: number;
  count: number;
};

type UnknownTag = {
  id: string;
  files: string[];
};

type StoryCoverageReport = {
  schema: 1;
  totalStories: number;
  byPriority: Record<StoryPriority, number>;
  byStatus: Record<StoryStatus, number>;
  uncoveredImplemented: string[];
  unknownTags: UnknownTag[];
  stories: StoryCoverageEntry[];
};

const STORY_ID_RE = /\bUS-\d{3}\b/g;

function normalizeLf(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function extractStoryTitle(rawBody: string): string {
  const trimmed = rawBody.trim();
  const quoted = trimmed.match(/^"([^"]+)"/);
  if (quoted) return quoted[1].trim();
  const acSplit = trimmed.split(/\s+Acceptance\b/i)[0].trim();
  return acSplit.length > 200 ? `${acSplit.slice(0, 197).trimEnd()}...` : acSplit;
}

function parseUserStoriesSection(readmeRaw: string): {
  stories: ParsedStory[];
  summaryRows: Map<string, SummaryRow>;
  hasSummaryStatusColumns: boolean;
  errors: string[];
} {
  const text = normalizeLf(readmeRaw);
  const errors: string[] = [];
  const sectionStart = text.search(/^# User Stories\b/m);
  if (sectionStart < 0) {
    return {
      stories: [],
      summaryRows: new Map(),
      hasSummaryStatusColumns: false,
      errors: ["README.md is missing '# User Stories' section"],
    };
  }
  const rest = text.slice(sectionStart);
  const licenseIdx = rest.search(/^## License\b/m);
  const section = licenseIdx >= 0 ? rest.slice(0, licenseIdx) : rest;

  const stories: ParsedStory[] = [];
  const seenIds = new Set<string>();
  let currentEpic = "";
  let inSummary = false;
  let hasSummaryStatusColumns = false;
  const summaryRows = new Map<string, SummaryRow>();

  const lines = section.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const epicMatch = line.match(/^## (E\d+)\.\s+(.+)$/);
    if (epicMatch) {
      currentEpic = epicMatch[1];
      inSummary = false;
      continue;
    }
    if (/^## Summary\b/.test(line)) {
      inSummary = true;
      continue;
    }
    if (inSummary) {
      if (line.startsWith("|")) {
        const cells = line
          .split("|")
          .slice(1, -1)
          .map(c => c.trim());
        if (cells.length >= 6 && cells[0] === "Priority" && cells[2] === "Implemented" && cells[3] === "Partial") {
          hasSummaryStatusColumns = true;
          continue;
        }
        if (cells.length >= 6 && hasSummaryStatusColumns) {
          const key = cells[0].replace(/\*\*/g, "").trim();
          if (key === "Must" || key === "Should" || key === "Could" || key === "Total") {
            const count = Number(cells[1].replace(/\*\*/g, "").trim());
            const implemented = Number(cells[2].replace(/\*\*/g, "").trim());
            const partial = Number(cells[3].replace(/\*\*/g, "").trim());
            const planned = Number(cells[4].replace(/\*\*/g, "").trim());
            if (
              Number.isInteger(count) &&
              Number.isInteger(implemented) &&
              Number.isInteger(partial) &&
              Number.isInteger(planned)
            ) {
              summaryRows.set(key, { count, implemented, partial, planned });
            } else {
              errors.push(`Invalid numeric cell in ## Summary row '${key}'`);
            }
          }
        }
      }
      continue;
    }

    const storyMatch = line.match(
      /^- \*\*(US-\d{3}) \((Must|Should|Could)(?:, rev\.\d+)?\)\*\*\s*·\s*(?:`([^`]+)`\s*·\s*)?([^·]+?)\s*·\s*(.+)$/,
    );
    if (storyMatch) {
      const id = storyMatch[1];
      const priority = storyMatch[2] as StoryPriority;
      const rawStatus = storyMatch[3]?.trim();
      const role = storyMatch[4].trim();
      const title = extractStoryTitle(storyMatch[5]);

      let status: ParsedStoryStatus = "Unspecified";
      if (rawStatus === "Implemented" || rawStatus === "Partial" || rawStatus === "Planned") {
        status = rawStatus;
      } else if (rawStatus !== undefined) {
        errors.push(`Invalid status '${rawStatus}' for ${id}`);
      }

      if (!currentEpic) {
        errors.push(`Story ${id} appeared outside an epic heading`);
      }
      if (seenIds.has(id)) {
        errors.push(`Duplicate story ID ${id} in README.md`);
      }
      seenIds.add(id);
      stories.push({ id, epic: currentEpic, priority, status, role, title });
    } else if (/^- \*\*US-\d{3}\b/.test(line)) {
      errors.push(`Unrecognized story line format: ${line.slice(0, 80)}`);
    }
  }

  return { stories, summaryRows, hasSummaryStatusColumns, errors };
}

function unescapeStringLiteral(raw: string): string {
  return raw
    .replace(/\\n/g, " ")
    .replace(/\\r/g, "")
    .replace(/\\t/g, " ")
    .replace(/\\(["'`\\])/g, "$1");
}

function extractTitleFromArgExpr(expr: string): string {
  const parts: string[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i];
    if (ch === "/" && expr[i + 1] === "/") {
      const nl = expr.indexOf("\n", i + 2);
      i = nl < 0 ? expr.length : nl + 1;
      continue;
    }
    if (ch === "/" && expr[i + 1] === "*") {
      const end = expr.indexOf("*/", i + 2);
      i = end < 0 ? expr.length : end + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      let buf = "";
      while (i < expr.length) {
        const c = expr[i];
        if (c === "\\") {
          if (i + 1 < expr.length) {
            buf += c + expr[i + 1];
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (c === quote) {
          i++;
          break;
        }
        buf += c;
        i++;
      }
      parts.push(unescapeStringLiteral(buf));
      continue;
    }
    i++;
  }
  const joined = parts.join("").replace(/\s+/g, " ").trim();
  if (joined.length > 0) return joined;
  return expr.replace(/\s+/g, " ").trim();
}

function scanTestFile(relFile: string, rawSource: string): Map<string, TestCaseRef[]> {
  const text = normalizeLf(rawSource);
  const refsByStory = new Map<string, TestCaseRef[]>();
  const addRef = (storyId: string, title: string) => {
    const list = refsByStory.get(storyId) ?? [];
    if (!list.some(item => item.file === relFile && item.title === title)) {
      list.push({ file: relFile, title });
      refsByStory.set(storyId, list);
    }
  };

  // 1. Scan `// @story ...` lines (single-line comments)
  const lines = text.split("\n");
  for (let idx = 0; idx < lines.length; idx++) {
    const m = lines[idx].match(/\/\/\s*@story\b(.*)$/);
    if (!m) continue;
    const ids = m[1].match(STORY_ID_RE);
    if (!ids) continue;
    for (const id of ids) {
      addRef(id, `@story (line ${idx + 1})`);
    }
  }

  // 2. Scan `test(...)` / `t.test(...)` / `test.skip(...)` / `test.only(...)` first argument expressions
  let i = 0;
  const len = text.length;
  const isIdentChar = (c: string) => /[A-Za-z0-9_$]/.test(c);

  while (i < len) {
    const ch = text[i];

    // Skip comments
    if (ch === "/" && text[i + 1] === "/") {
      const nl = text.indexOf("\n", i + 2);
      i = nl < 0 ? len : nl + 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      i = end < 0 ? len : end + 2;
      continue;
    }

    // Skip top-level string literals
    if (ch === '"' || ch === "'" || ch === "`") {
      const quote = ch;
      i++;
      while (i < len) {
        if (text[i] === "\\") {
          i += 2;
          continue;
        }
        if (text[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }

    // Match `test(` or `t.test(` or `test.skip(` or `test.only(`
    if (ch === "t" && text.startsWith("test", i)) {
      const prev = i > 0 ? text[i - 1] : "";
      const prevTwo = i > 1 ? text.slice(i - 2, i) : "";
      const prevThree = i > 2 ? text[i - 3] : "";
      const validPrefix = !isIdentChar(prev) && (prev !== "." || (prevTwo === "t." && !isIdentChar(prevThree)));
      if (validPrefix) {
        let j = i + 4;
        if (text.startsWith(".skip", j)) j += 5;
        else if (text.startsWith(".only", j)) j += 5;
        while (j < len && /\s/.test(text[j])) j++;
        if (text[j] === "(") {
          const argStart = j + 1;
          let k = argStart;
          let parenDepth = 0;
          let bracketDepth = 0;
          let braceDepth = 0;
          let argEnd = argStart;

          while (k < len) {
            const c = text[k];
            if (c === "/" && text[k + 1] === "/") {
              const nl = text.indexOf("\n", k + 2);
              k = nl < 0 ? len : nl + 1;
              continue;
            }
            if (c === "/" && text[k + 1] === "*") {
              const end = text.indexOf("*/", k + 2);
              k = end < 0 ? len : end + 2;
              continue;
            }
            if (c === '"' || c === "'" || c === "`") {
              const q = c;
              k++;
              while (k < len) {
                if (text[k] === "\\") {
                  k += 2;
                  continue;
                }
                if (text[k] === q) {
                  k++;
                  break;
                }
                k++;
              }
              continue;
            }
            if (c === "(") parenDepth++;
            else if (c === ")") {
              if (parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
                argEnd = k;
                break;
              }
              parenDepth--;
            } else if (c === "[") bracketDepth++;
            else if (c === "]") bracketDepth--;
            else if (c === "{") braceDepth++;
            else if (c === "}") braceDepth--;
            else if (c === "," && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
              argEnd = k;
              break;
            }
            k++;
          }

          const firstArg = text.slice(argStart, argEnd);
          const ids = firstArg.match(STORY_ID_RE);
          if (ids) {
            const title = extractTitleFromArgExpr(firstArg);
            for (const id of ids) {
              addRef(id, title);
            }
          }
          i = argStart;
          continue;
        }
      }
    }

    i++;
  }

  return refsByStory;
}

function buildCoverage(repoRoot: string): {
  report: StoryCoverageReport;
  checkErrors: string[];
} {
  const readmePath = path.join(repoRoot, "README.md");
  const testDir = path.join(repoRoot, "test");
  const readmeRaw = fs.readFileSync(readmePath, "utf8");
  const parsed = parseUserStoriesSection(readmeRaw);
  const checkErrors = [...parsed.errors];

  const allCasesByStory = new Map<string, TestCaseRef[]>();
  const testEntries = fs
    .readdirSync(testDir, { withFileTypes: true })
    .filter(ent => ent.isFile() && ent.name.endsWith(".ts"))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));

  for (const ent of testEntries) {
    const relFile = `test/${ent.name}`;
    const src = fs.readFileSync(path.join(testDir, ent.name), "utf8");
    const fileRefs = scanTestFile(relFile, src);
    for (const [storyId, refs] of fileRefs) {
      const existing = allCasesByStory.get(storyId) ?? [];
      existing.push(...refs);
      allCasesByStory.set(storyId, existing);
    }
  }

  const knownIds = new Set(parsed.stories.map(s => s.id));
  const unknownTags: UnknownTag[] = [];
  for (const [id, refs] of [...allCasesByStory.entries()].sort(([a], [b]) => a.localeCompare(b, "en"))) {
    if (!knownIds.has(id)) {
      const files = [...new Set(refs.map(r => r.file))].sort((a, b) => a.localeCompare(b, "en"));
      unknownTags.push({ id, files });
      checkErrors.push(`Unknown story tag ${id} referenced in: ${files.join(", ")}`);
    }
  }

  const byPriority: Record<StoryPriority, number> = { Must: 0, Should: 0, Could: 0 };
  const byStatus: Record<StoryStatus, number> = { Implemented: 0, Partial: 0, Planned: 0 };
  const priorityStatusCounts: Record<StoryPriority, Record<StoryStatus, number>> = {
    Must: { Implemented: 0, Partial: 0, Planned: 0 },
    Should: { Implemented: 0, Partial: 0, Planned: 0 },
    Could: { Implemented: 0, Partial: 0, Planned: 0 },
  };
  const uncoveredImplemented: string[] = [];

  const stories: StoryCoverageEntry[] = parsed.stories.map(story => {
    byPriority[story.priority]++;
    if (story.status === "Unspecified") {
      checkErrors.push(`Story ${story.id} is missing an explicit status (Implemented | Partial | Planned)`);
    } else {
      byStatus[story.status]++;
      priorityStatusCounts[story.priority][story.status]++;
    }

    const testCases = [...(allCasesByStory.get(story.id) ?? [])].sort((a, b) => {
      const fileCmp = a.file.localeCompare(b.file, "en");
      return fileCmp !== 0 ? fileCmp : a.title.localeCompare(b.title, "en");
    });
    const testFiles = [...new Set(testCases.map(c => c.file))].sort((a, b) => a.localeCompare(b, "en"));

    if (story.status === "Implemented" && testCases.length === 0) {
      uncoveredImplemented.push(story.id);
      checkErrors.push(`Implemented story ${story.id} has zero covering tests in test/*.ts`);
    }

    return {
      ...story,
      testFiles,
      testCases,
    };
  });

  if (parsed.stories.length !== 90) {
    checkErrors.push(`Expected 90 stories in README.md # User Stories, found ${parsed.stories.length}`);
  }

  if (!parsed.hasSummaryStatusColumns) {
    checkErrors.push("README.md # User Stories ## Summary table is missing Implemented/Partial/Planned columns");
  } else {
    for (const prio of ["Must", "Should", "Could"] as const) {
      const row = parsed.summaryRows.get(prio);
      if (!row) {
        checkErrors.push(`README.md ## Summary table is missing row for ${prio}`);
        continue;
      }
      const actual = priorityStatusCounts[prio];
      if (
        row.count !== byPriority[prio] ||
        row.implemented !== actual.Implemented ||
        row.partial !== actual.Partial ||
        row.planned !== actual.Planned
      ) {
        checkErrors.push(
          `README.md ## Summary row '${prio}' (${row.count}: ${row.implemented}/${row.partial}/${row.planned}) does not match parsed counts (${byPriority[prio]}: ${actual.Implemented}/${actual.Partial}/${actual.Planned})`,
        );
      }
    }
    const totalRow = parsed.summaryRows.get("Total");
    if (!totalRow) {
      checkErrors.push("README.md ## Summary table is missing Total row");
    } else if (
      totalRow.count !== stories.length ||
      totalRow.implemented !== byStatus.Implemented ||
      totalRow.partial !== byStatus.Partial ||
      totalRow.planned !== byStatus.Planned
    ) {
      checkErrors.push(
        `README.md ## Summary Total row (${totalRow.count}: ${totalRow.implemented}/${totalRow.partial}/${totalRow.planned}) does not match parsed totals (${stories.length}: ${byStatus.Implemented}/${byStatus.Partial}/${byStatus.Planned})`,
      );
    }
  }

  const report: StoryCoverageReport = {
    schema: 1,
    totalStories: stories.length,
    byPriority,
    byStatus,
    uncoveredImplemented,
    unknownTags,
    stories,
  };

  return { report, checkErrors };
}

function main(): void {
  const args = new Set(process.argv.slice(2));
  const unknownArgs = [...args].filter(a => a !== "--write" && a !== "--check");
  if (unknownArgs.length > 0) {
    process.stderr.write(`Unknown argument(s): ${unknownArgs.join(", ")}\n`);
    process.exit(1);
  }

  const runWrite = args.size === 0 || args.has("--write");
  const runCheck = args.size === 0 || args.has("--check");

  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { report, checkErrors } = buildCoverage(repoRoot);

  if (runWrite) {
    const outPath = path.join(repoRoot, "release", "story-coverage.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  }

  if (runCheck && checkErrors.length > 0) {
    for (const err of checkErrors) {
      process.stderr.write(`ERROR: ${err}\n`);
    }
    process.exit(1);
  }

  process.stdout.write(
    `story-coverage: ${report.totalStories} stories (${report.byStatus.Implemented} Implemented, ${report.byStatus.Partial} Partial, ${report.byStatus.Planned} Planned), ${report.uncoveredImplemented.length} uncovered Implemented, ${report.unknownTags.length} unknown tags\n`,
  );
}

main();
