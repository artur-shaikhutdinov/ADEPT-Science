import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { confirmCrossReview, openCrossReview } from "../apps/web/src/lib/crossReviewCommands.ts";
import { useBanners } from "../apps/web/src/store/banners.ts";
import { app, chatsOf, data, fakeHost, itemsOf, openTwoProjects, settled, text } from "./web-command-fixture.ts";

// The review of an attempt by another agent, without React (R4, #64).

const banners = () => useBanners.getState();
const attempts = [
  { id: "R1", bindingId: "own", artifactDigest: "d1" },
  { id: "R2", artifactDigest: "d2" },
];

beforeEach(() => {
  openTwoProjects();
  app().setBusy(false);
  app().setInspectorTab("evidence");
  useBanners.setState(useBanners.getInitialState(), true);
  data().change("A", { summary: { projectId: "A", bindingId: "of the project", attempts } as never });
});

test("the packet is of the attempt that was asked for, else the selected one, else the last", async () => {
  const host = fakeHost();
  const ask = async (wanted?: string) => {
    void openCrossReview(host.dispatch, text, wanted);
    const { params, meta } = await host.next("review.packet.preview");
    assert.equal(meta.projectId, "A");
    return [params.attempt, params.bindingId];
  };
  assert.deepEqual(await ask(), ["R2", "of the project"]);
  data().change("A", { selectedAttemptId: "R1" });
  assert.deepEqual(await ask(), ["R1", "own"]);
  assert.deepEqual(await ask("R2"), ["R2", "of the project"]);
  assert.deepEqual(await ask("gone"), ["R2", "of the project"]);
});

test("without an attempt the window says so, and with those of the project before it does nothing", async () => {
  const host = fakeHost();
  data().openProject("B");
  await openCrossReview(host.dispatch, text);
  assert.deepEqual([host.sent.length, banners().alert], [0, null]);
  data().change("B", { summary: { projectId: "B", attempts: [] } as never });
  await openCrossReview(host.dispatch, text);
  assert.deepEqual([host.sent.length, banners().alert?.text], [0, "center.runSampleFirstError"]);
});

test("an attempt without a result is never reviewed, and no other in place of the chosen one (#206)", async () => {
  const host = fakeHost();
  const show = (list: object[]) =>
    data().change("A", { summary: { projectId: "A", bindingId: "b", attempts: list } as never });
  show([...attempts, { id: "R3" }]);
  void openCrossReview(host.dispatch, text);
  assert.equal((await host.next("review.packet.preview")).params.attempt, "R2");

  const refused = async (message: string, wanted?: string) => {
    useBanners.setState({ alert: null });
    await openCrossReview(host.dispatch, text, wanted);
    await settled();
    assert.deepEqual([host.sent.length, banners().alert], [0, { projectId: "A", text: message }]);
  };
  const chosen = text("center.attemptWithoutResult", { attempt: "R3" });
  await refused(chosen, "R3");
  data().change("A", { selectedAttemptId: "R3" });
  await refused(chosen);
  data().change("A", { selectedAttemptId: null });
  show([{ id: "R3" }]);
  await refused("center.noResultToReview");
});

/** The user has confirmed the review of R2 in project A. */
function confirmed(model = "") {
  const host = fakeHost();
  const { chats } = chatsOf(host);
  const refreshed: string[] = [];
  const preview = { attemptId: "R2", bindingId: "b", digest: "d" };
  data().change("A", { packet: { asked: 1, preview: preview as never } });
  const done = confirmCrossReview(
    {
      dispatch: host.dispatch,
      chats,
      t: text,
      refreshResults: async projectId => void refreshed.push(projectId),
      refreshInbox: async () => void refreshed.push("inbox"),
    },
    { profileId: "kimi", model },
  );
  return { host, refreshed, done };
}
const verdict = { reviewId: "rev", verdict: "approve", evidencePacketDigest: "0123456789abcdef", summary: "fine" };

test("the verdict goes to the chat of the click, and the graph is shown", async () => {
  const { host, refreshed, done } = confirmed("k2");
  assert.deepEqual(
    [data().of("A").packet, app().busy, banners().notice?.text],
    [null, true, "center.reviewDispatching"],
  );
  const { params, meta, ok } = await host.next("review.dispatch");
  assert.deepEqual(
    [params, meta.projectId],
    [{ attempt: "R2", bindingId: "b", reviewerProfileId: "kimi", reviewerModel: "k2", expectedPacketDigest: "d" }, "A"],
  );
  app().setActiveThreadId("A", "other");
  ok(verdict);
  await done;
  const [card] = itemsOf("A", "chat of A")!;
  assert.deepEqual([card.id, card.passed, card.body, card.attemptRefs], ["rev", true, "fine", ["R2"]]);
  assert.equal(card.metaParams?.digest, "0123456789");
  assert.deepEqual(
    [refreshed, app().inspectorTab, app().busy, banners().notice],
    [["A", "inbox"], "graph", false, null],
  );
});

test("in another project the verdict only goes to its chat", async () => {
  const { host, done } = confirmed();
  const { params, ok } = await host.next("review.dispatch");
  assert.equal("reviewerModel" in params, false);
  data().openProject("B");
  ok({ ...verdict, verdict: "reject" });
  await done;
  assert.equal(itemsOf("A", "chat of A")![0].passed, false);
  assert.deepEqual([itemsOf("B", "chat of B"), app().inspectorTab], [[], "evidence"]);
});

test("a review that fails says why, and leaves no notice that it is running", async () => {
  const { host, done } = confirmed();
  (await host.next("review.dispatch")).fail(new Error("no agent"));
  await done;
  await settled();
  assert.deepEqual([host.errors, banners().notice, app().busy], [[["no agent", "A"]], null, false]);
  assert.deepEqual(itemsOf("A", "chat of A"), []);
});
