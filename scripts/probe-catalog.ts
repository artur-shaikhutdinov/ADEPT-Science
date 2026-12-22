import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  BUILTIN_HARNESS_PROFILES,
  HarnessManager,
  probeHarnessProfile,
  ProfileStore,
} from "../packages/harness/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

const args = process.argv.slice(2);
const live = args.includes("--live");
const onlyIdx = args.indexOf("--only");
const onlySet =
  onlyIdx >= 0 && args[onlyIdx + 1]
    ? new Set(
        args[onlyIdx + 1]
          .split(",")
          .map(s => s.trim())
          .filter(Boolean),
      )
    : null;
const outIdx = args.indexOf("--out");
const outPath = path.resolve(outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : "release/v03-live-probe.json");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "adept-live-probe-"));
const hostDir = path.join(tmp, "host");
const projDir = path.join(tmp, "project");
fs.mkdirSync(hostDir, { recursive: true });
fs.mkdirSync(projDir, { recursive: true });

const report = {
  sha: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  os: os.platform(),
  release: os.release(),
  arch: os.arch(),
  timestamp: new Date().toISOString(),
  liveRequested: live,
  only: onlySet ? [...onlySet] : null,
  harnesses: [] as Record<string, unknown>[],
};

const project = new Project(projDir);
const store = new ProfileStore(hostDir);
const manager = new HarnessManager(project, store);

try {
  for (const profile of BUILTIN_HARNESS_PROFILES) {
    const probe = probeHarnessProfile(profile, { checkVersion: true });
    const entry: Record<string, unknown> = {
      profileId: profile.id,
      name: profile.name,
      tier: profile.tier,
      cliStatus: probe.cliStatus,
      cliPath: probe.cliPath,
      cliVersion: probe.cliVersion,
      bridgeStatus: probe.bridgeStatus,
      bridgeVersion: probe.bridgeVersion,
      authStatus: probe.authStatus,
      authHint: probe.authHint,
      effectiveTransport: probe.effectiveTransport,
      capabilities: probe.capabilities,
      degradedControls: probe.degradedControls,
      ready: probe.ready,
      liveAttempted: false,
      liveStreamed: false,
    };

    const shouldRunLive = live && (!onlySet || onlySet.has(profile.id)) && probe.effectiveTransport !== null;
    if (shouldRunLive) {
      entry.liveAttempted = true;
      try {
        const session = await Promise.race([
          manager.startSession({
            profileId: profile.id,
            permissionMode: "supervised",
            allowUnverifiedAuth: true,
          }),
          new Promise<never>((_, rej) => setTimeout(() => rej(Error("Session start timed out")), 30_000)),
        ]);
        const deltas: string[] = [];
        const off = manager.onEvent(ev => {
          if (ev.sessionId === session.sessionId && ev.type === "text.delta") deltas.push(ev.text);
        });
        const res = await Promise.race([
          manager.sendTurn({
            sessionId: session.sessionId,
            prompt: "Reply with exactly ADEPT_V03_OK. Do not call any tools.",
            awaitCompletion: true,
          }),
          new Promise<never>((_, rej) => setTimeout(() => rej(Error("Turn timed out (60s)")), 60_000)),
        ]);
        off();
        // With awaitCompletion the turn has finished; sendTurn returns the "running" shape only without it.
        if (!("outcome" in res)) throw Error("Turn did not finish");
        const wire = manager.readWire(session.sessionId, 0, 500);
        entry.liveOutcome = res.outcome;
        entry.liveStreamed = res.outcome === "completed" && String(res.text || "").includes("ADEPT_V03_OK");
        entry.liveDeltaCount = deltas.length;
        entry.liveWireCount = wire.length;
        entry.liveTextSample = String(res.text || "")
          .trim()
          .slice(0, 120);
        if (res.error) entry.liveError = res.error;
      } catch (err) {
        entry.liveOutcome = "failed";
        entry.liveError = (err as Error).message;
      }
    }

    report.harnesses.push(entry);
    console.log(
      JSON.stringify({
        id: profile.id,
        cli: probe.cliStatus,
        bridge: probe.bridgeStatus,
        auth: probe.authStatus,
        version: probe.cliVersion,
        liveAttempted: entry.liveAttempted,
        liveStreamed: entry.liveStreamed,
        liveError: entry.liveError,
      }),
    );
  }
} finally {
  await manager.closeAll();
  project.close();
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  try {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
  } catch {
    // The report is written; a temporary folder that Windows still holds open is left for the OS to clean.
  }
}
