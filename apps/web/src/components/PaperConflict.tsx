import React, { useState } from "react";

type Snapshot = {
  base: string;
  local: string;
  remote: { text: string; revision: number; baseDigest: string };
  draft?: { text: string; baseDigest: string; fp: string };
};

export function PaperConflict({
  ru,
  snapshot,
  busy,
  apply,
  cancel,
}: {
  ru: boolean;
  snapshot: Snapshot;
  busy: boolean;
  apply: (text: string) => void;
  cancel: () => void;
}) {
  const [merged, edit] = useState(snapshot.local);
  const { base, local, remote, draft } = snapshot;
  const choices = [
    [ru ? "База" : "Base", base],
    [ru ? "Локальный текст" : "Local text", local],
    [(ru ? "Актуальная версия " : "Latest revision ") + remote.revision, remote.text],
  ];
  if (draft && draft.baseDigest === remote.baseDigest && draft.text !== remote.text && draft.text !== local)
    choices.push([ru ? "Черновик на хосте" : "Host draft", draft.text]);

  return (
    <section className="paper-conflict" data-testid="paper-conflict">
      <strong>{ru ? "Согласование правок" : "Resolve edits"}</strong>
      <div className="paper-versions">
        {choices.map(([label, value]) => (
          <label key={label}>
            {label}
            <textarea readOnly value={value} rows={6} />
          </label>
        ))}
      </div>
      <label>
        {ru ? "Итоговый черновик" : "Merged draft"}
        <textarea
          data-testid="paper-merged"
          value={merged}
          rows={8}
          onChange={e => edit(e.target.value)}
          disabled={busy}
        />
      </label>
      <p>
        {ru
          ? "Сохранение заменит черновик на хосте. Для новой ревизии нажмите «Сохранить» в редакторе."
          : "Saving replaces the host draft. Use Save in the editor to commit a revision."}
      </p>
      <div className="p-actions">
        <button data-testid="paper-resolve" disabled={busy} onClick={() => apply(merged)}>
          {ru ? "Сохранить черновик" : "Save merged draft"}
        </button>
        <button disabled={busy} onClick={cancel}>
          {ru ? "Отмена" : "Cancel"}
        </button>
      </div>
    </section>
  );
}
