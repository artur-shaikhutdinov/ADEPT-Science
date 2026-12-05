import * as fs from "node:fs";
import path from "node:path";
import net from "node:net";
import { randomBytes } from "node:crypto";
import { Project } from "./storage.ts";
import { address } from "./local.ts";
import { LogJobs } from "./jobs.ts";
import { demo } from "./science.ts";
import { provenance } from "./contracts.ts";
import { bindingId, failureOf, ServiceError } from "./review.ts";
import { ScriptSupervisor } from "../packages/execution/src/index.ts";

export function serve(root: string, p: Project) {
  const jobs = new LogJobs(p.dir);
  const supervisor = new ScriptSupervisor(p, root);
  supervisor.reconcile();

  const token = randomBytes(32).toString("hex");
  const endpoint = address(root);
  if (process.platform !== "win32" && fs.existsSync(endpoint)) fs.unlinkSync(endpoint);
  fs.writeFileSync(path.join(p.dir, "session.key"), token, { mode: 0o600 });
  fs.writeFileSync(path.join(p.dir, "endpoint"), endpoint, { mode: 0o600 });
  let busy = false;

  async function dispatch(method: string, a: any[]) {
    p.assertHealthy();
    switch (method) {
      case "ping":
        return { pid: process.pid, rss: process.memoryUsage.rss() };
      case "notebook": {
        const trace = JSON.parse(
          fs.readFileSync(new URL("../fixtures/notebook.json", import.meta.url), "utf8"),
        );
        return trace.map((e: any) => ({ id: e.executionId, ...provenance(trace, e.executionId) }));
      }
      case "inspect":
        return p.summary();
      case "verify":
        return p.verify();
      case "evidence": {
        const e = p.evidence(a[0]);
        return { ...e, svg: p.bytes(e.manifest.artifact).toString() };
      }
      case "demo":
        if (busy) throw Error("An experiment is already running");
        busy = true;
        try {
          return await demo(p);
        } finally {
          busy = false;
        }
      case "review":
        return p.review(a[0]);
      case "receipt":
        return p.receipt(a[1] ?? p.projectId, a[0]);
      case "subscribe": {
        const page = p.subscribe(a[1] ?? p.projectId, a[0]);
        return a[2] === true && page.events.at(-1)?.seq === page.sequence
          ? { ...page, snapshot: p.summary() }
          : page;
      }
      case "accept":
      case "reject":
        return p.review({
          projectId: p.projectId,
          bindingId,
          requestId: a[3],
          decision: method === "accept" ? "Accepted" : "Rejected",
          candidate: a[0],
          expectedTarget: a[1],
          expectedAccepted: a[2] === "null" ? null : a[2],
          reason: a[4],
        });
      case "export":
        p.archive(a[0]);
        return { exported: a[0] };
      case "sandbox.probe":
        return supervisor.probe();
      case "run.start":
        return supervisor.start(a[0], a[1]);
      case "run.status":
        return supervisor.status(a[0]);
      case "run.logs":
        return supervisor.logs(
          a[0],
          (a[1] ?? "stdout") as "stdout" | "stderr",
          Number(a[2] ?? 0),
          Number(a[3] ?? 65536),
        );
      case "run.cancel":
        return await supervisor.cancel(a[0]);
      case "load":
        return jobs.start(...(a.map(Number) as [number, number]));
      case "job":
        return jobs.status();
      case "lines":
        return jobs.lines(a[0], Number(a[1]), Number(a[2] ?? 2000));
      case "cancel":
        return jobs.cancel(a[0]);
      case "shutdown":
        if (
          busy ||
          supervisor.hasActive() ||
          ["running", "cancelling"].includes(jobs.status()?.state || "")
        ) {
          throw Error("Active work must finish or be cancelled");
        }
        setImmediate(() =>
          server.close(() => {
            p.close();
            process.exit(0);
          }),
        );
        return { stopping: true };
      default:
        throw Error("Unsupported service command");
    }
  }

  const server = net.createServer(sock => {
    sock.setEncoding("utf8");
    sock.on("error", () => {});
    let buf = "";
    const read = async (data: string) => {
      buf += data;
      if (buf.length > 4 * 1024 * 1024) {
        sock.destroy();
        return;
      }
      if (!buf.includes("\n")) return;
      sock.off("data", read);
      try {
        const r = JSON.parse(buf);
        if (r.token !== token || !Array.isArray(r.args)) {
          throw new ServiceError("INVALID_REQUEST", "Invalid client");
        }
        const value = await dispatch(r.method, r.args);
        sock.end(JSON.stringify({ ok: true, value }) + "\n");
      } catch (e) {
        const failure = failureOf(e);
        sock.end(JSON.stringify({ ok: false, error: failure.message, failure }) + "\n");
        if (failure.code === "RECOVERY_REQUIRED" && server.listening) {
          server.close(() => {
            p.close();
            process.exit(1);
          });
        }
      }
    };
    sock.on("data", read);
  });
  server.listen(endpoint, () => {
    if (process.platform !== "win32") fs.chmodSync(endpoint, 0o600);
  });
}
