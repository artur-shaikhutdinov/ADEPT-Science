import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { verifyManagerNotices } from "../packages/execution/src/managers.ts";
test("Desktop checks pinned uv and elan notices on every target before packaging", async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "manager-notices-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.cp("science/manager-notices", root, { recursive: true });
  for (const target of ["win32-x64", "linux-x64", "darwin-x64", "darwin-arm64"])
    await verifyManagerNotices(root, target);
  const file = path.join(root, "uv-0.14.0", "LICENSE-MIT");
  await fs.appendFile(file, "?");
  await assert.rejects(verifyManagerNotices(root, "win32-x64"), /Unexpected license/);
  await fs.unlink(file);
  await assert.rejects(verifyManagerNotices(root, "linux-x64"), /ENOENT/);
});
