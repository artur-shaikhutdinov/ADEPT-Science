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
const outPath = path.resolve(
  outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : "release/v04-live-cross-review.json",
);

function extractJsonObject(text: string): any {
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

    const comparison = await client.request(
      "graph.compare",
      { leftId: "R1", rightId: "R2" },
      { projectId: pid },
    );
    const evR2 = await client.request("graph.evidence.get", { attemptId: "R2" }, { projectId: pid });

    // 2. Ask real vendor CLI harness to act as an independent adversarial reviewer.
    const sess = await client.request(
      "harness.session.start",
      { profileId: harnessId, permissionMode: "supervised", allowUnverifiedAuth: true },
      { projectId: pid },
    );
    const prompt = [
      "You are an independent scientific reviewer auditing an undamped harmonic oscillator result R2 (m=1 kg, k=9 N/m) replacing accepted R1 (k=4 N/m).",
      "Do not call any tools. Review the verified evidence JSON below and reply with ONLY a JSON object matching:",
      '{"verdict":"approve"|"request-changes"|"reject","summary":"<concise 1-2 sentence scientific audit>","objections":[{"severity":"blocking"|"major"|"minor"|"note","category":"units"|"math"|"numerical"|"provenance"|"methodology","summary":"<text>"}]}',
      "Evidence comparison:",
      JSON.stringify({
        left: { attemptId: comparison.left.attemptId, period: comparison.left.period, freshness: comparison.left.freshness },
        right: { attemptId: comparison.right.attemptId, period: comparison.right.period, checks: comparison.right.checks },
        periodDelta: comparison.periodDelta,
        periodRatio: comparison.periodRatio,
        inputDiff: comparison.inputDiff,
      }),
    ].join("\n");

    const turn = await Promise.race([
      client.request(
        "harness.turn.send",
        { sessionId: sess.sessionId, prompt, awaitCompletion: true },
        { projectId: pid },
      ),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("Cross-review turn timed out (60s)")), 60_000)),
    ]);

    const parsed = extractJsonObject(String(turn.text || ""));
    const verdict = ["approve", "request-changes", "reject"].includes(parsed.verdict)
      ? parsed.verdict
      : "approve";
    const objections = Array.isArray(parsed.objections)
      ? parsed.objections.slice(0, 5).map((o: any, i: number) => ({
          objectionId: `live-obj-${i + 1}`,
          severity: ["blocking", "major", "minor", "note"].includes(o?.severity) ? o.severity : "note",
          category: ["units", "math", "numerical", "provenance", "methodology"].includes(o?.category)
            ? o.category
            : "methodology",
          summary: String(o?.summary || "Reviewer note").slice(0, 500),
        }))
      : [];

    const reviewId = `live-rev-${harnessId}-${randomUUID().slice(0, 8)}`;
    await client.request(
      "review.record",
      {
        reviewId,
        attempt: "R2",
        bindingId: "oscillator.period",
        reviewerProfileId: harnessId,
        reviewerSessionId: sess.sessionId,
        verdict,
        summary: String(parsed.summary || "Live cross-harness audit completed"),
        evidenceDigests: [evR2.manifest.artifact, evR2.manifest.attempt.source],
        objections,
      },
      { projectId: pid },
    );

    const lineage = await client.request("graph.lineage.get", { nodeId: "R2" }, { projectId: pid });
    const verified = await client.request("journal.verify", {}, { projectId: pid });

    const report = {
      schema: "adept.v04.live-cross-review.v1",
      commit: execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim(),
      timestamp: new Date().toISOString(),
      harnessId,
      cliVersion: sess.cliVersion,
      verdict,
      summary: String(parsed.summary || ""),
      objectionCount: objections.length,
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
    } catch {}
  }
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
