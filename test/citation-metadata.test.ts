import assert from "node:assert/strict";
import test from "node:test";
import { checkMetadata } from "../apps/server/src/citationMetadata.ts";
import { sourceInput } from "../packages/contracts/src/paper.ts";

const source = {
  ...sourceInput.parse({
    citeKey: "secret",
    title: "Local draft",
    year: "2024",
    doi: "https://doi.org/10.1234/ABC",
    arxiv: "2401.12345",
  }),
  revision: 1,
  citationId: "private",
};
test("Metadata compares fields without sending local content or confirming reading [US-020][US-022][US-121]", async () => {
  const result = await checkMetadata(source, "Crossref", async (url, init) => {
    assert.equal(url, "https://api.crossref.org/works/10.1234%2Fabc");
    assert.equal(init?.redirect, "error");
    assert.equal(init?.credentials, "omit");
    assert.equal(init?.body, undefined);
    return Response.json({ message: { DOI: "10.1234/ABC", title: ["Remote"], published: { "date-parts": [[2024]] } } });
  });
  assert.deepEqual(
    result.comparisons.map(x => x.status),
    ["different", "missing", "match", "missing"],
  );
  assert.equal(source.title, "Local draft");
  assert.ok(!("read" in result));
});
test("DataCite checks returned DOI and handles corporate authors", async () => {
  const reply = (doi: string) => async () =>
    Response.json({
      data: { attributes: { doi, titles: [{ title: "Local draft" }], creators: [{ name: "Research group" }] } },
    });
  await assert.rejects(checkMetadata(source, "DataCite", reply("10.1234/other")), /mismatch/);
  const r = await checkMetadata(source, "DataCite", reply("10.1234/abc"));
  assert.equal(r.comparisons.find(x => x.field === "authors")?.remote, "Research group");
  await assert.rejects(
    checkMetadata({ ...source, doi: "https://example.org" }, "DataCite", async () => assert.fail()),
    /Invalid/,
  );
});
test("arXiv Atom lookup handles Unicode, pinned versions and rejects DTD", async () => {
  const xml =
    '<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>https://arxiv.org/abs/2401.12345v2</id><title>Физика &amp; ML</title><author><name>A</name></author></entry></feed>';
  const fetcher = async () => new Response(xml);
  const r = await checkMetadata(source, "arXiv", fetcher);
  assert.equal(r.comparisons[0].remote, "Физика & ML");
  await assert.rejects(checkMetadata({ ...source, arxiv: "2401.12345v1" }, "arXiv", fetcher), /mismatch/);
  await assert.rejects(
    checkMetadata(source, "arXiv", async () => new Response("<!DOCTYPE feed>" + xml)),
    /Invalid/,
  );
});
