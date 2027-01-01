import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import path from "node:path";
import os from "node:os";
import fs from "node:fs";
import { Project } from "../packages/storage/src/index.ts";
import { ScienceWorkerClient } from "../packages/science/src/index.ts";
import { gallery } from "../apps/server/src/gallery.ts";
import { paperRpc } from "../apps/server/src/paper.ts";
import { checkProof, latestProof } from "../apps/server/src/lean.ts";
import { setHostKey } from "../apps/server/src/dataLinks.ts";

const prefix = process.env.ADEPT_TEST_LEAN_PREFIX;
const executableSha256 = process.env.ADEPT_TEST_LEAN_DIGEST;
test(
  "Lean receipts survive replay, bind to host and do not rewrite gallery reports",
  { skip: !prefix || !executableSha256 },
  async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "proof-receipts-"));
    const folder = path.join(root, "sample");
    const key = randomBytes(32);
    let project: Project | undefined;
    try {
      await gallery(folder, new ScienceWorkerClient());
      project = new Project(folder);
      setHostKey(project, key);
      const proof = project.results.get("LEAN1")!.artifacts[0];
      if (proof.kind !== "proof") assert.fail();
      const target = { attemptId: "LEAN1", artifactId: proof.artifactId, sourceDigest: proof.sourceDigest };
      assert.equal(latestProof(project, target), null);
      const bindingId = "gallery.lean1";
      project.commit({
        type: "Accepted",
        requestId: randomUUID(),
        data: {
          bindingId,
          attempt: target.attemptId,
          expectedAccepted: null,
          expectedTarget: project.bindings.get(bindingId)!.target,
        },
      });
      const doc = { manuscriptId: "identity-paper" };
      paperRpc(
        project,
        "manuscript.document.create",
        { ...doc, document: { title: "Identity", text: "Proof " }, expectedRevision: 0 },
        randomUUID(),
      );
      const read = () => paperRpc(project!, "manuscript.document.get", doc);
      const { revision, baseDigest } = read();
      paperRpc(
        project,
        "manuscript.bind",
        {
          ...doc,
          expectedRevision: revision,
          baseDigest,
          binding: { key: "identity", attemptId: target.attemptId, artifactId: target.artifactId },
        },
        randomUUID(),
      );
      assert.equal(read().bindings[0].status, "unverified_proof");
      const requestId = randomUUID();
      const report = await checkProof(project, root, requestId, target, {
        prefix: prefix!,
        executableSha256: executableSha256!,
      });
      assert.equal(report.status, "verified", JSON.stringify(report));
      assert.deepEqual(await checkProof(project, root, requestId, target), report);
      assert.equal(project.events.filter(e => e.type === "LeanFileChecked").length, 1);
      assert.ok(project.verify().ok);
      project.close();
      project = new Project(folder);
      setHostKey(project, key);
      assert.deepEqual(latestProof(project, target), report);
      assert.equal(read().bindings[0].status, "current");
      assert.deepEqual(project.results.get("LEAN1")!.artifacts[0], proof);
      setHostKey(project, randomBytes(32));
      assert.equal(read().bindings[0].status, "unverified_proof");
      assert.equal(latestProof(project, target), null);
    } finally {
      project?.close();
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 4 });
    }
  },
);
