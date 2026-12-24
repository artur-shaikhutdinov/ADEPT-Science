import React, { useState } from "react";
import type { Translate } from "../i18n/index.ts";

type Snapshot = {
  base: string;
  local: string;
  remote: { text: string; revision: number; baseDigest: string };
  draft?: { text: string; baseDigest: string; fp: string };
};

export function PaperConflict({
  t,
  snapshot,
  busy,
  apply,
  cancel,
}: {
  t: Translate;
  snapshot: Snapshot;
  busy: boolean;
  apply: (text: string) => void;
  cancel: () => void;
}) {
  const [merged, edit] = useState(snapshot.local);
  const { base, local, remote, draft } = snapshot;
  const choices = [
    [t("paper.baseText"), base],
    [t("paper.localText"), local],
    [t("paper.latestRevision", { revision: remote.revision }), remote.text],
  ];
  if (draft && draft.baseDigest === remote.baseDigest && draft.text !== remote.text && draft.text !== local)
    choices.push([t("paper.hostDraft"), draft.text]);

  return (
    <section className="paper-conflict" data-testid="paper-conflict">
      <strong>{t("paper.resolveEdits")}</strong>
      <div className="paper-versions">
        {choices.map(([label, value]) => (
          <label key={label}>
            {label}
            <textarea readOnly value={value} rows={6} />
          </label>
        ))}
      </div>
      <label>
        {t("paper.mergedDraft")}
        <textarea
          data-testid="paper-merged"
          value={merged}
          rows={8}
          onChange={e => edit(e.target.value)}
          disabled={busy}
        />
      </label>
      <p>{t("paper.mergeNote")}</p>
      <div className="p-actions">
        <button data-testid="paper-resolve" disabled={busy} onClick={() => apply(merged)}>
          {t("paper.saveMergedDraft")}
        </button>
        <button disabled={busy} onClick={cancel}>
          {t("common.cancel")}
        </button>
      </div>
    </section>
  );
}
