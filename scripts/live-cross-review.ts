import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { HostClient, HostServer } from "../apps/server/src/index.ts";

const args = process.argv.slice(2);
const harnessIdx = args.indexOf("--harness");
const harnessId = harnessIdx >= 0 && args[harnessIdx + 1] ? args[harnessIdx + 1] : "codex";
const outIdx = args.indexOf("--out");
const outPath = path.resolve(outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : "release/v04-live-cross-review.json");

function extractJsonObject(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text.trim();
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start < 0 || end <= start) {
    throw new Error("Reviewer did not return a JSON object: " + text.slice(0, 200));
  }
  return JSON.parse(candidate.slice(start, end + 1));
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v04-cross-review-"));
  const hostDir = path.join(tmp, "host");
  const projDir = path.join(tmp, "project");
  fs.mkdirSync(hostDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });

  const server = new HostServer(hostDir);
  await server.listen();

  let client: HostClient | null = null;
  try {
    const conn = await HostClient.connect({ hostDir, transport: "ipc", clientKind: "live-cross-review" });
    client = conn.client;

    const opened = await client.request("host.projects.open", { root: projDir });
    const pid = opened.projectId;

    // 1. Run R1 (k=4), accept R1, run unit-error, run R2 (k=9).
    await client.request("science.oscillator.run", { attemptId: "R1", stiffnessNm: 4 }, { projectId: pid });
    const evR1 = await client.request("graph.evidence.get", { attemptId: "R1" }, { projectId: pid });
    await client.request(
      "review.submit",
      {
        projectId: pid,
        requestId: "accept-R1",
        bindingId: "oscillator.period",
        candidate: "R1",
        decision: "Accepted",
        expectedAccepted: null,
        expectedTarget: evR1.manifest.attempt.inputRevision,
      },
      { projectId: pid },
    );

    await client.request(
      "science.oscillator.run",
      { attemptId: "unit-error", stiffnessNm: 4, seedUnitError: true, updateTarget: false },
      { projectId: pid },
    );
    await client.request("science.oscillator.run", { attemptId: "R2", stiffnessNm: 9 }, { projectId: pid });

    const comparison = await client.request("graph.compare", { leftId: "R1", rightId: "R2" }, { projectId: pid });
    const evR2 = await client.request("graph.evidence.get", { attemptId: "R2" }, { projectId: pid });

    // 2. Dispatch a genuine blind cross-harness review via HostServer review.dispatch (fail-closed).
    const dispatched = await client.request(
      "review.dispatch",
      {
        attempt: "R2",
        bindingId: "oscillator.period",
        reviewerProfileId: harnessId,
      },
      { projectId: pid },
    );

    const lineage = await client.request("graph.lineage.get", { nodeId: "R2" }, { projectId: pid });
    const verified = await client.request("journal.verify", {}, { projectId: pid });

    const report = {
      schema: "adept.v05.live-cross-review.v1",
      commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
      timestamp: new Date().toISOString(),
      harnessId,
      reviewId: dispatched.reviewId,
      origin: dispatched.origin,
      reviewerSessionId: dispatched.reviewerSessionId,
      reviewerTurnId: dispatched.reviewerTurnId,
      evidencePacketDigest: dispatched.evidencePacketDigest,
      verdict: dispatched.verdict,
      summary: dispatched.summary,
      objectionCount: dispatched.objections.length,
      lineageReviews: lineage.reviews.length,
      journalVerified: verified.ok,
      objectsVerified: verified.objectsVerified,
    };
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify(report, null, 2));
  } finally {
    client?.close();
    await server.close();
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    } catch {
      // The review is done; a temporary folder that Windows still holds open is left for the OS to clean.
    }
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
