import {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_RANK,
  type HostConfig,
  type PermissionMode,
} from "../../../../packages/contracts/src/browser.ts";

/**
 * The permission mode of the composer. It starts with the default of the settings and then stays as the user left it,
 * also over a lost connection. A ceiling below it lowers it for good: when the ceiling is raised again, the user has to
 * choose the higher mode again. The host enforces the ceiling too; this keeps the window from showing and asking for more.
 */
export type ComposerPermission = {
  /** Null until the first settings have come. */
  chosen: PermissionMode | null;
  /** Null while the window does not know it: before the first settings of each connection. */
  ceiling: PermissionMode | null;
};

export const UNKNOWN_PERMISSION: ComposerPermission = { chosen: null, ceiling: null };

const lower = (a: PermissionMode, b: PermissionMode) => (PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b);

/** What the composer shows and new sessions get. No ceiling is below the lowest mode, so that one is always allowed. */
export const composerMode = ({ chosen, ceiling }: ComposerPermission): PermissionMode =>
  chosen === null || ceiling === null ? DEFAULT_PERMISSION_MODE : lower(chosen, ceiling);

export const withSettings = (
  { chosen }: ComposerPermission,
  settings: Pick<HostConfig, "defaultPermissionMode" | "maxPermissionCeiling">,
): ComposerPermission => ({
  chosen: lower(chosen ?? settings.defaultPermissionMode, settings.maxPermissionCeiling),
  ceiling: settings.maxPermissionCeiling,
});

/** The connection is lost: the ceiling may change without the window noticing. */
export const withoutHost = ({ chosen }: ComposerPermission): ComposerPermission => ({ chosen, ceiling: null });

/** Without a known ceiling the user cannot choose: the one possible mode is shown already. */
export const withChoice = (now: ComposerPermission, mode: PermissionMode): ComposerPermission =>
  now.ceiling === null ? now : { ...now, chosen: lower(mode, now.ceiling) };
