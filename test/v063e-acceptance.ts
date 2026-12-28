// @story US-022, US-072, US-083, US-088, US-090, US-113, US-140
import type { InboxItem } from "../packages/contracts/src/browser.ts";
import { verifyPublication } from "../apps/server/src/publication.ts";
import { Project } from "../packages/storage/src/index.ts";
import fs from "node:fs";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { desktop, hostCall, removeTestDir } from "./desktop-fixture.ts";
import { pdfFixture } from "./pdf-fixture.ts";
import { HostClient, ensureHost, readHostConnectionInfo } from "../apps/server/src/index.ts";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-stand-"));
const host = path.join(dir, "host");
await ensureHost(host);
let failed = true;
try {
  // Exercise the shipped CLI across process boundaries, including its finally/close path.
  const cli = (...args: string[]) =>
    JSON.parse(
      execFileSync(process.execPath, ["dist/cli.mjs", ...args], {
        encoding: "utf8",
        env: { ...process.env, ADEPT_HOST_DIR: host, ADEPT_HOME: dir },
        timeout: 30000,
      }),
    );
  assert.equal(typeof cli("tex", "status").available, "boolean");
  const cliRoot = path.join(dir, "cli-project");
  const created = cli("manuscript", "create", cliRoot, "IPC");
  assert.equal(cli("manuscript", "list", cliRoot)[0].manuscriptId, created.manuscriptId);
  const bibFile = path.join(dir, "input.bib");
  fs.writeFileSync(bibFile, "@article{testkey,title={Model {ABC}},year={2000}}");
  assert.equal(cli("citation", "import", cliRoot, bibFile, "--preview")[0].citeKey, "testkey");
  assert.equal(cli("citation", "import", cliRoot, bibFile).imported.length, 1);
  const bibPath = cli("citation", "export", cliRoot, dir).file;
  assert.match(fs.readFileSync(bibPath, "utf8"), /testkey/);
  const sample = await hostCall(host, "host.sample.open", { kind: "gallery" });
  const id = sample.projectId;
  const { client } = await HostClient.connect({ hostDir: host, transport: "ipc", clientKind: "test" });
  try {
    const { items } = await hostCall(host, "graph.artifacts.list", {}, id);
    const refs = ["TABLE1", "TABLE2"].map(name => items.find((item: any) => item.attemptId === name)) as [any, any];
    const query = { keys: [["id", "id"] as [string, string]] };
    const create = () =>
      client.request("comparison.snapshot.create", { refs, query }, { projectId: id, requestId: "comparison-e2e" });
    const snapshot = await create();
    assert.equal(snapshot.report.table!.counts.changedRows, 1);
    assert.equal("token" in snapshot.report.table!, false);
    assert.equal((await create()).snapshotId, snapshot.snapshotId);
    const { snapshotId } = snapshot;
    assert.equal((await hostCall(host, "comparison.snapshot.verify", { snapshotId }, id)).integrity, "verified");
    const checked = await hostCall(host, "comparison.snapshot.sources", { snapshotId }, id);
    assert.deepEqual(
      checked.sides.map((side: any) => side.state),
      ["candidate_pending", "candidate_pending"],
    );
    assert.ok(checked.sides.every((side: any) => !side.ref));
    const manuscriptId = "snapshot-test";
    await client.request(
      "manuscript.document.create",
      { manuscriptId, expectedRevision: 0, document: { title: "A/B", text: "{{comparison:" + snapshotId + "}}" } },
      { projectId: id, requestId: "snapshot-test" },
    );
    const view = await hostCall(host, "manuscript.document.get", { manuscriptId }, id);
    assert.match(view.rendered, /Historical A.B snapshot/);
    assert.equal(view.allowed, false);
    assert.ok(view.issues.some((i: any) => i.code === "UNACCEPTED_RESULT"));
    const src = path.join(dir, "comparison-transfer"),
      dest = path.join(dir, "comparison-copy");
    await hostCall(host, "project.exportDirectory", { dest: src }, id);
    await hostCall(host, "project.importDirectory", { src, dest });
    const copy = new Project(dest);
    try {
      copy.verify();
      assert.equal(copy.events.filter(e => e.type === "ComparisonSnapshotCreated").length, 1);
      assert.deepEqual(JSON.parse(copy.bytes(snapshotId).toString()), snapshot.report);
    } finally {
      copy.close();
    }
    console.log("PASS comparison snapshot replay, verification and directory transfer");
    const reviewId = "table-review",
      objectionId = "table-objection";
    await client.request(
      "review.record",
      {
        reviewId,
        attempt: "TABLE1",
        reviewerProfileId: "kimi",
        verdict: "request-changes",
        summary: "Check table source",
        evidenceDigests: [refs[0].digest],
        objections: [{ objectionId, severity: "blocking", category: "numerical", summary: "Check keys" }],
      },
      { projectId: id, requestId: "table-review" },
    );
    const held = await hostCall(host, "graph.compare.v2", { refs, query }, id);
    assert.equal(held.reason, "open_blocking_objections");
    assert.equal(held.table, undefined);
    await assert.rejects(
      client.request("comparison.snapshot.create", { refs, query }, { projectId: id, requestId: "table-held" }),
      /comparison|objection/i,
    );
    assert.equal((await create()).snapshotId, snapshotId);
    await client.request(
      "review.objection.decide",
      {
        reviewId,
        objectionId,
        status: "addressed",
        reason: "Keys verified",
        resolvedByAttempt: "TABLE1",
      },
      { projectId: id, requestId: "keys-verified" },
    );
    assert.equal((await hostCall(host, "graph.compare.v2", { refs }, id)).allowed, true);
    console.log("PASS objection blocks new comparisons without invalidating prior snapshots");
  } finally {
    client.close();
  }
  const lab = await hostCall(host, "host.sample.open", { kind: "manuscript" });
  assert.notEqual(lab.projectId, id);
  const doc = await hostCall(host, "manuscript.document.get", { manuscriptId: "oscillation" }, lab.projectId);
  const impact = cli("graph", "impact", lab.root, "attempt:R1");
  assert.equal(impact.projectId, lab.projectId);
  const affected = impact.affected.map((s: { id: string }) => s.id);
  assert.ok(affected.includes("artifact:R1:period"));
  assert.equal(affected.filter((id: string) => id.startsWith("paper:manuscript_fragment:")).length, 1);
  const affectedPaper = impact.affected.find((s: any) => s.id.startsWith("paper:manuscript_fragment:"));
  assert.deepEqual([affectedPaper.parent, ...affectedPaper.additional.map((e: any) => e.parent)].sort(), [
    "artifact:R1:period",
    "artifact:R1:trajectory",
    "artifact:R1:trajectory_samples",
  ]);
  assert.ok(!affected.some((id: string) => id.includes("CAL1")));
  assert.equal(doc.bindings.length, 3);
  assert.ok(doc.issues.some((x: any) => x.code === "UNREAD_SOURCE"));
  assert.equal((await hostCall(host, "host.sample.open", { kind: "manuscript" })).projectId, lab.projectId);
  const rpc = (m: any, p = {}) => hostCall(host, m, p, id);
  const info = readHostConnectionInfo(host)!;
  const lockedPdf = path.join(dir, "locked.pdf");
  fs.writeFileSync(lockedPdf, pdfFixture(true));
  const { client: importer } = await HostClient.connect({ hostDir: host, transport: "ipc", clientKind: "test" });
  try {
    await importer.request(
      "citation.create",
      { citationId: "locked", expectedRevision: 0, source: { title: "Locked source", citeKey: "locked" } },
      { projectId: id, requestId: "locked-source" },
    );
    await importer.request(
      "library.attachment.import",
      { citationId: "locked", expectedRevision: 1, file: lockedPdf },
      { projectId: id, requestId: "locked-pdf" },
    );
  } finally {
    importer.close();
  }
  const win = await desktop(path.join(dir, "profile"), sample.root, dir, {
    hostDir: host,
    wsUrl: info.wsUrl,
    token: info.token,
  });
  try {
    await win.state(s => s.cards >= 16, "gallery");
    await win.run("click", "tab-manuscript");
    await win.state(s => s.paperReady, "papers");
    await win.run("click", "paper-create");
    await win.state(s => s.paperEditor, "editor");
    await win.run("click", "paper-save");
    await win.state(s => s.paperEditor?.includes("rev 2"), "save");
    const list = await rpc("manuscript.document.list");
    assert.equal(list.length, 2);
    assert.equal(list.find((d: any) => d.manuscriptId === "snapshot-test")?.revision, 1);
    assert.equal(list.find((d: any) => d.manuscriptId !== "snapshot-test")?.revision, 2);
    console.log("PASS editor open, save and host readback");
    // One attachment button: the library has no other source yet.
    await win.run("click", "paper-attachments");
    await win.state(s => s.pdfFiles === 1, "attached PDF");
    await win.run("click", "paper-open-pdf");
    await win.state(s => s.pdfError, "protected PDF");
    // pdf.js used to replace the message a moment later.
    await new Promise(resolve => setTimeout(resolve, 500));
    assert.equal((await win.state(s => s.pdfError, "protected PDF")).pdfError, "Password-protected PDF");
    console.log("PASS password-protected PDF names the reason");
    const target = list.find((d: any) => d.manuscriptId !== "snapshot-test");
    const manuscriptId = target.manuscriptId;
    const base = await rpc("manuscript.document.get", { manuscriptId });
    const draft = await rpc("manuscript.draft.get", { manuscriptId });
    await rpc("manuscript.draft.save", {
      manuscriptId,
      expectedRevision: base.revision,
      baseDigest: base.baseDigest,
      previous: draft?.fp,
      text: "Peer draft",
      requestId: "peer-draft",
    });
    await win.run("click", "paper-save");
    await win.state(s => s.compareEdits, "detect concurrent draft before commit");
    await win.run("click", "paper-compare-edits");
    await win.state(s => s.mergeEdits, "review base, local and remote");
    await win.run("type", { id: "paper-merged", value: "Reviewed merged text" });
    const peer = await rpc("manuscript.draft.get", { manuscriptId });
    await rpc("manuscript.draft.save", {
      manuscriptId,
      expectedRevision: base.revision,
      baseDigest: base.baseDigest,
      previous: peer.fp,
      text: "Later peer draft",
      requestId: "peer-draft-again",
    });
    await win.run("click", "paper-resolve");
    await win.state(s => s.mergeEdits && !s.mergeBusy, "prevent overwriting a second concurrent change");
    assert.equal((await rpc("manuscript.draft.get", { manuscriptId })).text, "Later peer draft");
    await win.run("click", "paper-compare-edits");
    await win.state(
      s => s.mergePeer === "Later peer draft" && s.mergeText === "Reviewed merged text",
      "refresh without losing edits",
    );
    await win.run("click", "paper-resolve");
    await win.state(s => !s.mergeEdits && s.paperEditor?.includes("Reviewed merged text"), "merged draft");
    assert.equal((await rpc("manuscript.document.get", { manuscriptId })).revision, 2);
    await win.run("click", "paper-save");
    await win.state(s => s.paperEditor?.includes("rev 3"), "commit reviewed draft");
    assert.equal((await rpc("manuscript.document.get", { manuscriptId })).text, "Reviewed merged text");
    console.log("PASS concurrent draft conflict and manual merge");
    // Issue #124: a page confirmed in the Russian interface counts for a citation inserted in the English one.
    const pagedPdf = path.join(dir, "paged.pdf");
    fs.writeFileSync(pagedPdf, pdfFixture());
    await rpc("citation.create", {
      citationId: "paged",
      expectedRevision: 0,
      source: { title: "Paged source", citeKey: "paged" },
      requestId: "paged-source",
    });
    await rpc("library.attachment.import", {
      citationId: "paged",
      expectedRevision: 1,
      file: pagedPdf,
      requestId: "paged-pdf",
    });
    const language = async (locale: "en" | "ru") => {
      // The language buttons are in the left rail, which is closed on a small display.
      const { leftRailVisible } = await win.run("read");
      if (!leftRailVisible) await win.run("click", "toggle-left-rail");
      await win.state(s => s.leftRailVisible, "left rail for the language");
      await win.run("click", "lang-" + locale);
      if (!leftRailVisible) await win.run("click", "toggle-left-rail");
    };
    await language("ru");
    await win.run("type", { id: "paper-library-search", value: "paged" });
    await win.state(
      s => s.library.sources.join() === "Paged source" && s.library.confirm?.startsWith("Подтверждаю"),
      "paged source in RU",
    );
    await win.run("click", "paper-attachments");
    await win.state(s => s.pdfFiles === 1, "PDF of the paged source");
    await win.run("click", "paper-open-pdf");
    await win.state(s => s.pdfPages === 1 && !s.pdfError, "readable PDF");
    await win.run("click", "paper-use-page");
    await win.state(s => s.library.locator === "с. 1" && s.library.confirm.endsWith(" с. 1"), "page in Russian");
    await win.run("click", "paper-confirm-reading");
    await win.state(s => s.library.locator === "с. 1" && !s.library.canConfirm, "reading confirmed in RU");
    await language("en");
    await win.state(s => s.library.confirm?.startsWith("I have read"), "English interface");
    await win.run("click", "paper-use-page");
    const inEnglish = await win.state(s => s.library.locator === "p. 1", "page in English");
    assert.equal(inEnglish.library.confirm, "I have read this passage p. 1");
    assert.equal(inEnglish.library.canConfirm, false, "the reading confirmed in Russian counts in English");
    await win.run("click", "paper-insert-citation");
    await win.state(s => s.paperEditor?.includes("[@paged, p. 1]"), "inserted citation");
    await win.run("click", "paper-save");
    await win.state(s => s.paperEditor?.includes("rev 4"), "save the citation");
    const cited = await rpc("manuscript.document.get", { manuscriptId });
    assert.deepEqual(cited.issues, [], "no UNREAD_SOURCE");
    assert.ok(cited.text.includes("[@paged, p. 1]"));
    assert.deepEqual((await rpc("citation.get", { citationId: "paged" })).read, ["p. 1"]);
    console.log("PASS page confirmed in RU counts for a citation inserted in EN");
    await win.state(s => s.paperTasks.includes("citation"), "citation in other project");
    await win.run("clickSelector", '[data-paper-group="citation"] button');
    const opened = await win.state(s => s.paperEditor?.includes("3.14159"), "open correct document from other project");
    // Opening a central tab dismisses the overlay inspector on compact displays.
    if (!opened.graphTabVisible) {
      await win.run("click", "toggle-right-rail");
      await win.state(s => s.graphTabVisible, "reopen compact inspector for graph navigation");
    }
    console.log("PASS cross-project manuscript inbox navigation");
    await win.run("click", "tab-graph");
    await win.state(s => s.graphMode === "overview" && !s.clippedInboxLabels, "graph overview");
    for (const value of ["manuscript", "result", "hypotheses", "history", "impact"]) {
      await win.run("select", { id: "graph-mode", value });
      await win.state(
        s => s.graphMode === value && s.graphNodes > 0 && (value === "impact" || Boolean(s.graphRoot)),
        "graph view " + value,
      );
    }
    await win.run("click", "inspector-nav-back");
    await win.state(s => s.graphMode === "history" && s.graphRoot, "restore history graph");
    await win.run("click", "inspector-nav-forward");
    await win.state(s => s.graphMode === "impact", "restore impact graph");
    console.log("PASS six provenance graph modes and navigation");
  } finally {
    await win.close();
  }
  const paper = { manuscriptId: "oscillation" };
  const labCall = (method: string, params = {}) => hostCall(host, method, params, lab.projectId);
  const read = () => labCall("manuscript.document.get", paper);
  const command = async (method: string, params = {}) => {
    const { revision, baseDigest } = await read();
    return labCall("manuscript." + method, {
      ...paper,
      expectedRevision: revision,
      baseDigest,
      requestId: crypto.randomUUID(),
      ...params,
    });
  };
  // Reading is simulated only for the synthetic fixture inside this temporary project.
  await labCall("citation.create", {
    source: { citeKey: "fixture", title: "Synthetic oscillator notes" },
    citationId: "fixture",
    requestId: "fixture",
    expectedRevision: 0,
  });
  await labCall("citation.confirmReading", {
    citationId: "fixture",
    requestId: "fixture-read",
    expectedRevision: 1,
    locator: "§5",
  });
  await command("revision.save", {
    document: {
      title: doc.title,
      text: doc.text.replace("@gum", "@fixture"),
      language: "ru",
    },
  });
  for (const issue of (await read()).issues) {
    assert.equal(issue.code, "UNBOUND_NUMBER");
    await command("classify", { at: issue.at, role: "constant" });
  }
  const original = await read();
  assert.ok(original.allowed);
  assert.match(original.rendered, /3\.14159/);
  const out1 = path.join(dir, "first"),
    out2 = path.join(dir, "second");
  const includePdf = process.env.ADEPT_TEST_PDF === "1";
  const first = await command("export", { dest: out1, includePdf });
  const editor = await desktop(path.join(dir, "editor-profile"), lab.root, dir, {
    hostDir: host,
    wsUrl: info.wsUrl,
    token: info.token,
  });
  const { client: inboxClient } = await HostClient.connect({ hostDir: host, transport: "ipc", clientKind: "test" });
  try {
    const subscription = await inboxClient.request("host.inbox.subscribe", {});
    const groups = (items: InboxItem[]) =>
      items
        .filter(
          i => i.projectId === lab.projectId && i.kind === "manuscript" && i.targetObjectId === paper.manuscriptId,
        )
        .map(i => i.payload.group);
    let tasks = groups(subscription.items);
    assert.deepEqual(tasks, []);
    inboxClient.onStream(subscription.streamId, ev => {
      tasks = groups((ev.payload as { items: InboxItem[] }).items);
    });
    const expectTasks = async (...expected: string[]) => {
      const deadline = Date.now() + 1000;
      while (JSON.stringify(tasks) !== JSON.stringify(expected) && Date.now() < deadline)
        await new Promise(resolve => setTimeout(resolve, 20));
      assert.deepEqual(tasks, expected);
    };
    const initial = await editor.state(s => s.cards >= 2, "lab");
    await editor.run("setZoom", 2);
    if (initial.viewportWidth >= 1000) {
      await editor.state(s => s.viewportWidth < 1000 && !s.cards, "lab overlay closed after resize");
      await editor.run("click", "toggle-right-rail");
    }
    await editor.state(s => s.cards >= 2, "lab inspector at 200%");
    await editor.run("click", "tab-manuscript");
    await editor.state(s => s.labReady, "document list");
    await editor.run("click", "paper-open-oscillation");
    await editor.state(s => s.paperEditor?.includes("3.14159"), "accepted R1");
    await editor.run("click", "lab-edit");
    await editor.state(s => s.paperBindings.includes("stale"), "stale before calculation");
    await expectTasks("stale");
    assert.equal((await read()).rendered, original.rendered);
    await assert.rejects(command("export", { dest: out2 }));
    const draft = path.join(dir, "draft");
    await command("export", { dest: draft, mode: "draft" });
    assert.match(fs.readFileSync(path.join(draft, "manuscript.md"), "utf8"), /^DRAFT/);
    const { target } = await labCall("project.inspect");
    await editor.run("click", "lab-run");
    await editor.state(s => s.paperBindings.includes("candidate_pending"), "pending R2");
    const r2 = await labCall("graph.evidence.get", { attemptId: "R2" });
    assert.equal(r2.manifest.attempt.inputRevision, target);
    assert.ok(r2.verifications.every((v: any) => v.passed));
    await assert.rejects(command("proposeUpdate", { key: "period" }));
    await editor.run("click", "lab-review");
    await editor.state(s => s.canAccept, "review R2");
    await editor.run("accept");
    await editor.state(s => s.paperBindings.includes("update_available"), "update available");
    await expectTasks("replacement");
    assert.equal((await read()).rendered, original.rendered);
    await editor.run("click", "toggle-right-rail");
    await editor.run("click", "paper-propose-all");
    await editor.state(s => s.paperBindings.includes("proposal_pending") && s.paperEditor?.includes("2.094"), "diff");
    await expectTasks("proposal");
    assert.equal((await read()).rendered, original.rendered);
    await editor.run("click", "paper-confirm-all");
    await editor.state(
      s => s.paperEditor?.includes("2.094") && !s.paperBindings.includes("proposal_pending"),
      "R2 applied",
    );
    await expectTasks();
    console.log("PASS live manuscript inbox stale, replacement, proposal and resolution");
    const updated = await read();
    assert.ok(updated.allowed && updated.bindings.every((b: any) => b.attemptId === "R2"));
    const second = await command("export", { dest: out2, includePdf });
    if (includePdf) {
      assert.match(first.hashes["manuscript.pdf"], /^[a-f0-9]{64}$/);
      assert.match(second.hashes["manuscript.pdf"], /^[a-f0-9]{64}$/);
      assert.notEqual(first.hashes["manuscript.pdf"], second.hashes["manuscript.pdf"]);
      console.log("PASS linked publication PDFs for both revisions");
      await editor.run("click", "paper-pdf-toggle");
      await editor.run("click", "paper-pdf-status");
      await editor.state(s => s.pdfReady, "PDF resources");
      await editor.run("click", "paper-pdf-final");
      await editor.state(s => s.pdfPages >= 2 && s.pdfPage === 1, "first rendered PDF page");
      await editor.run("click", "pdf-next");
      const previousPdf = await editor.state(s => s.pdfPage === 2 && !!s.pdfObject, "second rendered PDF page");
      await editor.run("click", "paper-pdf-final");
      await editor.state(
        s => s.pdfPage === 2 && s.pdfReady && !!s.pdfObject && s.pdfObject !== previousPdf.pdfObject,
        "PDF reader position",
      );
      console.log("PASS rendered PDF pages and navigation");
    }
    verifyPublication(out1, first.hashes);
    verifyPublication(out2, second.hashes);
    const tex = fs.readFileSync(path.join(out2, "manuscript.tex"), "utf8");
    assert.ok(tex.includes("\\qbezier") && tex.includes("\\begin{tabular}"));
    const evidence = process.env.ADEPT_TEST_PUBLICATIONS;
    if (evidence) {
      fs.mkdirSync(evidence);
      for (const [name, directory, snapshot] of [
        ["R1", out1, first],
        ["R2", out2, second],
      ] as const) {
        const destination = path.join(evidence, name);
        fs.cpSync(directory, destination, {
          recursive: true,
          errorOnExist: true,
          force: false,
        });
        verifyPublication(destination, snapshot.hashes);
      }
    }
    console.log("PASS live R1, independent input edit, stale, draft, R2 review and author decision");
  } finally {
    inboxClient.close();
    await editor.close();
  }
  const transfer = path.join(dir, "transfer"),
    restored = path.join(dir, "restored");
  await labCall("project.exportDirectory", { dest: transfer });
  await hostCall(host, "project.importDirectory", {
    src: transfer,
    dest: restored,
  });
  const copy = new Project(restored);
  try {
    copy.verify();
    assert.equal(copy.results.has("CAL1"), true);
    assert.ok(!copy.staleExplanation("attempt:CAL1"));
    assert.equal(copy.events.filter(e => e.type === "PublicationExported").length, 3);
    console.log("PASS restored publication history and independent calibration");
  } finally {
    copy.close();
  }
  failed = false;
} finally {
  await hostCall(host, "host.shutdown");
  removeTestDir(dir, failed);
}
