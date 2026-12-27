import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

test("CLI preserves review and transport outcomes as JSON", async t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "ADEPT квитанции "));
  const root = path.join(base, "project");
  const hostDir = path.join(base, "host");
  fs.mkdirSync(root, { recursive: true });
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 }));

  execFileSync(process.execPath, [fileURLToPath(new URL("./crash-worker.ts", import.meta.url)), root]);

  function cli(method: string, ...args: string[]) {
    const r = spawnSync(process.execPath, [CLI, method, root, ...args], {
      encoding: "utf8",
      timeout: 20000,
      env: { ...process.env, ADEPT_HOST_DIR: hostDir },
      windowsHide: true,
    });
    assert.ok(r.status === 0 || r.status === 1, r.stderr);
    return { status: r.status, value: JSON.parse(r.status === 0 ? r.stdout : r.stderr) };
  }

  const state = cli("inspect").value;
  try {
    // FUN-02 (#79): the host refuses a rejection without a reason (or a blank one) and appends nothing.
    for (const reason of [[], ["   "]]) {
      const refused = cli("reject", "R1", state.target, "null", "review-0", ...reason);
      assert.equal(refused.status, 1);
      assert.equal(refused.value.code, "INVALID_REQUEST");
    }
    assert.equal(cli("inspect").value.sequence, state.sequence);
    assert.equal(cli("receipt", "review-0").value, null);
    const receipt = cli("reject", "R1", state.target, "null", "review-1", "calibration").value;
    assert.equal(receipt.seq, 4);
    assert.equal(receipt.reason, "calibration");
    assert.deepEqual(cli("receipt", "review-1").value, receipt);
    assert.equal(cli("accept", "R1", state.target, "null", "review-1").value.code, "REQUEST_ID_REUSED");
    const loser = cli("accept", "R1", state.target, "null", "other");
    assert.equal(loser.status, 1);
    assert.equal(loser.value.code, "REVIEW_CONFLICT");
    assert.deepEqual(loser.value.details.review, receipt);
    // #110: the decision is withdrawn by its event, and the candidate can be decided again.
    const event = ["R1", state.target, "null", "withdraw-1", receipt.eventId];
    assert.equal(cli("withdraw", ...event).value.code, "INVALID_REQUEST");
    const withdrawn = cli("withdraw", ...event, "wrong solver").value;
    assert.deepEqual(
      [withdrawn.decision, withdrawn.withdrawnSeq, withdrawn.seq, withdrawn.reason],
      ["Withdrawn", 4, 5, "wrong solver"],
    );
    assert.deepEqual(cli("receipt", "withdraw-1").value, withdrawn);
    assert.equal(cli("accept", "R1", state.target, "null", "again").value.seq, 6);
    assert.equal(cli("subscribe", "3").value.events[0].eventId, receipt.eventId);
    assert.equal(cli("subscribe", "4", "wrong").value.code, "PROJECT_MISMATCH");
    assert.equal(cli("receipt", "never").value, null);
    assert.equal(cli("subscribe", "bad").value.code, "INVALID_REQUEST");
  } finally {
    spawnSync(process.execPath, [CLI, "host-shutdown"], {
      env: { ...process.env, ADEPT_HOST_DIR: hostDir },
      windowsHide: true,
    });
  }
});
