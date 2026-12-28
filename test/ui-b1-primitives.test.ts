import { test } from "node:test";
import assert from "node:assert/strict";
import { LayerStackManager, LAYER_PRIORITY } from "../apps/web/src/hooks/useLayerStack.ts";
import { DraftStore, type StorageLike } from "../apps/web/src/hooks/useDraftPersistence.ts";
import { clampPanelSizes, PANEL_LIMITS } from "../apps/web/src/hooks/useResizablePanels.ts";
import { matchShortcut } from "../apps/web/src/lib/shortcuts.ts";

function memoryStorage(): StorageLike {
  const data = new Map<string, string>();
  return {
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => {
      data.set(k, v);
    },
    removeItem: k => {
      data.delete(k);
    },
  };
}

test("LayerStackManager closes highest-priority layer first and restores focusOrigin when stack empties", () => {
  const mgr = new LayerStackManager();
  const closed: string[] = [];
  let focusRestored = 0;

  mgr.push({
    id: "drawer",
    priority: LAYER_PRIORITY.DRAWER,
    onEscape: () => {
      closed.push("drawer");
      mgr.remove("drawer");
    },
    focusOrigin: () => {
      focusRestored += 1;
    },
  });
  mgr.push({
    id: "palette",
    priority: LAYER_PRIORITY.MODAL,
    onEscape: () => {
      closed.push("palette");
      mgr.remove("palette");
    },
    focusOrigin: () => {
      focusRestored += 10;
    },
  });
  mgr.push({
    id: "picker",
    priority: LAYER_PRIORITY.POPOVER,
    onEscape: () => {
      closed.push("picker");
      mgr.remove("picker");
    },
  });

  assert.equal(mgr.top()?.id, "picker");
  assert.equal(mgr.handleEscape(), true);
  assert.deepEqual(closed, ["picker"]);
  assert.equal(focusRestored, 0);

  assert.equal(mgr.handleEscape(), true);
  assert.deepEqual(closed, ["picker", "palette"]);
  assert.equal(focusRestored, 0);

  assert.equal(mgr.handleEscape(), true);
  assert.deepEqual(closed, ["picker", "palette", "drawer"]);
  assert.equal(focusRestored, 1);
  assert.equal(mgr.handleEscape(), false);

  // A layer that returns false leaves the Escape to the one below, and nothing is handled if no layer takes it (#206).
  const asked: string[] = [];
  mgr.push({ id: "panel", priority: LAYER_PRIORITY.DRAWER, onEscape: () => void asked.push("panel") });
  mgr.push({ id: "hold", priority: LAYER_PRIORITY.POPOVER, onEscape: () => asked.push("hold") === 0 });
  assert.equal(mgr.handleEscape(), true);
  assert.deepEqual(asked, ["hold", "panel"]);
  mgr.remove("panel");
  assert.equal(mgr.handleEscape(), false);
});

test("DraftStore isolates drafts across projectId::threadId and survives reload", () => {
  const storage = memoryStorage();
  const store1 = new DraftStore(storage);
  store1.set("proj-a", "thread-1", "Derive T for k=4");
  store1.set("proj-a", "thread-2", "Inspect unit-error");
  store1.set("proj-b", "thread-1", "Separate project draft");
  store1.flush();

  const store2 = new DraftStore(storage);
  assert.equal(store2.get("proj-a", "thread-1"), "Derive T for k=4");
  assert.equal(store2.get("proj-a", "thread-2"), "Inspect unit-error");
  assert.equal(store2.get("proj-b", "thread-1"), "Separate project draft");

  store2.clear("proj-a", "thread-1", "Derive T for k=4");
  store2.clear("proj-a", "thread-2", "A text that was sent before the user wrote this one");
  store2.flush();
  const store3 = new DraftStore(storage);
  assert.equal(store3.get("proj-a", "thread-1"), "");
  assert.equal(store3.get("proj-a", "thread-2"), "Inspect unit-error");
});

test("DraftStore says when the browser does not take the drafts, and keeps them in memory", () => {
  let full = true;
  const storage: StorageLike = {
    getItem: () => "{damaged",
    setItem: () => {
      if (full) throw new DOMException("The quota has been exceeded", "QuotaExceededError");
    },
    removeItem: () => {},
  };
  const store = new DraftStore(storage);
  store.set("p", "t", "Derive T");
  assert.equal(store.flush(), false);
  assert.equal(store.get("p", "t"), "Derive T");
  full = false;
  assert.equal(store.flush(), true);
});

test("clampPanelSizes guarantees Center >= 560px at >= 1280px viewports and enforces bounds", () => {
  const s1280 = clampPanelSizes({ left: 400, right: 680, bottom: 800 }, 1280, 720, {
    leftOpen: true,
    rightOpen: true,
  });
  assert.ok(1280 - s1280.left - s1280.right >= PANEL_LIMITS.minCenterWidth, `Center < 560: ${JSON.stringify(s1280)}`);
  assert.ok(s1280.left >= PANEL_LIMITS.left.min && s1280.right >= PANEL_LIMITS.right.min);
  assert.ok(s1280.bottom <= 500 && s1280.bottom >= PANEL_LIMITS.bottom.min);

  const s1362 = clampPanelSizes({ left: 248, right: 420, bottom: 240 }, 1362, 863, {
    leftOpen: true,
    rightOpen: true,
  });
  assert.equal(s1362.left, 248);
  assert.equal(s1362.right, 420);
  assert.ok(1362 - s1362.left - s1362.right >= 560);
});

test("matchShortcut uses physical e.code so EN and RU layouts work identically", () => {
  // Russian Cyrillic 'л' on physical KeyK with Ctrl on Windows
  assert.equal(
    matchShortcut({ code: "KeyK", key: "л", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, false),
    "command-palette",
  );
  // Russian 'б' on physical Comma with Ctrl
  assert.equal(
    matchShortcut({ code: "Comma", key: "б", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, false),
    "settings",
  );
  // Russian 'и' on physical KeyB
  assert.equal(
    matchShortcut({ code: "KeyB", key: "и", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false }, false),
    "toggle-left-rail",
  );
  // Russian 'а' on physical KeyF on macOS Cmd
  assert.equal(
    matchShortcut({ code: "KeyF", key: "а", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false }, true),
    "thread-search",
  );
  assert.equal(
    matchShortcut(
      { code: "Backslash", key: "\\", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
      false,
    ),
    "toggle-right-rail",
  );
  assert.equal(
    matchShortcut(
      { code: "ArrowLeft", key: "ArrowLeft", ctrlKey: false, metaKey: false, altKey: true, shiftKey: false },
      false,
    ),
    "nav-back",
  );
});
