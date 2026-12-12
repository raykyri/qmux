import type { PaneSplitLayout } from "../../lib/paneSplits";
import { claimResizePointer } from "./resizePointer";
import {
  TERMINAL_SPLIT_MIN_HEIGHT,
  TERMINAL_SPLIT_MIN_WIDTH,
  TERMINAL_SPLIT_GUTTER_PX,
  splitRectStyle,
} from "./geometry";
import type { usePaneSplitPersistence } from "../../hooks/usePaneSplitPersistence";
import { useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, RefObject } from "react";
import {
  normalizePaneSplitsForPanes,
  paneSplitsEqual,
  resizeSplitNodeFractions,
  splitBranchContentExtent,
  splitBranchOffsets,
  splitBranchSpanRect,
} from "../../lib/paneSplits";
import type { SplitDivider } from "../../lib/paneSplits";
import type { PaneInfo, PaneSplitInfo } from "../../types";

type SplitResizeOptions = {
  mainStageRef: RefObject<HTMLDivElement | null>;
  paneSplitsRef: RefObject<PaneSplitInfo[]>;
  setPaneSplitsState: (splits: PaneSplitInfo[]) => void;
  savePaneSplits: ReturnType<typeof usePaneSplitPersistence>["savePaneSplits"];
  setTerminalGeometryResizing: (active: boolean) => void;
  activePaneSplit: PaneSplitInfo | null;
  activeSplitLayout: PaneSplitLayout | null;
};

export function useSplitResize({
  mainStageRef, paneSplitsRef, setPaneSplitsState, savePaneSplits, setTerminalGeometryResizing,
  activePaneSplit, activeSplitLayout,
}: SplitResizeOptions) {
  const terminalSplitResizeRef = useRef<{
    splitId: string;
    path: string;
    index: number;
    startClient: number;
    /** Pixels the resized branch shares among its children, gutters excluded. */
    stageExtent: number;
    startSplit: PaneSplitInfo;
  } | null>(null);

  // A split drag additionally keeps the committed divider position so the
  // mismatched band between it and the live divider can be veiled.
  const [terminalSplitResizeMask, setTerminalSplitResizeMask] = useState<{
    splitId: string;
    /** Path of the branch being resized, so a nested divider is identified
     * uniquely — a flat index would collide across branches. */
    path: string;
    index: number;
    startOffset: number;
  } | null>(null);

  // Veils the region the divider has swept, in the branch's own coordinates.
  // Node-local offsets are plain comparable numbers; the composed
  // fraction/pixel pairs are not, because the pixel term moves opposite to the
  // fraction term as gutters are redistributed.
  const terminalSplitResizeMaskStyle = (() => {
    const mask = terminalSplitResizeMask;
    if (!mask || !activeSplitLayout || activePaneSplit?.id !== mask.splitId) {
      return undefined;
    }
    const branch = activeSplitLayout.branches.get(mask.path);
    if (!branch) {
      return undefined;
    }
    const currentOffset = splitBranchOffsets(branch)[mask.index + 1];
    if (
      currentOffset === undefined ||
      Math.abs(currentOffset - mask.startOffset) < Number.EPSILON
    ) {
      return undefined;
    }
    return splitRectStyle(
      splitBranchSpanRect(
        branch,
        Math.min(currentOffset, mask.startOffset),
        Math.abs(currentOffset - mask.startOffset),
        mask.index,
        TERMINAL_SPLIT_GUTTER_PX,
      ),
    );
  })();

  const terminalSplitResizeMaskIsColumn =
    terminalSplitResizeMask &&
    activeSplitLayout?.branches.get(terminalSplitResizeMask.path)?.axis === "horizontal";

  function startTerminalSplitResize(
    event: ReactPointerEvent<HTMLDivElement>,
    split: PaneSplitInfo,
    divider: SplitDivider,
  ) {
    event.preventDefault();
    event.stopPropagation();
    const branch = activeSplitLayout?.branches.get(divider.path);
    const stageRect = mainStageRef.current?.getBoundingClientRect();
    if (!branch || !stageRect) {
      return;
    }
    const horizontal = divider.axis === "horizontal";
    const minExtent = horizontal ? TERMINAL_SPLIT_MIN_WIDTH : TERMINAL_SPLIT_MIN_HEIGHT;
    const stage = { width: stageRect.width, height: stageRect.height };
    // Drag deltas are fractions of the branch's own content, not the stage, so a
    // nested divider tracks the pointer at its own scale.
    const contentExtent = splitBranchContentExtent(branch, stage, TERMINAL_SPLIT_GUTTER_PX);
    if (contentExtent < minExtent * branch.fractions.length || contentExtent <= 0) {
      return;
    }

    const releasePointer = claimResizePointer(event);
    let latestSplit = split;
    const startOffset = splitBranchOffsets(branch)[divider.index + 1];
    // Hold the resize cursor and suppress selection for the whole gesture, as
    // the sidebar and turn-pane drags do. Without it the cursor reverts to the
    // terminal I-beam the moment the pointer leaves the 8px gutter and WebKit
    // starts selecting stage content behind the drag.
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;
    document.body.style.cursor = horizontal ? "col-resize" : "row-resize";
    document.body.style.userSelect = "none";
    setTerminalGeometryResizing(true);
    setTerminalSplitResizeMask({
      splitId: split.id,
      path: divider.path,
      index: divider.index,
      startOffset,
    });
    terminalSplitResizeRef.current = {
      splitId: split.id,
      path: divider.path,
      index: divider.index,
      startClient: horizontal ? event.clientX : event.clientY,
      stageExtent: contentExtent,
      startSplit: split,
    };

    const handlePointerMove = (pointerEvent: PointerEvent) => {
      const drag = terminalSplitResizeRef.current;
      if (!drag || drag.splitId !== split.id) {
        return;
      }
      const client = horizontal ? pointerEvent.clientX : pointerEvent.clientY;
      latestSplit = resizeSplitNodeFractions(
        drag.startSplit,
        drag.path,
        drag.index,
        (client - drag.startClient) / drag.stageExtent,
      );
      setPaneSplitsState(
        paneSplitsRef.current.map((candidate) =>
          candidate.id === latestSplit.id ? latestSplit : candidate,
        ),
      );
    };

    const finishResize = () => {
      window.removeEventListener("pointermove", handlePointerMove, true);
      window.removeEventListener("pointerup", finishResize, true);
      window.removeEventListener("pointercancel", finishResize, true);
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      releasePointer();
      terminalSplitResizeRef.current = null;
      setTerminalGeometryResizing(false);
      setTerminalSplitResizeMask(null);
      savePaneSplits(
        paneSplitsRef.current.map((candidate) =>
          candidate.id === latestSplit.id ? latestSplit : candidate,
        ),
      );
    };

    window.addEventListener("pointermove", handlePointerMove, true);
    window.addEventListener("pointerup", finishResize, true);
    window.addEventListener("pointercancel", finishResize, true);
  }

  function resizeTerminalSplitWithKeyboard(
    event: Pick<ReactKeyboardEvent, "key" | "shiftKey" | "preventDefault" | "stopPropagation">,
    split: PaneSplitInfo,
    divider: Pick<SplitDivider, "axis" | "path" | "index">,
  ) {
    const horizontal = divider.axis === "horizontal";
    const backward = horizontal ? "ArrowLeft" : "ArrowUp";
    const forward = horizontal ? "ArrowRight" : "ArrowDown";
    if (event.key !== backward && event.key !== forward) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    const step = event.shiftKey ? 0.08 : 0.03;
    const delta = event.key === forward ? step : -step;
    const currentSplit = paneSplitsRef.current.find((candidate) => candidate.id === split.id);
    if (!currentSplit) return;
    const resized = resizeSplitNodeFractions(currentSplit, divider.path, divider.index, delta);
    savePaneSplits(
      paneSplitsRef.current.map((candidate) => (candidate.id === resized.id ? resized : candidate)),
    );
  }

  function normalizeSplits(panes: PaneInfo[]) {
    const current = paneSplitsRef.current;
    const normalized = normalizePaneSplitsForPanes(current, panes);
    if (paneSplitsEqual(current, normalized)) return;
    // Persistence is a side effect, so keep it outside a React state updater.
    // Use the same ordering as user-initiated saves; normalization stays silent.
    savePaneSplits(normalized, panes, { reportErrors: false });
  }

  return {
    terminalSplitResizeMask, terminalSplitResizeMaskStyle, terminalSplitResizeMaskIsColumn,
    startTerminalSplitResize, resizeTerminalSplitWithKeyboard, normalizeSplits,
  };
}
