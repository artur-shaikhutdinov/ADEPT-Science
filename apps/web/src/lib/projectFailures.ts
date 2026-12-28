import type { HostRestoreReport } from "../../../../packages/contracts/src/browser.ts";
import type { Translate } from "../i18n/index.ts";
import { ClientRpcError } from "../transport/client.ts";
import { errorText } from "./errorText.ts";

const isTooNew = (err: unknown) => err instanceof ClientRpcError && err.failure.code === "PROJECT_TOO_NEW";
/** The link for which the host refused a project, or null if that was not the reason. */
const linkIn = (failure: { code: string; details?: unknown }): string | null =>
  failure.code === "PROJECT_HAS_LINK" ? String((failure.details as { link?: unknown } | undefined)?.link ?? "") : null;
const linkOf = (err: unknown) => (err instanceof ClientRpcError ? linkIn(err.failure) : null);

/** The host has refused this one project. The others stay usable. */
export const isRefusedProject = (err: unknown) => isTooNew(err) || linkOf(err) !== null;

export function formatRootName(root: string): string {
  const parts = root.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? root;
}

/** The user can act on a project from a newer build, or with a link, so these failures are translated. */
export function openFailureText(t: Translate, err: unknown, root: string): string {
  const name = formatRootName(root);
  if (isTooNew(err)) return t("notice.projectTooNew", { name });
  const link = linkOf(err);
  return link === null ? errorText(t, err) : t("notice.projectHasLink", { name, link });
}

/** Why a project was not opened again when the host started. */
export function restoreSkipReason(t: Translate, skip: HostRestoreReport["skipped"][number]): string {
  const { code } = skip;
  const link = linkIn(skip);
  if (link !== null) return t("restore.reasonHasLink", { link });
  if (code === "PROJECT_NOT_FOUND") return t("restore.reasonNotFound");
  if (code === "PROJECT_MISMATCH") return t("restore.reasonMismatch");
  if (code === "PROJECT_LOCKED") return t("restore.reasonLocked");
  if (code === "RESOURCE_LIMIT_EXCEEDED") return t("restore.reasonTimeout");
  if (code === "PROJECT_TOO_NEW") return t("restore.reasonTooNew");
  return t("restore.reasonOther", { code });
}
