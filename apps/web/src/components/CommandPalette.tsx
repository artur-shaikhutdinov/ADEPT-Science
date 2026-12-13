import React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";

export type PaletteGroup = "commands" | "projects" | "threads" | "attempts" | "files";

export type PaletteAction = {
  id: string;
  label: string;
  hint?: string;
  group?: PaletteGroup;
  run: () => void;
};

type Props = {
  locale: Locale;
  open: boolean;
  actions: PaletteAction[];
  onClose: () => void;
};

const GROUP_ORDER: PaletteGroup[] = ["commands", "projects", "threads", "attempts", "files"];

function groupTitleKey(g: PaletteGroup): Parameters<typeof translate>[1] {
  if (g === "projects") return "palette.groupProjects";
  if (g === "threads") return "palette.groupThreads";
  if (g === "attempts") return "palette.groupAttempts";
  if (g === "files") return "palette.groupFiles";
  return "palette.groupCommands";
}

export function CommandPalette({ locale, open, actions, onClose }: Props) {
  const [query, setQuery] = React.useState("");
  const [activeIndex, setActiveIndex] = React.useState(0);
  const inputRef = React.useRef<HTMLInputElement>(null);

  useLayer({
    id: "command-palette-modal",
    active: open,
    priority: LAYER_PRIORITY.MODAL,
    onEscape: onClose,
  });

  React.useEffect(() => {
    if (open) {
      setQuery("");
      setActiveIndex(0);
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }, [open]);

  const q = query.trim().toLowerCase();
  const filtered = React.useMemo(() => {
    const matched = q
      ? actions.filter(
          a =>
            a.label.toLowerCase().includes(q) ||
            (a.hint || "").toLowerCase().includes(q) ||
            (a.group || "").toLowerCase().includes(q),
        )
      : actions;
    const ordered: PaletteAction[] = [];
    for (const g of GROUP_ORDER) {
      for (const a of matched) {
        if ((a.group ?? "commands") === g) ordered.push(a);
      }
    }
    return ordered;
  }, [actions, q]);

  React.useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  let lastGroup: PaletteGroup | null = null;

  return (
    <Dialog.Root
      open={open}
      onOpenChange={v => {
        if (!v) onClose();
      }}
    >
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
              }
            }}
          />
          <div className="palette-list" role="listbox">
            {filtered.length === 0 ? (
              <div className="muted" style={{ padding: 12 }}>
                {translate(locale, "palette.empty")}
              </div>
            ) : (
              filtered.map((a, idx) => {
                const grp = a.group ?? "commands";
                const showHeader = grp !== lastGroup;
                lastGroup = grp;
                return (
                  <React.Fragment key={a.id}>
                    {showHeader && (
                      <div className="triage-group-label" style={{ marginTop: idx === 0 ? 0 : 6 }}>
                        {translate(locale, groupTitleKey(grp))}
                      </div>
                    )}
                    <button
                      type="button"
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
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {a.label}
                      </span>
                      {a.hint && <span className="kbd-hint">{a.hint}</span>}
                    </button>
                  </React.Fragment>
                );
              })
            )}
          </div>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
