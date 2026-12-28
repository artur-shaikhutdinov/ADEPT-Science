// Tells whether a PID from the state file of a run still belongs to that run. The OS gives the PID of an ended process
// to a new one, after a reboot often within minutes, so the PID alone can name any program of the user.
import * as fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";

/**
 * Written to the state file next to the PID.
 * - Linux: the boot, and the start time in clock ticks since it. `/proc` has both, and they are exact.
 * - Windows and macOS: the time right before and right after the spawn, between which the process was created. Node
 *   cannot read the start time of a process there. A system tool can (PowerShell needs about 0.3 s), but the host would
 *   wait for it at every start of a run. With the interval it is only asked when a PID is found alive in reconcile().
 *
 * `platform` is the OS that gave the PID: a project folder can be copied to a computer with another one.
 */
export type ProcessIdentity = { platform: NodeJS.Platform } & (
  { bootId: string; startTicks: string } | { spawnedFrom: number; spawnedTo: number }
);

/** `ps` on macOS gives whole seconds, and on Windows `Date.now()` is a few ms off the clock that stamps a process. */
const START_TOLERANCE_MS = 1000;
/** A longer interval (the clock was set during the spawn, or the file was changed) says too little about the process. */
const MAX_SPAWN_MS = 10_000;
const START_TIME_TIMEOUT_MS = 5000;
/** 1970-01-01 as a Windows file time, which counts 100 ns steps. */
const UNIX_EPOCH_FILETIME = 116_444_736_000_000_000n;

function linuxIdentity(pid: number) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    // The name in parentheses can hold spaces and parentheses. After it come field 3 and the rest; 22 is the start time.
    const startTicks = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
    const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    return startTicks && bootId ? { bootId, startTicks } : undefined;
  } catch {
    return undefined;
  }
}

/** The start time of a process on Windows or macOS in Unix ms, or null if the system does not tell it. */
export function processStartMs(pid: number): number | null {
  const run = (file: string, args: string[], env = process.env) =>
    spawnSync(file, args, {
      encoding: "utf8",
      env,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: START_TIME_TIMEOUT_MS,
      windowsHide: true,
    });
  if (process.platform === "win32") {
    const powershell = path.join(
      process.env.SystemRoot || "C:\\Windows",
      "System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    );
    const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`;
    const res = run(powershell, ["-NoProfile", "-NonInteractive", "-Command", command]);
    const fileTime = res.status === 0 ? res.stdout.trim() : "";
    return /^\d+$/.test(fileTime) ? Number(BigInt(fileTime) - UNIX_EPOCH_FILETIME) / 10_000 : null;
  }
  if (process.platform === "darwin") {
    const res = run("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { ...process.env, LC_ALL: "C", TZ: "UTC" });
    // For example "Thu Dec 24 20:13:05 2026".
    const start = res.status === 0 ? Date.parse(res.stdout.trim() + " UTC") : NaN;
    return Number.isNaN(start) ? null : start;
  }
  return null;
}

/** The identity of a child that was just spawned, with the time right before the spawn; undefined if there is none. */
export function identifyChild(pid: number, spawnedFrom: number): ProcessIdentity | undefined {
  const spawnedTo = Date.now();
  if (!pid) return undefined;
  const { platform } = process;
  if (platform !== "linux") return { platform, spawnedFrom, spawnedTo };
  const identity = linuxIdentity(pid);
  return identity && { platform, ...identity };
}

/**
 * Whether the living process with this PID is the one that was identified. False whenever that cannot be told: without
 * an identity (state files of older builds), with one from another OS, or if the start time cannot be read.
 */
export function isSameProcess(pid: number, identity: ProcessIdentity | undefined): boolean {
  // The state file is not validated, so the identity can be anything.
  if (typeof identity !== "object" || !identity || !Number.isInteger(pid) || pid <= 0) return false;
  if (identity.platform !== process.platform) return false;
  if ("bootId" in identity) {
    const now = linuxIdentity(pid);
    return !!now && now.bootId === identity.bootId && now.startTicks === identity.startTicks;
  }
  const { spawnedFrom, spawnedTo } = identity;
  const width = spawnedTo - spawnedFrom;
  if (!(width >= 0 && width <= MAX_SPAWN_MS)) return false;
  const start = processStartMs(pid);
  return start !== null && start >= spawnedFrom - START_TOLERANCE_MS && start <= spawnedTo + START_TOLERANCE_MS;
}
