// UX-03 (#81): records on <html data-focus> which kind of input moved focus last, so the CSS can keep the old look of a
// text field focused by the mouse. Chromium matches :focus-visible on every focused text input and textarea, however
// focus arrived, so :focus-visible alone cannot tell a click from Tab there.
//
// - A key press (Tab, a shortcut, Enter on a button), then focus moves: "keyboard". A script that focuses a field
//   right after a shortcut (Ctrl+K opens the palette) counts as keyboard too, so it shows the ring.
// - A pointer press, then focus moves, at once or from a script after the click: "pointer". The field shows only its
//   accent border, as before #81.
// - No input seen yet (autofocus at start): "keyboard". The safe default: a keyboard user never loses the ring.
// Typing in a field does not change the value: it is taken when focus moves (focusin), not on every key.

export type FocusSource = "keyboard" | "pointer";

type Target = Pick<EventTarget, "addEventListener" | "removeEventListener">;

/** Starts recording; returns a function that stops it. `root` is the element that gets `data-focus`. */
export function installFocusSource(target: Target, root: { dataset: DOMStringMap }): () => void {
  let last: FocusSource = "keyboard";
  const onKey = () => {
    last = "keyboard";
  };
  const onPointer = () => {
    last = "pointer";
  };
  const onFocus = () => {
    root.dataset.focus = last;
  };
  // Capture, so the source is known before a handler of the same event moves focus.
  target.addEventListener("keydown", onKey, true);
  target.addEventListener("pointerdown", onPointer, true);
  target.addEventListener("focusin", onFocus, true);
  return () => {
    target.removeEventListener("keydown", onKey, true);
    target.removeEventListener("pointerdown", onPointer, true);
    target.removeEventListener("focusin", onFocus, true);
  };
}
