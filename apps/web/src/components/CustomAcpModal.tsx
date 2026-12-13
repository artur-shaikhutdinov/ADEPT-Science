import React from "react";
import { Dialog } from "@base-ui/react/dialog";
import { AlertTriangle } from "lucide-react";
import type { HarnessProfile } from "../../../../packages/contracts/src/browser.ts";
import { translate, type Locale } from "../i18n/index.ts";
import { LAYER_PRIORITY, useLayer } from "../hooks/useLayerStack.ts";

const ACP_ID_REGEX = /^acp:[a-z0-9][a-z0-9-]{1,47}$/;

type Props = {
  locale: Locale;
  open: boolean;
  editingProfile?: HarnessProfile | null;
  onClose: () => void;
  onSubmit: (profile: {
    id: string;
    name: string;
    executable: string;
    arguments: string[];
  }) => Promise<void>;
};

export function CustomAcpModal({ locale, open, editingProfile, onClose, onSubmit }: Props) {
  const t = (k: Parameters<typeof translate>[1]) => translate(locale, k);
  const [id, setId] = React.useState("acp:custom-agent");
  const [name, setName] = React.useState("");
  const [executable, setExecutable] = React.useState("");
  const [args, setArgs] = React.useState("--acp");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setError(null);
    if (editingProfile) {
      setId(editingProfile.id);
      setName(editingProfile.name);
      setExecutable(editingProfile.executable);
      setArgs((editingProfile.arguments ?? []).join(" "));
    } else {
      setId("acp:custom-agent");
      setName("");
      setExecutable("");
      setArgs("--acp");
    }
  }, [open, editingProfile]);

  useLayer({
    id: "custom-acp-modal",
    active: open,
    priority: LAYER_PRIORITY.MODAL,
    onEscape: onClose,
  });

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanId = id.trim();
    if (!ACP_ID_REGEX.test(cleanId)) {
      setError(t("acpModal.invalidIdError"));
      return;
    }
    if (!name.trim() || !executable.trim()) return;
    setError(null);
    setSubmitting(true);
    try {
      await onSubmit({
        id: cleanId,
        name: name.trim(),
        executable: executable.trim(),
        arguments: args.trim() ? args.trim().split(/\s+/) : [],
      });
      onClose();
    } catch (err) {
      setError((err as Error).message || String(err));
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
          <Dialog.Title className="acp-modal-title">
            {editingProfile ? t("acpModal.editTitle") : t("acpModal.title")}
          </Dialog.Title>
          <form onSubmit={e => void handleSave(e)} className="acp-modal-form">
            {error && (
              <div role="alert" className="banner alert" style={{ padding: "6px 10px", fontSize: 12 }} data-testid="acp-modal-error">
                <AlertTriangle size={13} />
                <span>{error}</span>
              </div>
            )}
            <label>
              <span>{t("acpModal.idLabel")}</span>
              <input
                value={id}
                onChange={e => {
                  setId(e.target.value);
                  if (error) setError(null);
                }}
                disabled={Boolean(editingProfile)}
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
                <span>{editingProfile ? t("acpModal.save") : t("acpModal.register")}</span>
              </button>
            </div>
          </form>
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
