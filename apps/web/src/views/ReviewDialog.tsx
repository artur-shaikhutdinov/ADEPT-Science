import { ReviewDispatchModal } from "../components/ReviewDispatchModal.tsx";
import type { Locale } from "../i18n/index.ts";
import { confirmCrossReview } from "../lib/crossReviewCommands.ts";
import type { WindowCommands } from "../lib/windowCommands.ts";
import { useAgents } from "../store/agents.ts";
import { setAlert } from "../store/banners.ts";
import { openData, useProjectData } from "../store/projectData.ts";
import { useAppStore } from "../store/useAppStore.ts";

const { change: changeProject } = useProjectData.getState();
const { setState: setAgents } = useAgents;
/** The choice holds for this review, but the settings do not have it. */
const notSaved = (err: Error) => setAlert(err.message);

type Props = { commands: WindowCommands; locale: Locale; projectLabel: string };

/** What another agent will get for its review, before it goes. */
export function ReviewDialog({ commands, locale, projectLabel }: Props) {
  const { agents } = commands;
  const activeProjectId = useProjectData(s => s.activeProjectId);
  const packet = useProjectData(s => openData(s).packet);
  const { harnesses, probeMap, modelsByProfile, reviewerHarness, reviewerModelPin } = useAgents();
  const busy = useAppStore(s => s.busy);

  return (
    <ReviewDispatchModal
      locale={locale}
      open={packet !== null}
      projectName={projectLabel}
      preview={packet?.preview ?? null}
      loadingPreview={packet?.preview === null}
      harnesses={harnesses}
      probeMap={probeMap}
      modelsByProfile={modelsByProfile}
      reviewerHarness={reviewerHarness}
      reviewerModelPin={reviewerModelPin}
      busy={busy}
      onChangeReviewerHarness={id => {
        setAgents({ reviewerHarness: id });
        void agents.updateConfig({ reviewerHarness: id }).catch(notSaved);
      }}
      onChangeReviewerModelPin={pin => {
        setAgents({ reviewerModelPin: pin });
        void agents.updateConfig({ reviewerModelPin: pin.trim() || null }).catch(notSaved);
      }}
      onLoadModels={id => agents.loadModels(id, false)}
      onConfirm={() => void confirmCrossReview(commands, { profileId: reviewerHarness, model: reviewerModelPin })}
      onClose={() => activeProjectId && changeProject(activeProjectId, { packet: null })}
    />
  );
}
