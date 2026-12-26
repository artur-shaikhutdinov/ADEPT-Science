import { test } from "node:test";
import assert from "node:assert/strict";
import {
  composerCeiling,
  composerMode,
  UNKNOWN_PERMISSION,
  withChoice,
  withoutHost,
  withSettings,
  type ComposerPermission,
} from "../apps/web/src/lib/composerPermission.ts";
import { PERMISSION_RANK, type HostConfig, type PermissionMode } from "../packages/contracts/src/index.ts";

// The permission mode of the composer over reconnects and changes of the settings (follow-up of #138 and #142).

const settings = (
  maxPermissionCeiling: PermissionMode,
  defaultPermissionMode: HostConfig["defaultPermissionMode"],
) => ({
  maxPermissionCeiling,
  defaultPermissionMode,
});
const started = withSettings(UNKNOWN_PERMISSION, settings("auto", "auto-edit"));

test("the first settings give their default, and before them the mode is supervised", () => {
  assert.equal(composerMode(UNKNOWN_PERMISSION), "supervised");
  assert.equal(composerMode(withoutHost(UNKNOWN_PERMISSION)), "supervised", "the first connection failed");
  assert.equal(composerMode(started), "auto-edit");
  // A first load that failed is made up for by the next settings, whichever way they come.
  assert.equal(composerMode(withSettings(withoutHost(UNKNOWN_PERMISSION), settings("auto", "auto"))), "auto");
  // The host never sends such settings.
  assert.equal(composerMode(withSettings(UNKNOWN_PERMISSION, settings("supervised", "auto"))), "supervised");
});

test("a reconnect keeps the choice of the user, higher or lower than the default", () => {
  for (const mode of ["supervised", "auto-edit", "auto"] as const) {
    const lost = withoutHost(withChoice(started, mode));
    assert.equal(composerMode(withSettings(lost, settings("auto", "auto-edit"))), mode);
  }
});

test("until the user chooses, the mode follows a new default, up and down", () => {
  for (const known of [started, withoutHost(started)]) {
    for (const mode of ["supervised", "auto-edit", "auto"] as const)
      assert.equal(composerMode(withSettings(known, settings("auto", mode))), mode);
  }
  // The host lowers the default together with the ceiling, and does not raise it with the ceiling.
  const lowered = withSettings(started, settings("supervised", "supervised"));
  assert.equal(composerMode(lowered), "supervised");
  assert.equal(composerMode(withSettings(lowered, settings("full", "supervised"))), "supervised");
  assert.equal(composerMode(withSettings(lowered, settings("full", "auto"))), "auto", "changed by the user");
});

test("after a choice of the user a new default does not count", () => {
  // Also a choice of what the default is now, and one that the ceiling limits.
  for (const [mode, expected] of [
    ["supervised", "supervised"],
    ["auto-edit", "auto-edit"],
    ["full", "auto"],
  ] as const) {
    const chosen = withChoice(started, mode);
    for (const known of [chosen, withoutHost(chosen)]) {
      for (const standard of ["supervised", "auto-edit", "auto"] as const)
        assert.equal(composerMode(withSettings(known, settings("auto", standard))), expected);
    }
  }
});

test("a choice that could not count does not end following the default", () => {
  const lost = withChoice(withoutHost(started), "supervised");
  assert.equal(composerMode(withSettings(lost, settings("auto", "auto"))), "auto");
});

test("full stays over a reconnect as long as the ceiling allows it", () => {
  const full = withChoice(withSettings(started, settings("full", "supervised")), "full");
  assert.equal(composerMode(full), "full");
  assert.equal(composerMode(withSettings(withoutHost(full), settings("full", "supervised"))), "full");
  assert.equal(composerMode(withSettings(withoutHost(full), settings("auto", "supervised"))), "auto");
});

test("while the ceiling is not known the mode is supervised", () => {
  const lost = withoutHost(withChoice(started, "auto"));
  assert.equal(composerMode(lost), "supervised");
  // The picker offers nothing higher then, and a choice that comes anyway does not count.
  assert.equal(composerCeiling(lost), "supervised");
  assert.equal(composerCeiling(started), "auto");
  assert.deepEqual(withChoice(lost, "auto-edit"), lost);
  assert.equal(composerMode(withSettings(lost, settings("auto-edit", "supervised"))), "auto-edit", "lowered meanwhile");
});

test("a lowered ceiling lowers the mode for good", () => {
  const auto = withChoice(started, "auto");
  const connected = withSettings(auto, settings("supervised", "supervised"));
  const reconnected = withSettings(withoutHost(auto), settings("supervised", "supervised"));
  for (const lowered of [connected, reconnected]) {
    assert.equal(composerMode(lowered), "supervised");
    for (const raised of [lowered, withoutHost(lowered)])
      assert.equal(composerMode(withSettings(raised, settings("full", "auto"))), "supervised", "raised again");
  }
});

test("a choice above the ceiling does not wait for the ceiling to be raised", () => {
  const full = withChoice(started, "full");
  assert.equal(composerMode(full), "auto");
  assert.equal(composerMode(withSettings(full, settings("full", "auto-edit"))), "auto");
});

test("in every state that can be reached: the ceiling holds, and only the user or a followed default raises the mode", () => {
  const modes: PermissionMode[] = ["supervised", "auto-edit", "auto", "full"];
  const defaults = ["supervised", "auto-edit", "auto"] as const;
  type Settings = ReturnType<typeof settings>;
  type Step = { choose?: PermissionMode; get?: Settings; lose?: true };
  const steps: Step[] = [
    ...modes.flatMap(ceiling => defaults.map(standard => ({ get: settings(ceiling, standard) }))),
    ...modes.map(choose => ({ choose })),
    { lose: true },
  ];
  const lowest = (...of: PermissionMode[]) => of.reduce((a, b) => (PERMISSION_RANK[b] < PERMISSION_RANK[a] ? b : a));
  const next = (state: ComposerPermission, { choose, get }: Step) =>
    choose ? withChoice(state, choose) : get ? withSettings(state, get) : withoutHost(state);
  // With each state: the settings as the host said them last on this connection, and the highest mode that is allowed by
  // the last choice and by every ceiling since. Null for the latter: the user has not chosen.
  const seen = new Set<string>();
  const visit = (state: ComposerPermission, now: Settings | null, choice: PermissionMode | null) => {
    const key = JSON.stringify([state, now, choice]);
    if (seen.has(key)) return;
    seen.add(key);
    const expected = now ? lowest(choice ?? now.defaultPermissionMode, now.maxPermissionCeiling) : "supervised";
    assert.equal(composerMode(state), expected, key);
    assert.equal(composerCeiling(state), now?.maxPermissionCeiling ?? "supervised", key);
    for (const step of steps) {
      const { choose, get, lose } = step;
      const after = get ?? (lose ? null : now);
      const kept = choose && now ? choose : choice;
      visit(next(state, step), after, kept && after ? lowest(kept, after.maxPermissionCeiling) : kept);
    }
  };
  visit(UNKNOWN_PERMISSION, null, null);
  // Without a connection: no choice, or one of the 4 modes. With one, for each of the 3 defaults: no choice (4 ceilings),
  // or one up to the ceiling (1 + 2 + 3 + 4).
  assert.equal(seen.size, 5 + 3 * (4 + 10));
});
