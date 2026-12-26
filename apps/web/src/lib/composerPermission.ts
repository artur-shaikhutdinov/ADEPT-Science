import {
  DEFAULT_PERMISSION_MODE,
  PERMISSION_RANK,
  type HostConfig,
  type PermissionMode,
} from "../../../../packages/contracts/src/browser.ts";

type PermissionSettings = Pick<HostConfig, "defaultPermissionMode" | "maxPermissionCeiling">;

/**
 * The permission mode of the composer. Until the user chooses one there, it follows the default of the settings. A choice
 * stays until the window is loaded again: over a lost connection, and also in another chat or project, since the window
 * has one composer for all of them and a new chat must not raise the mode of a user who chose a lower one.
 *
 * A ceiling below the choice lowers it for good: when the ceiling is raised again, the user has to choose the higher mode
 * again. The host enforces the ceiling too; this keeps the window from showing and asking for more.
 */
export type ComposerPermission = {
  /** Null until the user has chosen. */
  chosen: PermissionMode | null;
  /** Null while the window does not know them: before the first settings of each connection. */
  settings: PermissionSettings | null;
};

export const UNKNOWN_PERMISSION: ComposerPermission = { chosen: null, settings: null };

const lower = (a: PermissionMode, b: PermissionMode) => (PERMISSION_RANK[a] <= PERMISSION_RANK[b] ? a : b);

/** What the composer shows and new sessions get. No ceiling is below the lowest mode, so that one is always allowed. */
export const composerMode = ({ chosen, settings }: ComposerPermission): PermissionMode =>
  settings === null
    ? DEFAULT_PERMISSION_MODE
    : lower(chosen ?? settings.defaultPermissionMode, settings.maxPermissionCeiling);

/** The highest mode that the user can choose now. */
export const composerCeiling = ({ settings }: ComposerPermission): PermissionMode =>
  settings?.maxPermissionCeiling ?? DEFAULT_PERMISSION_MODE;

export const withSettings = (
  { chosen }: ComposerPermission,
  { defaultPermissionMode, maxPermissionCeiling }: PermissionSettings,
): ComposerPermission => ({
  chosen: chosen === null ? null : lower(chosen, maxPermissionCeiling),
  settings: { defaultPermissionMode, maxPermissionCeiling },
});

/** The connection is lost: the settings may change without the window noticing. */
export const withoutHost = ({ chosen }: ComposerPermission): ComposerPermission => ({ chosen, settings: null });

/** Without a known ceiling the user cannot choose: the one possible mode is shown already. */
export const withChoice = (now: ComposerPermission, mode: PermissionMode): ComposerPermission =>
  now.settings === null ? now : { ...now, chosen: lower(mode, now.settings.maxPermissionCeiling) };
