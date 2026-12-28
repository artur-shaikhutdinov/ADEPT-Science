import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { layoutOf } from "../apps/web/src/lib/layout.ts";
import { createSidePanels } from "../apps/web/src/lib/sidePanels.ts";
import { useAppStore } from "../apps/web/src/store/useAppStore.ts";

// UX-06: the side panels close in a narrow window, which says so, and are remembered.

let saved: Record<string, string>;
const { getState } = useAppStore;
const open = () => [getState().leftRailOpen, getState().rightRailOpen];

/** A window of its own, as `App` drives it: each change of the panels or of the width is followed. */
function openWindow(width: number) {
  const panels = createSidePanels();
  const follow = () => {
    for (let last = ""; last !== String(open());) {
      last = String(open());
      panels.follow(layoutOf(width, 800, getState().rightRailOpen));
    }
  };
  follow();
  return {
    dismissHint: panels.dismissHint,
    resize: (to: number) => {
      width = to;
      follow();
    },
    set: (left: boolean, right: boolean) => {
      getState().setLeftRailOpen(left);
      getState().setRightRailOpen(right);
      follow();
    },
  };
}

beforeEach(() => {
  saved = {};
  const localStorage = {
    getItem: (key: string) => saved[key] ?? null,
    setItem: (key: string, value: string) => void (saved[key] = value),
  };
  Object.assign(globalThis, { window: { localStorage } });
  useAppStore.setState({ leftRailOpen: true, rightRailOpen: true, narrowHint: false });
});

test("a narrow window closes the panels and says why, and a wide one brings them back", () => {
  const win = openWindow(1440);
  assert.equal(getState().narrowHint, false);
  win.resize(960);
  assert.deepEqual([...open(), getState().narrowHint], [false, false, true]);
  win.resize(1440);
  assert.deepEqual([...open(), getState().narrowHint], [true, true, false]);
});

test("a panel that the user has closed stays closed, also in the next window", async () => {
  const win = openWindow(1440);
  win.set(true, false);
  win.resize(960);
  win.resize(1440);
  assert.deepEqual(open(), [true, false]);

  const { loadPanelsOpen } = await import("../apps/web/src/lib/panelsOpen.ts");
  assert.deepEqual(loadPanelsOpen(), { left: true, right: false });
  for (const broken of ["broken", "null", "[]", '{"left":"no"}']) {
    saved["adept.layout.open.v1"] = broken;
    assert.deepEqual(loadPanelsOpen(), { left: true, right: true }, broken);
  }
});

test("a panel over the canvas is not remembered, but one that is open when the window grows stays open", () => {
  const win = openWindow(1440);
  win.set(true, false);
  win.resize(960);
  win.set(false, true);
  assert.equal(getState().narrowHint, false, "the user has found the buttons");
  win.set(false, false);
  win.resize(1440);
  assert.deepEqual(open(), [true, false]);
  win.resize(960);
  win.set(false, true);
  win.resize(1440);
  assert.deepEqual(open(), [true, true]);
});

test("a window that opens narrow starts without the panels, and with the hint", () => {
  openWindow(900);
  assert.deepEqual([...open(), getState().narrowHint], [false, false, true]);
  useAppStore.setState({ leftRailOpen: false, rightRailOpen: false, narrowHint: false });
  openWindow(900);
  assert.equal(getState().narrowHint, false, "nothing was closed, so there is nothing to explain");
});

test("a hint that the user has dismissed does not come back", () => {
  const win = openWindow(1440);
  win.resize(960);
  win.dismissHint();
  assert.equal(getState().narrowHint, false);
  win.resize(1440);
  win.resize(960);
  assert.equal(getState().narrowHint, false);
  win.resize(1440);
  openWindow(960);
  assert.deepEqual([...open(), getState().narrowHint], [false, false, false]);
});
