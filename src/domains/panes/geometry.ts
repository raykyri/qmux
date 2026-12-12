import type { CSSProperties } from "react";
import { splitRectOffsets } from "../../lib/paneSplits";
import type { SplitRect } from "../../lib/paneSplits";

export const LEFT_SIDEBAR_MIN_WIDTH = 160;
export const LEFT_SIDEBAR_MAX_WIDTH = 420;
export const TERMINAL_MIN_WIDTH = 380;
export const TURN_PANE_MIN_WIDTH = 300;
export const TURN_PANE_DEFAULT_WIDTH = 420;
export const TURN_PANE_MAX_WIDTH = 720;
export const TERMINAL_SPLIT_MIN_HEIGHT = 140;
export const TERMINAL_SPLIT_MIN_WIDTH = 200;
export const TERMINAL_SPLIT_GUTTER_PX = 8;

export function splitRectStyle(rect: SplitRect): CSSProperties {
  return { ...splitRectOffsets(rect), right: "auto", bottom: "auto" };
}
