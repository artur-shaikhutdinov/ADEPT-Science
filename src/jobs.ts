import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { field } from "../packages/harness/src/json-field.ts";

function resolveLogWorker(): string {
  const here = fileURLToPath(import.meta.url);
  if (here.endsWith(".mjs")) {
    return fileURLToPath(new URL("./log-worker.mjs", import.meta.url));
  }
  return fileURLToPath(new URL("./log-worker.ts", import.meta.url));
}

export class LogJobs {
  private active: ChildProcess | null = null;
  private current: { id: string; state: string; pid: number; grandchild: number; lines: number } | null = null;
  private dir: string;
  constructor(projectDir: string) {
    this.dir = path.join(projectDir, "load");
    fs.mkdirSync(this.dir, { recursive: true });
    const meta = path.join(this.dir, "latest.json");
    if (fs.existsSync(meta)) {
      this.current = JSON.parse(fs.readFileSync(meta, "utf8"));
      if (this.current?.state === "running" || this.current?.state === "cancelling") this.current.state = "unknown";
    }
  }
  private save() {
    const file = path.join(this.dir, "latest.json");
    fs.writeFileSync(file + ".tmp", JSON.stringify(this.current));
    fs.renameSync(file + ".tmp", file);
  }
  status() {
    return this.current;
  }
  start(count = 100000, delay = 5) {
    if (
      this.active ||
      !Number.isInteger(count) ||
      count < 1 ||
      count > 100000 ||
      !Number.isInteger(delay) ||
      delay < 0 ||
      delay > 100
    )
      throw Error("Invalid or overlapping workload");
    const id = randomUUID(),
      log = path.join(this.dir, id + ".log"),
      fd = fs.openSync(log, "wx");
    let child: ChildProcess;
    try {
      child = spawn(process.execPath, [resolveLogWorker(), String(count), String(delay)], {
        detached: process.platform !== "win32",
        stdio: ["ignore", fd, "ignore", "ipc"],
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      });
    } finally {
      fs.closeSync(fd);
    }
    const job = { id, state: "running", pid: child.pid || 0, grandchild: 0, lines: 0 };
    this.current = job;
    this.active = child;
    this.save();
    // The log worker reports the pid of its own child as { grandchild }.
    child.on("message", (msg: unknown) => {
      job.grandchild = Number(field(msg, "grandchild")) || 0;
      this.save();
    });
    child.on("error", () => {
      job.state = "failed";
      this.save();
    });
    child.on("close", code => {
      job.lines = Math.floor(fs.statSync(log).size / 7);
      job.state = job.state === "cancelling" ? "cancelled" : code === 0 && job.lines === count ? "completed" : "failed";
      this.active = null;
      this.save();
    });
    return job;
  }
  lines(id: string, from: number, limit = 2000) {
    if (
      !/^[0-9a-f-]{36}$/.test(id) ||
      !Number.isSafeInteger(from) ||
      from < 0 ||
      !Number.isInteger(limit) ||
      limit < 1 ||
      limit > 5000
    )
      throw Error("Invalid log cursor");
    const file = path.join(this.dir, id + ".log");
    const total = Math.floor(fs.statSync(file).size / 7);
    const n = Math.min(limit, Math.max(0, total - from));
    const buf = Buffer.alloc(n * 7),
      fd = fs.openSync(file, "r");
    try {
      if (n && fs.readSync(fd, buf, 0, buf.length, from * 7) !== buf.length) throw Error("Incomplete log chunk");
    } finally {
      fs.closeSync(fd);
    }
    return { from, total, next: from + n, lines: n ? buf.toString("ascii").trimEnd().split("\n") : [] };
  }
  cancel(id: string) {
    if (this.current?.id !== id) throw Error("Unknown active job");
    if (!this.active?.pid) return this.current;
    this.current.state = "cancelling";
    this.save();
    if (process.platform === "win32") {
      const r = spawnSync("taskkill", ["/PID", String(this.active.pid), "/T", "/F"], { windowsHide: true });
      if (r.status !== 0 && this.active.exitCode === null) throw Error("Process tree cancellation unconfirmed");
    } else {
      process.kill(-this.active.pid, "SIGTERM");
    }
    return this.current;
  }
}
