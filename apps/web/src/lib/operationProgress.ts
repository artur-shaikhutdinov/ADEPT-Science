import type { DataOperation } from "../../../../packages/contracts/src/browser.ts";

/** How far an operation on a table is. It has no count of rows before the first ones are read. */
export const operationProgress = ({ state, rows }: DataOperation): string =>
  rows === undefined ? state : state + " · " + rows;
