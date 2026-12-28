import type { Translate } from "../i18n/index.ts";
import { setAlert, setNotice } from "../store/banners.ts";
import type { Chats } from "../store/chats.ts";
import { openData, openProjectId, shownResults, useProjectData } from "../store/projectData.ts";
import { openPacket } from "../store/projectQueries.ts";
import { useAppStore } from "../store/useAppStore.ts";
import type { Command, Dispatcher } from "./dispatcher.ts";
import { startError } from "./startError.ts";

/**
 * Opens the dialog for the review of an attempt by another agent: this one, the one that is selected, or the last that has
 * a result. Without a result there is nothing to review.
 */
export async function openCrossReview(dispatch: Dispatcher["dispatch"], t: Translate, wanted?: string): Promise<void> {
  const data = useProjectData.getState();
  const projectId = data.activeProjectId;
  const { summary } = shownResults(data);
  if (!projectId || (summary && summary.projectId !== projectId)) return;
  const attempts = summary?.attempts ?? [];
  const candidateId = wanted ?? openData(data).selectedAttemptId;
  const attempt = attempts.find(a => a.id === candidateId) ?? attempts.findLast(a => a.artifactDigest);
  if (!attempt) {
    setAlert(t(attempts.length ? "center.noResultToReview" : "center.runSampleFirstError"), projectId);
    return;
  }
  // The user has chosen this one, so no other is reviewed in its place.
  if (!attempt.artifactDigest) {
    setAlert(t("center.attemptWithoutResult", { attempt: attempt.id }), projectId);
    return;
  }
  const bindingId = attempt.bindingId ?? summary?.bindingId ?? "oscillator.period";
  await dispatch(({ client, projectId }) => openPacket(client, projectId, attempt.id, bindingId));
}

/** The user has read the packet: the reviewer gets it, and its verdict goes to the chat that was shown at the click. */
export async function confirmCrossReview(
  window: {
    dispatch: Dispatcher["dispatch"];
    chats: Chats;
    t: Translate;
    refreshResults: (projectId: string) => Promise<void>;
    refreshInbox: () => Promise<void>;
  },
  reviewer: { profileId: string; model: string },
): Promise<void> {
  const { t } = window;
  const { setBusy, setInspectorTab } = useAppStore.getState();
  const reviewPreview = openData(useProjectData.getState()).packet?.preview;
  if (!reviewPreview) return;
  const review = async ({ projectId: originProjectId, send }: Command) => {
    const originThreadId = useAppStore.getState().getSlice(originProjectId).activeThreadId;
    useProjectData.getState().change(originProjectId, { packet: null });
    setBusy(true);
    setAlert("");
    setNotice(t("center.reviewDispatching"), originProjectId);
    const dispatched = await send("review.dispatch", {
      attempt: reviewPreview.attemptId,
      bindingId: reviewPreview.bindingId,
      reviewerProfileId: reviewer.profileId,
      ...(reviewer.model ? { reviewerModel: reviewer.model } : {}),
      expectedPacketDigest: reviewPreview.digest,
    });
    await Promise.all([window.refreshResults(originProjectId), window.refreshInbox()]);
    const reviewMetaParams = {
      verdict: String(dispatched.verdict ?? ""),
      digest: String(dispatched.evidencePacketDigest || "").slice(0, 10),
    };
    window.chats.changeItems(originProjectId, originThreadId, prev => [
      ...prev,
      {
        id: dispatched.reviewId,
        kind: "review",
        title: t("center.crossReviewTitle", { reviewer: reviewer.profileId }),
        titleKey: "center.crossReviewTitle",
        titleParams: { reviewer: reviewer.profileId },
        passed: dispatched.verdict === "approve",
        meta: t("center.reviewMeta", reviewMetaParams),
        metaKey: "center.reviewMeta",
        metaParams: reviewMetaParams,
        body: dispatched.summary,
        attemptRefs: [reviewPreview.attemptId],
      },
    ]);
    setNotice("");
    if (openProjectId() === originProjectId) {
      setInspectorTab("graph");
    }
  };
  const error = (err: unknown) => {
    setNotice("");
    return startError(t, err);
  };
  await window.dispatch(command => review(command).finally(() => setBusy(false)), { error });
}
