// A project that cannot be opened is not left locked: the user can repair it and try again, also with another program.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HostServer } from "../apps/server/src/index.ts";
import { Project } from "../packages/storage/src/index.ts";

test("a project that fails to open is not left locked", async t => {
  const journal = (requestId: string) => (project: Project) => {
    const source = project.put(Buffer.from("print(1)"));
    const target = project.json({});
    const entrypoint = { logicalPath: "a.py", digest: source, size: 8, origin: "untracked" };
    const snapshot = { schema: 1, entrypoint, inputs: [], git: null };
    const run = (attempt: string, id: string) =>
      project.commit({
        requestId: id,
        type: "RunRequested",
        data: { attempt, target, source, environment: target, snapshot },
      });
    run("R1", "run/R1");
    run("R2", requestId);
  };
  const file = (name: string, text: string) => (project: Project) => {
    fs.mkdirSync(path.dirname(path.join(project.dir, name)), { recursive: true });
    fs.writeFileSync(path.join(project.dir, name), text);
  };
  // By the part of the open that throws. The second value is what the user can delete to repair the project.
  const cases: Record<string, [(project: Project) => void, string | null, RegExp]> = {
    "the script supervisor": [file("runtime", ""), "runtime", /EEXIST|ENOTDIR/],
    "reconcile, by a journal that has used its request ID": [
      journal("reconcile/R1/unknown"),
      null,
      /conflict|already|reuse/i,
    ],
    "the log jobs": [file("load/latest.json", "{"), "load/latest.json", /JSON/],
    "the streams, which come last": [file("streams", ""), "streams", /EEXIST|ENOTDIR/],
  };
  for (const [name, [damage, repair, message]] of Object.entries(cases)) {
    await t.test(name, t => {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), "adept-failed-open-"));
      const root = path.join(base, "proj");
      const project = new Project(root);
      damage(project);
      project.close();
      const server = new HostServer(path.join(base, "host"));
      t.after(async () => {
        await server.close();
        fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 20 });
      });
      for (const attempt of ["first", "second"]) {
        // Not PROJECT_LOCKED, but what is wrong with the project.
        assert.throws(() => server.openProject(root), message, attempt);
        // Another program gets the lock.
        new Project(root).close();
      }
      if (repair) {
        fs.rmSync(path.join(project.dir, repair));
        assert.equal(server.openProject(root).projectId, project.projectId);
      }
    });
  }
});
