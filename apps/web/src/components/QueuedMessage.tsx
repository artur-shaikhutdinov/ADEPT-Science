import { Clock, X } from "lucide-react";
import type { QueuedTurnItem } from "../../../../packages/contracts/src/browser.ts";
import { useTranslate } from "../hooks/useTranslate.ts";
import type { Locale } from "../i18n/index.ts";

type Props = {
  locale: Locale;
  item: QueuedTurnItem;
  agentName: string;
  connected: boolean;
  onRemove: () => void;
};

/** A message that the agent has not got yet, since another turn is running. */
export function QueuedMessage({ locale, item, agentName, connected, onRemove }: Props) {
  const t = useTranslate(locale);
  return (
    <article className="turn-card user queued" data-testid="queued-message" data-turn={item.turnId}>
      <div className="turn-header">
        <strong className="row">
          <Clock size={13} className="muted" aria-hidden="true" />
          <span>{`${(item.mode ?? "research").toUpperCase()} · ${agentName}`}</span>
        </strong>
        <div className="row">
          <span className="pill warn">{t("queue.waiting")}</span>
          <button
            type="button"
            className="ghost"
            disabled={!connected}
            onClick={onRemove}
            aria-label={`${t("queue.remove")}: ${item.prompt.slice(0, 80)}`}
            data-testid="queued-remove"
          >
            <X size={12} aria-hidden="true" />
            <span>{t("queue.remove")}</span>
          </button>
        </div>
      </div>
      <div style={{ whiteSpace: "pre-wrap" }}>{item.prompt}</div>
      <div className="muted queued-hint">{t("queue.hint")}</div>
    </article>
  );
}
