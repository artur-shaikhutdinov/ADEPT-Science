import React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";

type Props = {
  locale: Locale;
  open: boolean;
  onClose: () => void;
  onSubmit: (profile: {
    id: string;
    name: string;
    executable: string;
    arguments: string[];
  }) => Promise<void>;
};

export function CustomAcpModal({ locale, open, onClose, onSubmit }: Props) {
  const t = (k: Parameters<typeof translate>[1]) => translate(locale, k);
  const [id, setId] = React.useState("acp:custom-agent");
  const [name, setName] = React.useState("");
  const [executable, setExecutable] = React.useState("");
  const [args, setArgs] = React.useState("--acp");
  const [submitting, setSubmitting] = React.useState(false);

  useLayer({
    id: "custom-acp-modal",
    active: open,
    priority: LAYER_PRIORITY.MODAL,
    onEscape: onClose,
  });

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id.trim() || !name.trim() || !executable.trim()) return;
    setSubmitting(true);
    try {
      await onSubmit({
        id: id.trim(),
        name: name.trim(),
        executable: executable.trim(),
        arguments: args.trim() ? args.trim().split(/\s+/) : [],
      });
      onClose();
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog.Root
      open={open}
      onOpenChange={v => {
        if (!v) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="palette-backdrop" />
        <Dialog.Popup className="palette-modal acp-modal" data-testid="custom-acp-modal">
          <Dialog.Title className="acp-modal-title">{t("acpModal.title")}</Dialog.Title>
          <form onSubmit={e => void handleSave(e)} className="acp-modal-form">
            <label>
              <span>{t("acpModal.idLabel")}</span>
              <input
                value={id}
                onChange={e => setId(e.target.value)}
                required
                data-testid="acp-modal-id"
              />
            </label>
            <label>
              <span>{t("acpModal.nameLabel")}</span>
              <input
                value={name}
                onChange={e => setName(e.target.value)}
                required
                data-testid="acp-modal-name"
              />
            </label>
            <label>
              <span>{t("acpModal.execLabel")}</span>
              <input
                value={executable}
                onChange={e => setExecutable(e.target.value)}
                required
                data-testid="acp-modal-exec"
              />
            </label>
            <label>
              <span>{t("acpModal.argsLabel")}</span>
              <input
                value={args}
                onChange={e => setArgs(e.target.value)}
                data-testid="acp-modal-args"
              />
            </label>
            <div className="row" style={{ justifyContent: "flex-end", marginTop: 8 }}>
              <button type="button" className="ghost" onClick={onClose}>
                <span>{t("acpModal.cancel")}</span>
              </button>
              <button type="submit" className="primary" disabled={submitting} data-testid="acp-modal-submit">
                <span>{t("acpModal.register")}</span>
              </button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
