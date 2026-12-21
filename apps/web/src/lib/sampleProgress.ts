import {
  SAMPLE_PROGRESS_TOPIC,
  sampleProgressSchema,
  type RpcEvtFrame,
  type SampleKind,
  type SampleProgress,
} from "../../../../packages/contracts/src/browser.ts";

/** The welcome.sample* message keys this module needs; the caller passes its translate function (keeps this testable). */
export type SampleStageKey =
  | "welcome.sampleStageLoading"
  | "welcome.sampleStagePreparing"
  | "welcome.sampleStageRun"
  | "welcome.sampleStageCalibration";
export type SampleTranslate = (key: SampleStageKey, vars?: Record<string, string | number>) => string;

/**
 * UX-01 (#80): a tutorial sample that is opening. `progress` is the last host.sample.progress frame (null until the
 * first one); `loading` is true once host.sample.open has returned and the project is being loaded into the window.
 * Only the RPC result means the sample is ready: frames are ephemeral and change nothing.
 */
export type SampleOpening = {
  kind: SampleKind;
  progress: SampleProgress | null;
  loading: boolean;
  startedAt: number;
};

/** A fresh progressId for one host.sample.open call (1-64 characters of [A-Za-z0-9_-]). */
export function newProgressId(): string {
  return "sample-" + crypto.randomUUID().replace(/-/g, "");
}

/** The progress payload of `frame` if it belongs to this call and is valid; otherwise null (ignored). */
export function parseSampleProgress(frame: RpcEvtFrame, progressId: string): SampleProgress | null {
  if (frame.topic !== SAMPLE_PROGRESS_TOPIC || frame.streamId !== progressId) return null;
  const parsed = sampleProgressSchema.safeParse(frame.payload);
  return parsed.success ? parsed.data : null;
}

/** The stage line shown on the card and announced to screen readers. */
export function sampleStageText(t: SampleTranslate, opening: SampleOpening): string {
  if (opening.loading) return t("welcome.sampleStageLoading");
  const p = opening.progress;
  if (!p || p.stage === "preparing") return t("welcome.sampleStagePreparing");
  const vars = { attempt: p.attemptId ?? "", step: p.step, total: p.totalSteps };
  return t(p.stage === "run" ? "welcome.sampleStageRun" : "welcome.sampleStageCalibration", vars);
}

/** Whole seconds since the open started. */
export function elapsedSeconds(opening: SampleOpening, now: number): number {
  return Math.max(0, Math.floor((now - opening.startedAt) / 1000));
}
