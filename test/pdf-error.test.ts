import { test } from "node:test";
import assert from "node:assert/strict";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { pdfError } from "../apps/web/src/lib/pdfError.ts";
import { pdfFixture } from "./pdf-fixture.ts";

const t = (key: string) => key;

test("A password-protected PDF gets the app's own message, other failures keep theirs", async () => {
  const open = async (data: Buffer) => {
    const task = getDocument({ data: new Uint8Array(data) });
    try {
      return (await task.promise).numPages;
    } catch (e) {
      return pdfError(t, e);
    } finally {
      await task.destroy();
    }
  };
  assert.equal(await open(pdfFixture()), 1);
  assert.equal(await open(pdfFixture(true)), "paper.pdfPassword");
  assert.match(String(await open(Buffer.from("not a PDF"))), /Invalid PDF/);
});
