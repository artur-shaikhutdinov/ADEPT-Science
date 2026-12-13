import React from "react";
import { Dialog } from "@base-ui/react/dialog";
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
  const [activeIndex, setActiveIndex] = React.useState(0);
  const inputRef = React.useRef<HTMLInputElement>(null);
  const prevFocusRef = React.useRef<HTMLElement | null>(null);

  React.useEffect(() => {
    if (open) {
      prevFocusRef.current = document.activeElement as HTMLElement | null;
      setQuery("");
      setActiveIndex(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    } else if (prevFocusRef.current) {
      const target = prevFocusRef.current;
      prevFocusRef.current = null;
      setTimeout(() => target?.focus?.(), 0);
    }
  }, [open]);

  const q = query.trim().toLowerCase();
  const filtered = q
    ? actions.filter(a => a.label.toLowerCase().includes(q) || (a.hint || "").toLowerCase().includes(q))
    : actions;

  React.useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  return (
    <Dialog.Root open={open} onOpenChange={v => { if (!v) onClose(); }}>
      <Dialog.Portal>
        <Dialog.Backdrop className="palette-backdrop" />
        <Dialog.Popup className="palette-modal" data-testid="command-palette">
          <input
            ref={inputRef}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder={translate(locale, "palette.placeholder")}
            data-testid="cmd-palette-input"
            onKeyDown={e => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex(i => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex(i => (filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0));
              } else if (e.key === "Enter" && filtered[activeIndex]) {
                e.preventDefault();
                filtered[activeIndex].run();
                onClose();
              } else if (e.key === "Escape") {
                e.preventDefault();
                onClose();
              }
            }}
          />
          <div className="palette-list" role="listbox">
            {filtered.length === 0 ? (
              <div className="muted" style={{ padding: 10 }}>
                {translate(locale, "palette.empty")}
              </div>
            ) : (
              filtered.map((a, idx) => (
                <button
                  key={a.id}
                  className={`list-item ${idx === activeIndex ? "active" : ""}`}
                  role="option"
                  aria-selected={idx === activeIndex}
                  data-testid={`palette-action-${a.id}`}
                  onMouseEnter={() => setActiveIndex(idx)}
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
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
