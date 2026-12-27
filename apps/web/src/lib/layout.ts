/** Where the side panels go in a window of this size. An overlay covers the canvas. */
export function layoutOf(width: number, height: number, rightRailOpen: boolean) {
  const isNarrow = width < 1000;
  const isMedium = width >= 1000 && width < 1280;
  return {
    isNarrow,
    isShort: height < 650,
    leftIsOverlay: isNarrow || (isMedium && rightRailOpen),
    rightIsOverlay: isNarrow,
  };
}
