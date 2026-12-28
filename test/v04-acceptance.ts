// @story US-030, US-031, US-061, US-071, US-080, US-083, US-085, US-110, US-113, US-140
import assert from "node:assert/strict";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { HostClient, HostServer } from "../apps/server/src/index.ts";

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const cliPath = path.join(repoRoot, "src", "cli.ts");

function gitSha(): string {
  try {
    return execFileSync("git", ["rev-parse", "--short", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

async function main() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-v04-accept-"));
  const hostDir = path.join(tmp, "host");
  const projDir = path.join(tmp, "project");
  fs.mkdirSync(projDir, { recursive: true });

  const server = new HostServer(hostDir);
  await server.listen();

  let wsClient: HostClient | null = null;
  const checks: Array<{ name: string; passed: boolean; detail?: string }> = [];

  try {
    const conn = await HostClient.connect({ hostDir, transport: "ws", clientKind: "v04-acceptance" });
    wsClient = conn.client;

    const opened = await wsClient.request("host.projects.open", { root: projDir });
    const pid = opened.projectId;
    const cliEnv = { ...process.env, ADEPT_HOME: tmp };
    const runCli = async (args: string[]) => {
      const { stdout } = await execFileAsync(process.execPath, [cliPath, ...args], {
        env: cliEnv,
        encoding: "utf8",
      });
      return JSON.parse(stdout);
    };

    // 1. Run R1 (k=4 N/m -> pi s) via science.oscillator.run and accept it.
    const evR1 = await wsClient.request(
      "science.oscillator.run",
      { attemptId: "R1", stiffnessNm: 4 },
      { projectId: pid },
    );
    assert.ok(Math.abs(evR1.manifest.artifacts.find(a => a.kind === "quantity")!.value! - Math.PI) < 1e-12);
    assert.equal(evR1.verifications!.length, 3);
    assert.equal(
      evR1.verifications!.every((v: any) => v.passed),
      true,
    );
    checks.push({
      name: "oscillator-R1-k4-pi",
      passed: true,
      detail: `period=${evR1.manifest.artifacts.find(a => a.kind === "quantity")!.value!}`,
    });

    const recR1 = await wsClient.request(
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
    assert.equal(recR1.candidate, "R1");
    checks.push({ name: "accept-R1", passed: true });

    // 2. Run R2 (k=9 N/m -> 2*pi/3 s) — changes target so R1 stays published but becomes stale!
    const evR2 = await wsClient.request(
      "science.oscillator.run",
      { attemptId: "R2", stiffnessNm: 9 },
      { projectId: pid },
    );
    assert.ok(Math.abs(evR2.manifest.artifacts.find(a => a.kind === "quantity")!.value! - (2 * Math.PI) / 3) < 1e-12);
    checks.push({
      name: "oscillator-R2-k9-2pi-over-3",
      passed: true,
      detail: `period=${evR2.manifest.artifacts.find(a => a.kind === "quantity")!.value!}`,
    });

    // 3. Run unit-error candidate for k=9 (without changing target) -> Pint SI units + ODE fail -> blocks normal acceptance!
    const evBad = await wsClient.request(
      "science.oscillator.run",
      { attemptId: "unit-error", stiffnessNm: 9, seedUnitError: true, updateTarget: false },
      { projectId: pid },
    );
    const pintCheck = evBad.verifications!.find((v: any) => v.engine === "units")!;
    assert.equal(pintCheck.passed, false);

    let unitBlocked = false;
    try {
      await wsClient.request(
        "review.submit",
        {
          projectId: pid,
          requestId: "accept-unit-error",
          bindingId: "oscillator.period",
          candidate: "unit-error",
          decision: "Accepted",
          expectedAccepted: "R1",
          expectedTarget: evR2.manifest.attempt.inputRevision,
        },
        { projectId: pid },
      );
    } catch (e: any) {
      unitBlocked =
        e.failure?.code === "CANDIDATE_INELIGIBLE" && e.failure?.details?.reasons?.includes("failed_checks");
    }
    assert.equal(unitBlocked, true, "Unit error must block normal acceptance");
    checks.push({ name: "unit-error-blocks-acceptance", passed: true });

    // Reject unit-error with rationale.
    await wsClient.request(
      "review.submit",
      {
        projectId: pid,
        requestId: "reject-unit-error",
        bindingId: "oscillator.period",
        candidate: "unit-error",
        decision: "Rejected",
        expectedAccepted: "R1",
        expectedTarget: evR2.manifest.attempt.inputRevision,
        reason: "Pint SI unit error (mm vs m)",
      },
      { projectId: pid },
    );
    checks.push({ name: "reject-unit-error-with-reason", passed: true });

    // 4. Compare R1 (stale, accepted) vs R2 (current, pending) via CLI graph-compare!
    const cmp = await runCli(["graph-compare", projDir, "R1", "R2"]);
    assert.equal(cmp.left.published, true);
    assert.equal(cmp.left.freshness, "stale");
    assert.equal(cmp.right.published, false);
    assert.equal(cmp.right.freshness, "current");
    assert.equal(cmp.right.review, "pending");
    assert.ok(Math.abs(cmp.primaryRatio - 2 / 3) < 1e-12);
    checks.push({ name: "cli-graph-compare-R1-vs-R2", passed: true });

    // 5. Record adversarial review with blocking objection -> blocks R2 acceptance until decided!
    await runCli([
      "review-record",
      projDir,
      JSON.stringify({
        reviewId: "rev-v04-1",
        attempt: "R2",
        bindingId: "oscillator.period",
        reviewerProfileId: "codex",
        verdict: "request-changes",
        summary: "Confirm k=9 N/m boundary tolerance",
        evidenceDigests: [evR2.manifest.artifacts.find((a: any) => a.kind === "figure")!.digest],
        objections: [
          {
            objectionId: "obj-v04-1",
            severity: "blocking",
            category: "numerical",
            summary: "Verify max abs error <= 1e-6 m at k=9 N/m",
          },
        ],
      }),
    ]);

    let objBlocked = false;
    try {
      await wsClient.request(
        "review.submit",
        {
          projectId: pid,
          requestId: "accept-R2-while-obj-open",
          bindingId: "oscillator.period",
          candidate: "R2",
          decision: "Accepted",
          expectedAccepted: "R1",
          expectedTarget: evR2.manifest.attempt.inputRevision,
        },
        { projectId: pid },
      );
    } catch (e: any) {
      objBlocked =
        e.failure?.code === "CANDIDATE_INELIGIBLE" && e.failure?.details?.reasons?.includes("open_blocking_objections");
    }
    assert.equal(objBlocked, true, "Open blocking objection must block normal acceptance");
    checks.push({ name: "blocking-objection-blocks-acceptance", passed: true });

    await runCli([
      "objection-decide",
      projDir,
      JSON.stringify({
        objectionId: "obj-v04-1",
        reviewId: "rev-v04-1",
        status: "addressed",
        reason: "SciPy trajectory check verified max error < 1e-9 m",
        resolvedByAttempt: "R2",
      }),
    ]);

    // 6. Accept R2 cleanly + verify conflicting concurrent decision receives REVIEW_CONFLICT!
    await runCli([
      "review-submit",
      projDir,
      JSON.stringify({
        requestId: "accept-R2",
        bindingId: "oscillator.period",
        candidate: "R2",
        decision: "Accepted",
        expectedAccepted: "R1",
        expectedTarget: evR2.manifest.attempt.inputRevision,
      }),
    ]);

    let conflictCaught = false;
    try {
      await wsClient.request(
        "review.submit",
        {
          projectId: pid,
          requestId: "competing-accept-R2",
          bindingId: "oscillator.period",
          candidate: "R2",
          decision: "Accepted",
          expectedAccepted: "R1",
          expectedTarget: evR2.manifest.attempt.inputRevision,
        },
        { projectId: pid },
      );
    } catch (e: any) {
      conflictCaught = e.failure?.code === "REVIEW_CONFLICT";
    }
    assert.equal(conflictCaught, true, "Competing review decision must fail with REVIEW_CONFLICT");
    checks.push({ name: "accept-R2-and-review-conflict", passed: true });

    // 7. Verify <=2-hop lineage from published binding and from SVG artifact + segmented journal + sharded CAS!
    const lin = await runCli(["graph-lineage", projDir, "binding:oscillator.period"]);
    assert.equal(lin.attemptId, "R2");
    assert.equal(lin.published, true);
    assert.ok(lin.hops <= 2);
    assert.ok(lin.checks.length >= 3);
    assert.equal(lin.reviews.length, 1);

    const segExists = fs.existsSync(path.join(projDir, ".adept", "events", "seg-000001.ndjson"));
    const shardedExists = fs.existsSync(
      path.join(
        projDir,
        ".adept",
        "objects",
        "sha256",
        evR2.manifest.artifacts.find((a: any) => a.kind === "figure")!.digest.slice(0, 2),
        evR2.manifest.artifacts.find((a: any) => a.kind === "figure")!.digest,
      ),
    );
    assert.equal(segExists, true);
    assert.equal(shardedExists, true);
    const verified = await wsClient.request("journal.verify", {}, { projectId: pid });
    assert.equal(verified.ok, true);
    checks.push({ name: "lineage-2-hops-and-segmented-sharded-storage", passed: true });

    const outDir = path.join(repoRoot, "release");
    fs.mkdirSync(outDir, { recursive: true });
    const outPath = path.join(outDir, "v04-acceptance-report.json");
    fs.writeFileSync(
      outPath,
      JSON.stringify(
        {
          schema: "adept.v04.acceptance-report.v1",
          commit: gitSha(),
          platform: process.platform,
          arch: process.arch,
          nodeVersion: process.version,
          checks,
          verified,
        },
        null,
        2,
      ) + "\n",
    );
    console.log(`V-04 acceptance passed (${checks.length}/${checks.length} checks). Report written to ${outPath}`);
  } finally {
    wsClient?.close();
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
