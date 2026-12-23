// A request ID that is not a string is refused before the event is written. An object, an array or no ID at all used to
// reach the journal, where the SQLite index refused it: the project then failed to open.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Project } from "../packages/storage/src/index.ts";
import type { ServiceError } from "../packages/contracts/src/index.ts";

test("a request ID that is not a string is refused and leaves the project as it was", t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "adept-commit-id-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 60 }));
  const project = new Project(root);
  const commit = (requestId: unknown) =>
    project.commit({
      // The host passes on what a client sent, which can be any JSON.
      requestId: requestId as string,
      type: "SessionStarted",
      data: { sessionId: "s1", profileId: "acp:mock", permissionMode: "supervised" },
    });
  for (const id of [{ q: 1 }, ["a"], undefined, null, 5, true]) {
    assert.throws(
      () => commit(id),
      (err: ServiceError) => err.failure.code === "INVALID_REQUEST" && /requestId must be a string/.test(err.message),
      JSON.stringify(id),
    );
  }
  assert.equal(project.events.length, 0);
  commit("session");
  project.close();

  const reopened = new Project(root);
  assert.deepEqual(
    reopened.events.map(e => e.requestId),
    ["session"],
  );
  reopened.close();
});
