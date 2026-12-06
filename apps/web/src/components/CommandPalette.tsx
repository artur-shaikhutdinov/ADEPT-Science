import React from "react";
import { translate, type Locale } from "../i18n/index.ts";

export type PaletteAction = {
  id: string;
  label: string;
  hint?: string;
  run: () => void;
};

type Props = {
  locale: Locale;
  open: boolean;
  actions: PaletteAction[];
  onClose: () => void;
};

export function CommandPalette({ locale, open, actions, onClose }: Props) {
  const [query, setQuery] = React.useState("");
  const inputRef = React.useRef<HTMLInputElement>(null);

  React.useEffect(() => {
    if (open) {
      setQuery("");
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  if (!open) return null;

  const q = query.trim().toLowerCase();
  const filtered = q
    ? actions.filter(a => a.label.toLowerCase().includes(q) || (a.hint || "").toLowerCase().includes(q))
    : actions;

  return (
    <div
      className="palette-backdrop"
      onClick={onClose}
      data-testid="command-palette"
      onKeyDown={e => {
        if (e.key === "Escape") onClose();
      }}
    >
      <div className="palette-modal" onClick={e => e.stopPropagation()}>
        <input
          ref={inputRef}
          value={query}
          onChange={e => setQuery(e.target.value)}
          placeholder={translate(locale, "palette.placeholder")}
          data-testid="cmd-palette-input"
          onKeyDown={e => {
            if (e.key === "Enter" && filtered[0]) {
              filtered[0].run();
              onClose();
            }
          }}
        />
        <div className="palette-list">
          {filtered.length === 0 ? (
            <div className="muted" style={{ padding: 10 }}>
              {translate(locale, "palette.empty")}
            </div>
          ) : (
            filtered.map(a => (
              <button
                key={a.id}
                className="list-item"
                data-testid={`palette-action-${a.id}`}
                onClick={() => {
                  a.run();
                  onClose();
                }}
              >
                <span>{a.label}</span>
                {a.hint && <span className="muted mono">{a.hint}</span>}
              </button>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
