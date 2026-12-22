import React from "react";
import { translate, type Locale } from "../i18n/index.ts";
import { elapsedSeconds, sampleStageText, type SampleOpening, type SampleStageKey } from "../lib/sampleProgress.ts";

/**
 * UX-01 (#80): the stage line, elapsed time and hint on the card of the tutorial sample that is opening. Not a live
 * region itself: SampleProgressAnnounce speaks the stage, so screen readers do not hear the seconds tick.
 */
export function SampleOpenStatus({ locale, opening }: { locale: Locale; opening: SampleOpening }) {
  const t = (k: SampleStageKey, v?: Record<string, string | number>) => translate(locale, k, v);
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <div className="sample-progress" data-testid="sample-progress">
      <span className="sample-progress-stage" data-testid="sample-progress-stage">
        {sampleStageText(t, opening)}
      </span>
      <span className="sample-progress-elapsed mono" data-testid="sample-progress-elapsed">
        {translate(locale, "welcome.sampleElapsed", { seconds: elapsedSeconds(opening, now) })}
      </span>
      <span className="sample-progress-hint">{translate(locale, "welcome.sampleBackground")}</span>
    </div>
  );
}

/** Always mounted polite status region: announces each stage of the sample being opened, and nothing otherwise. */
export function SampleProgressAnnounce({ locale, opening }: { locale: Locale; opening: SampleOpening | null }) {
  const t = (k: SampleStageKey, v?: Record<string, string | number>) => translate(locale, k, v);
  return (
    <div className="sr-only" role="status" aria-live="polite" data-testid="sample-progress-announce">
      {opening ? sampleStageText(t, opening) : ""}
    </div>
  );
}
