import { test } from "node:test";
import assert from "node:assert/strict";
import {
  composerMode,
  UNKNOWN_PERMISSION,
  withChoice,
  withoutHost,
  withSettings,
} from "../apps/web/src/lib/composerPermission.ts";
import { PERMISSION_RANK, type HostConfig, type PermissionMode } from "../packages/contracts/src/index.ts";

// The permission mode of the composer over reconnects and changes of the settings (follow-up of #138).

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

test("a new default does not change the mode, whether the user chose one or not", () => {
  assert.equal(composerMode(withSettings(started, settings("auto", "auto"))), "auto-edit", "connected");
  assert.equal(composerMode(withSettings(withoutHost(started), settings("auto", "auto"))), "auto-edit", "reconnected");
  assert.equal(composerMode(withSettings(withoutHost(started), settings("auto", "supervised"))), "auto-edit");
});

test("while the ceiling is not known the mode is supervised", () => {
  const lost = withoutHost(withChoice(started, "auto"));
  assert.equal(composerMode(lost), "supervised");
  // The picker offers nothing higher then, and a choice that comes anyway does not count.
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

test("no order of settings, losses and choices gives a mode above the ceiling", () => {
  const modes: PermissionMode[] = ["supervised", "auto-edit", "auto", "full"];
  const steps = [
    ...modes.map(m => ({ ceiling: m, next: (p: typeof started) => withSettings(p, settings(m, "auto")) })),
    ...modes.map(m => ({ ceiling: undefined, next: (p: typeof started) => withChoice(p, m) })),
    { ceiling: null, next: withoutHost },
  ];
  // Every state that can be reached, with the ceiling as the host said it last.
  const seen = new Map<string, true>();
  const visit = (state: typeof started, ceiling: PermissionMode | null) => {
    const key = JSON.stringify([state, ceiling]);
    if (seen.has(key)) return;
    seen.set(key, true);
    assert.ok(PERMISSION_RANK[composerMode(state)] <= PERMISSION_RANK[ceiling ?? "supervised"], key);
    for (const step of steps) visit(step.next(state), step.ceiling === undefined ? ceiling : step.ceiling);
  };
  visit(UNKNOWN_PERMISSION, null);
  assert.ok(seen.size > 10);
});
