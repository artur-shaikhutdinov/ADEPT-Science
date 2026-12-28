import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Project } from "../packages/storage/src/index.ts";
import { dataRpc, sampleCalibration, rerunCalibration, moveSnapshot } from "../apps/server/src/data.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
function fixture(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adept-test-"));
  const root = path.join(dir, "project");
  const p = new Project(root);
  t.after(() => {
    p.close();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  const call = (name: string, args: any = {}) => dataRpc(p, name, args, undefined, true);
  async function load(file: string, extra = {}) {
    const token = await call("dataset.import.begin", { file });
    const options = { format: "csv" };
    const { columns } = await call("dataset.import.preview", { ...token, options });
    return await call("dataset.import.commit", { ...token, columns, options, ...extra });
  }
  return { call, dir, p, root, load };
}
test("external datasets must be re-linked by hash and WS cannot choose a path [US-050][US-051]", async t => {
  const { p, call, load, dir } = fixture(t);
  const file = path.join(dir, "measures.csv");
  fs.writeFileSync(file, "x,y\n1,2\n");
  await assert.rejects(dataRpc(p, "dataset.import.begin", { file }), /Local/);
  const source = await load(file, { packaged: false });
  fs.renameSync(file, file + "2");
  await assert.rejects(call("dataset.verify", { source }), /Relink/);
  await call("dataset.relink", { source, file: file + "2" });
  assert.ok((await call("dataset.verify", { source })).ok);
});

test("dataset import errors carry structured ImportProblem details (#208)", async t => {
  const { p, call, dir } = fixture(t);

  // Local-only refusal from non-local caller
  const localFile = path.join(dir, "ok.csv");
  fs.writeFileSync(localFile, "x,y\n1,2\n");
  await assert.rejects(
    () => dataRpc(p, "dataset.import.begin", { file: localFile }),
    (err: unknown) => {
      const f = (err as { failure?: { code?: string; details?: { importProblem?: string } } })?.failure;
      return f?.code === "INVALID_REQUEST" && f?.details?.importProblem === "local_only";
    },
  );

  // Empty table
  const emptyFile = path.join(dir, "empty.csv");
  fs.writeFileSync(emptyFile, "x,y\n");
  const { token: tEmpty } = await call("dataset.import.begin", { file: emptyFile });
  await assert.rejects(
    () => call("dataset.import.preview", { token: tEmpty, options: { format: "csv" } }),
    (err: unknown) => {
      const f = (err as { failure?: { code?: string; details?: { importProblem?: string } } })?.failure;
      return f?.code === "INVALID_REQUEST" && f?.details?.importProblem === "empty_table";
    },
  );

  // Invalid cell type on commit
  const badCellFile = path.join(dir, "bad-cell.csv");
  fs.writeFileSync(badCellFile, "x,y\n1,2\nnot_a_num,4\n");
  const { token: tBad } = await call("dataset.import.begin", { file: badCellFile });
  await assert.rejects(
    () =>
      call("dataset.import.commit", {
        token: tBad,
        options: { format: "csv" },
        columns: [
          { id: "c0", label: "x", type: "number", nullable: false },
          { id: "c1", label: "y", type: "number", nullable: false },
        ],
      }),
    (err: unknown) => {
      const f = (
        err as {
          failure?: {
            code?: string;
            details?: { importProblem?: string; row?: number; column?: string; expectedType?: string };
          };
        }
      )?.failure;
      return (
        f?.code === "INVALID_REQUEST" &&
        f?.details?.importProblem === "invalid_cell" &&
        f?.details?.row === 2 &&
        f?.details?.column === "c0" &&
        f?.details?.expectedType === "number"
      );
    },
  );
});
