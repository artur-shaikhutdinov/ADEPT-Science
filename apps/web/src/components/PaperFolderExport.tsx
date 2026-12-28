import React from "react";
import type { Translate } from "../i18n/index.ts";

/** The buttons that save a manuscript with its data as a folder. The one with a PDF can take a minute: it can be cancelled. */
export function PaperFolderExport({
  t,
  disabled,
  texBusy,
  cancel,
  publish,
}: {
  t: Translate;
  disabled: boolean;
  /** A PDF is being made already, and a project has one TeX run at a time. */
  texBusy: boolean;
  /** Set while this export makes its PDF. */
  cancel?: () => void;
  publish: (includePdf: boolean) => void;
}) {
  return (
    <>
      <button disabled={disabled} onClick={() => publish(false)}>
        {t("paper.folder")}
      </button>
      <button disabled={disabled || texBusy} onClick={() => publish(true)}>
        {t("paper.folder")} + PDF
      </button>
      {/* Right after the button that was pressed, so the next Tab leads here. */}
      {cancel && (
        <button data-testid="paper-export-cancel" onClick={cancel}>
          {t("paper.cancelExport")}
        </button>
      )}
    </>
  );
}
