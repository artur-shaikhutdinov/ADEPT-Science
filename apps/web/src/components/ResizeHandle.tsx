import type { useResizablePanels } from "../hooks/useResizablePanels.ts";
import type { Translate } from "../i18n/index.ts";

type Props = { side: "left" | "right"; panels: ReturnType<typeof useResizablePanels>; t: Translate };

/** The border between a side panel and the canvas. */
export function ResizeHandle({ side, panels, t }: Props) {
  const label = t(side === "left" ? "resize.leftRail" : "resize.rightRail");
  const [wider, narrower] = side === "left" ? ["ArrowRight", "ArrowLeft"] : ["ArrowLeft", "ArrowRight"];
  return (
    <div
      className={`resize-handle-v ${panels.dragging === side ? "active" : ""}`}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={panels.sizes[side]}
      tabIndex={0}
      title={label}
      data-testid={`resize-${side}-rail`}
      onMouseDown={e => panels.startDrag(side, e)}
      onDoubleClick={() => panels.resetPanel(side)}
      onKeyDown={e => {
        if (e.key === wider) {
          e.preventDefault();
          panels.nudge(side, 16);
        } else if (e.key === narrower) {
          e.preventDefault();
          panels.nudge(side, -16);
        }
      }}
    />
  );
}
