import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "../packages/storage/src/index.ts";
import {
  canonicalLocator,
  formatCitation,
  formatLocator,
  previewSource,
  scan,
} from "../packages/contracts/src/paper.ts";
import { runOscillatorWorkflow } from "../packages/science/src/worker.ts";
import { paperRpc } from "../apps/server/src/paper.ts";

// Issue #124: a page has one stored form and is translated only to show or export it. "с." below is the Cyrillic letter.
const LITERAL = [
  "§5",
  "гл. 2",
  "стр. 5",
  "p.5",
  "с.5",
  "5",
  "5–7",
  "p. iv",
  "p. 0",
  "p. 05",
  "P. 5",
  "С. 5",
  "c. 5", // Latin letter
  "p.  5",
  "p.\u00a05",
  "p. 5a",
  "p. 5, 7",
  "p. 5, §2",
  "pp. 5",
  "pp. 5-7", // hyphen
  "p. 5-7",
  "с. 5-7",
  "с. 5 – 7",
  "pp. 5—7", // em dash
  "",
];

test("A page has one stored form and one form per language; other places in a source stay as typed [US-021]", () => {
  for (const [typed, en, ru] of [
    ["p. 5", "p. 5", "с. 5"],
    ["с. 5", "p. 5", "с. 5"],
    ["p. 120", "p. 120", "с. 120"],
    ["pp. 5–7", "pp. 5–7", "с. 5–7"],
    ["p. 5–7", "pp. 5–7", "с. 5–7"],
    ["с. 5–7", "pp. 5–7", "с. 5–7"],
  ]) {
    assert.equal(canonicalLocator(typed), en, typed);
    assert.equal(formatLocator(typed, "en"), en, typed);
    assert.equal(formatLocator(typed, "ru"), ru, typed);
    assert.equal(canonicalLocator(formatLocator(typed, "ru")), en, typed);
  }
  for (const typed of LITERAL)
    for (const result of [canonicalLocator(typed), formatLocator(typed, "en"), formatLocator(typed, "ru")])
      assert.equal(result, typed);
});

test("A citation token changes only its page", () => {
  const show = (text: string, language: "en" | "ru") => formatCitation(scan(text)[0]!, language);
  assert.equal(show("[@key, p. 5]", "ru"), "[@key, с. 5]");
  assert.equal(show("[@key,p. 5–7 ]", "en"), "[@key,pp. 5–7 ]");
  assert.equal(show("[@p.5, с. 5]", "en"), "[@p.5, p. 5]");
  assert.equal(show("[@key, стр. 5]", "en"), "[@key, стр. 5]");
  assert.equal(show("[@key]", "ru"), "[@key]");
});

test("The preview shows pages in the language of the manuscript, also before the text is saved", () => {
  const text = "New [@key, p. 5], old [@key, с. 5–7], code `[@key, p. 5]`, own [@key, §5].";
  assert.equal(
    previewSource(text, [], undefined, "ru"),
    "New [@key, с. 5], old [@key, с. 5–7], code `[@key, p. 5]`, own [@key, §5].",
  );
  assert.equal(
    previewSource(text, [], undefined, "en"),
    "New [@key, p. 5], old [@key, pp. 5–7], code `[@key, p. 5]`, own [@key, §5].",
  );
  assert.equal(previewSource(text, []), text);
});

type Call = (method: string, p: Record<string, unknown>) => any;
function open(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-page-"));
  const project = new Project(path.join(dir, "project"));
  t.after(() => {
    project.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10 });
  });
  let n = 0;
  const call: Call = (method, p) => paperRpc(project, method, p, "page-" + ++n);
  /** Writes the next revision of a record exactly as given, like the journal of an older version. */
  const legacy = (type: string, kind: string, id: string, value: Record<string, unknown>) => {
    const last = project.events.findLast(e => (e.data.data as { logicalId?: string } | undefined)?.logicalId === id)!;
    const revision = (last.data.data as { revision: number }).revision + 1;
    const record = { ...JSON.parse(project.bytes(String(last.data.digest)).toString()), ...value, revision };
    project.commit({
      requestId: "legacy-" + ++n,
      type,
      data: {
        kind,
        label: record.title,
        nodeId: "paper:" + kind + ":" + id + ":" + revision,
        digest: project.json(record),
        data: { logicalId: id, revision, commandDigest: "legacy" },
        edges: [{ kind: "supersedes", targetId: last.data.nodeId }],
      },
    });
  };
  const read = (manuscriptId: string) => paperRpc(project, "manuscript.document.get", { manuscriptId });
  const change = (manuscriptId: string, method: string, p: Record<string, unknown>) => {
    const { revision, baseDigest } = read(manuscriptId);
    return call("manuscript." + method, { manuscriptId, expectedRevision: revision, baseDigest, ...p });
  };
  const write = (manuscriptId: string, text: string, language = "en") => {
    call("manuscript.document.create", {
      manuscriptId,
      expectedRevision: 0,
      document: { title: "Study", text, language },
    });
    return read(manuscriptId);
  };
  call("citation.create", { citationId: "s", expectedRevision: 0, source: { title: "Source", citeKey: "key" } });
  const confirm = (locator: string) =>
    call("citation.confirmReading", {
      citationId: "s",
      expectedRevision: call("citation.get", { citationId: "s" }).revision,
      locator,
    });
  const readIn = (...places: string[]) => legacy("CitationReadingConfirmed", "citation", "s", { read: places });
  const codes = (manuscriptId: string) => read(manuscriptId).issues.map((i: { code: string }) => i.code);
  return { dir, project, call, legacy, read, change, write, confirm, readIn, codes };
}

test("A reading recorded in one language counts for a citation in the other, in both directions and for ranges", t => {
  const { readIn, write } = open(t);
  // The readings of an old journal: one page and one range in each language.
  readIn("с. 5", "p. 6", "с. 10–12", "p. 20–22");
  const cite = (...places: string[]) => places.map(place => "[@key, " + place + "]").join(" ");
  const { issues, verifiedLocators, text } = write(
    "both",
    cite("p. 5", "с. 5", "p. 6", "с. 6", "pp. 10–12", "p. 10–12", "с. 10–12", "pp. 20–22", "с. 20–22"),
  );
  assert.deepEqual(issues, []);
  assert.equal(verifiedLocators.length, 9);
  assert.equal(verifiedLocators[1].locator, "p. 5");
  assert.equal(text.includes("[@key, с. 5]"), true, "the source text of the manuscript is not rewritten");
  // Another page, a part of a range and a range with one of the pages are not the same place.
  assert.deepEqual(
    write("other", cite("p. 7", "p. 10", "pp. 5–6", "pp. 10–11")).issues.map((i: any) => i.code),
    Array(4).fill("UNREAD_SOURCE"),
  );
});

test("Other forms are compared literally", t => {
  const { readIn, write } = open(t);
  readIn("стр. 5", "5", "§5", "с. 8-9");
  let n = 0;
  const read = (place: string) => write("m" + ++n, "[@key, " + place + "]");
  for (const place of ["стр. 5", "§5", "с. 8-9"]) assert.deepEqual(read(place).issues, [], place);
  for (const place of ["p. 5", "pp. 8–9", "p.5"]) assert.equal(read(place).issues[0].code, "UNREAD_SOURCE", place);
});

test("A new reading is recorded in the stored form; hand-typed places are recorded as typed", t => {
  const { confirm, call } = open(t);
  for (const place of ["с. 5", " p. 6 ", "с. 10–12", "p. 20–22", "стр. 5", "с. 8-9"]) confirm(place);
  assert.deepEqual(call("citation.get", { citationId: "s" }).read, [
    "p. 5",
    "p. 6",
    "pp. 10–12",
    "pp. 20–22",
    "стр. 5",
    "с. 8-9",
  ]);
});

test("Reading an old project writes nothing, and a number keeps the source recorded in the other language", t => {
  const { project, readIn, write, change, legacy, read, codes } = open(t);
  readIn("с. 5");
  const text = "Observed 4.2 [@key, p. 5].";
  write("claims", text);
  change("claims", "classify", { role: "citation", at: text.indexOf("4.2"), citationAt: text.indexOf("[") });
  // The record of an older version: the same signature, and the source with the page in Russian.
  const { exceptions } = read("claims");
  const [[signature, basis]] = Object.entries<any>(exceptions);
  assert.equal(basis.source.locator, "p. 5");
  legacy("ManuscriptRevisionCommitted", "manuscript_fragment", "claims", {
    exceptions: { [signature]: { ...basis, source: { ...basis.source, locator: "с. 5" } } },
  });
  const events = project.events.length,
    last = project.events.at(-1)!.data.digest;
  const view = read("claims");
  assert.deepEqual(view.issues, []);
  assert.equal(view.resolved[0].signature, signature);
  assert.equal(view.baseDigest, last);
  assert.equal(view.exceptions[signature].source.locator, "с. 5");
  assert.equal(project.events.length, events);
  // Another page is still another source.
  legacy("ManuscriptRevisionCommitted", "manuscript_fragment", "claims", {
    exceptions: { [signature]: { ...basis, source: { ...basis.source, locator: "с. 6" } } },
  });
  assert.deepEqual(codes("claims"), ["UNBOUND_NUMBER"]);
  project.verify();
});

test("An export writes the page in the language of the manuscript, whatever form is stored", t => {
  const { dir, readIn, write, change, read } = open(t);
  readIn("с. 5", "p. 10–12", "§5", "с. 8-9");
  const text = "A [@key, p. 5], b [@key, с. 5], c [@key, с. 10–12], d [@key, §5], e [@key, с. 8-9], `[@key, p. 5]`.";
  const code = "`[@key, p. 5]`";
  for (const [language, page, range] of [
    ["en", "p. 5", "pp. 10–12"],
    ["ru", "с. 5", "с. 10–12"],
  ] as const) {
    assert.deepEqual(write(language, text, language).issues, []);
    const markdown = `A [@key, ${page}], b [@key, ${page}], c [@key, ${range}], d [@key, §5], e [@key, с. 8-9], ${code}.`;
    const source = (format: string) => change(language, "export.source", { format, mode: "final" }).content;
    assert.ok(source("md").endsWith(markdown), source("md"));
    const cite = (place: string) => "\\cite[" + place + "]{source1}";
    const tex = `A ${cite(page)}, b ${cite(page)}, c ${cite(range)}, d ${cite("§5")}, e ${cite("с. 8-9")},`;
    assert.ok(source("tex").includes(tex), source("tex"));
    const dest = path.join(dir, language);
    change(language, "export", { dest, mode: "final" });
    assert.ok(fs.readFileSync(path.join(dest, "manuscript.md"), "utf8").endsWith(markdown));
    assert.ok(fs.readFileSync(path.join(dest, "manuscript.tex"), "utf8").includes(tex));
    assert.equal(read(language).text, text);
  }
});

test("A citation with the key of a result does not add the result to an export", async t => {
  const { dir, project, write, change } = open(t);
  await runOscillatorWorkflow(project, { attemptId: "R1", stiffnessNm: 4 });
  write("m", "Text ", "ru");
  change("m", "bind", { binding: { key: "key", attemptId: "R1", artifactId: "trajectory" } });
  const assets = (name: string) => {
    const dest = path.join(dir, name);
    change("m", "export", { dest, mode: "draft" });
    return fs.readdirSync(dest).filter(f => f.startsWith("asset-")).length;
  };
  assert.ok(assets("used") > 0);
  change("m", "revision.save", { document: { title: "Study", language: "ru", text: "Text [@key, p. 5]" } });
  assert.equal(assets("unused"), 0);
});
