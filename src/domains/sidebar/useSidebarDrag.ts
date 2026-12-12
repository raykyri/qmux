import { paneDropTargetsEqual, groupDropTargetsEqual, pointInRect } from "./dropTargets";
import { useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, RefObject } from "react";
import type {
  GroupDropTarget,
  GroupPointerDrag,
  PaneDropTarget,
  PaneTabPointerDrag,
} from "../../appTypes";
import { computeSidebarPaneDropTarget } from "../../lib/sidebarPaneDropTarget";
import { paneAtStagePoint, splitRectPixels } from "../../lib/paneSplits";
import type { PaneSplitLayout, SplitRect } from "../../lib/paneSplits";
import type { SidebarMode } from "../../lib/sidebarMode";
import type { GroupInfo, PaneInfo, PaneSplitAxis } from "../../types";

const PANE_TAB_DRAG_START_THRESHOLD = 4;
const PANE_TAB_DRAG_CLICK_SUPPRESS_MS = 100;

type SidebarDragOptions = {
  paneListRef: RefObject<HTMLElement | null>;
  mainStageRef: RefObject<HTMLDivElement | null>;
  groups: GroupInfo[];
  panes: PaneInfo[];
  sidebarMode: SidebarMode;
  paneById: Map<string, PaneInfo>;
  activeSplitLayout: PaneSplitLayout | null;
  visibleTerminalPaneIds: string[];
  visibleTerminalPanes: PaneInfo[];
  terminalGroups: GroupInfo[];
  splitRectForVisiblePane: (paneId: string) => SplitRect | null;
  terminalSplitDropAxis: (paneId: string) => PaneSplitAxis;
  applyDropTarget: (dragId: string, target: PaneDropTarget) => void;
  applyGroupDropTarget: (dragGroupId: string, target: GroupDropTarget) => void;
};

export function useSidebarDrag({
  paneListRef, mainStageRef, groups, panes, sidebarMode, paneById, activeSplitLayout,
  visibleTerminalPaneIds, visibleTerminalPanes, terminalGroups, splitRectForVisiblePane,
  terminalSplitDropAxis, applyDropTarget, applyGroupDropTarget,
}: SidebarDragOptions) {
  const paneTabPointerDragRef = useRef<PaneTabPointerDrag | null>(null);
  const groupPointerDragRef = useRef<GroupPointerDrag | null>(null);

  const paneDropTargetRef = useRef<PaneDropTarget | null>(null);
  const groupDropTargetRef = useRef<GroupDropTarget | null>(null);

  const suppressPaneTabClickRef = useRef(false);

  const [draggingPaneId, setDraggingPaneId] = useState<string | null>(null);
  const [paneDropTarget, setPaneDropTarget] = useState<PaneDropTarget | null>(null);

  const [draggingGroupId, setDraggingGroupId] = useState<string | null>(null);
  const [groupDropTarget, setGroupDropTarget] = useState<GroupDropTarget | null>(null);

  function handleGroupHeaderPointerDown(event: ReactPointerEvent<HTMLDivElement>, groupId: string) {
    if (event.button !== 0) {
      return;
    }
    if (
      event.target instanceof HTMLElement &&
      event.target.closest(".pane-group-collapse-button, .pane-group-menu-button")
    ) {
      return;
    }
    groupPointerDragRef.current = {
      pointerId: event.pointerId,
      groupId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handleGroupHeaderPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = groupPointerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }

    if (!drag.active) {
      const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (distance < PANE_TAB_DRAG_START_THRESHOLD) {
        return;
      }
      drag.active = true;
      setDraggingGroupId(drag.groupId);
      updateGroupDropTarget(null);
      updatePaneDropTarget(null);
    }

    event.preventDefault();
    updateGroupDropTarget(computeGroupDragDropTarget(event.clientX, event.clientY, drag.groupId));
  }

  function handleGroupHeaderPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = groupPointerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }

    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // The pointer may already have been released by the platform.
    }

    groupPointerDragRef.current = null;
    if (!drag.active) {
      return;
    }

    event.preventDefault();
    const target =
      groupDropTargetRef.current ??
      computeGroupDragDropTarget(event.clientX, event.clientY, drag.groupId);
    clearGroupDrag();
    if (target === null) {
      return;
    }
    applyGroupDropTarget(drag.groupId, target);
  }

  function handleGroupHeaderPointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = groupPointerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    groupPointerDragRef.current = null;
    clearGroupDrag();
  }

  function handlePaneTabPointerDown(event: ReactPointerEvent<HTMLDivElement>, paneId: string) {
    if (event.button !== 0) {
      return;
    }
    if (
      event.target instanceof HTMLElement &&
      event.target.closest(".pane-tab-close, .pane-tab-status-clickable, .pane-tab-dot-button")
    ) {
      return;
    }
    paneTabPointerDragRef.current = {
      pointerId: event.pointerId,
      paneId,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
    };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function handlePaneTabPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = paneTabPointerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }

    if (!drag.active) {
      const distance = Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY);
      if (distance < PANE_TAB_DRAG_START_THRESHOLD) {
        return;
      }
      drag.active = true;
      setDraggingPaneId(drag.paneId);
      updatePaneDropTarget(null);
    }

    event.preventDefault();
    updatePaneDropTarget(computePaneDragDropTarget(event.clientX, event.clientY, drag.paneId));
  }

  function handlePaneTabPointerUp(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = paneTabPointerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }

    try {
      event.currentTarget.releasePointerCapture(event.pointerId);
    } catch {
      // The pointer may already have been released by the platform.
    }

    paneTabPointerDragRef.current = null;
    if (!drag.active) {
      return;
    }

    event.preventDefault();
    suppressPaneTabClickRef.current = true;
    window.setTimeout(() => {
      suppressPaneTabClickRef.current = false;
    }, PANE_TAB_DRAG_CLICK_SUPPRESS_MS);

    const target = computePaneDragDropTarget(event.clientX, event.clientY, drag.paneId);
    clearPaneTabDrag();
    if (target === null) {
      return;
    }
    applyDropTarget(drag.paneId, target);
  }

  function handlePaneTabPointerCancel(event: ReactPointerEvent<HTMLDivElement>) {
    const drag = paneTabPointerDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    paneTabPointerDragRef.current = null;
    clearPaneTabDrag();
  }


  function updatePaneDropTarget(target: PaneDropTarget | null) {
    if (paneDropTargetsEqual(paneDropTargetRef.current, target)) {
      return;
    }
    paneDropTargetRef.current = target;
    setPaneDropTarget(target);
  }

  function updateGroupDropTarget(target: GroupDropTarget | null) {
    if (groupDropTargetsEqual(groupDropTargetRef.current, target)) {
      return;
    }
    groupDropTargetRef.current = target;
    setGroupDropTarget(target);
  }

  function clearPaneTabDrag() {
    paneDropTargetRef.current = null;
    setDraggingPaneId(null);
    setPaneDropTarget(null);
  }

  function clearGroupDrag() {
    groupDropTargetRef.current = null;
    setDraggingGroupId(null);
    setGroupDropTarget(null);
  }

  // Classifies a pointer position during a drag into a gap before or after a row.
  // Gaps adjacent to the dragged tab are suppressed because they are no-op moves.
  function computePaneDragDropTarget(
    clientX: number,
    clientY: number,
    dragId: string,
  ): PaneDropTarget | null {
    const stage = mainStageRef.current;
    if (stage && pointInRect(stage.getBoundingClientRect(), clientX, clientY)) {
      return computeTerminalSplitDropTarget(clientX, clientY, dragId);
    }

    const list = paneListRef.current;
    if (list && pointInRect(list.getBoundingClientRect(), clientX, clientY)) {
      const sourceGroupId = panes.find((pane) => pane.id === dragId)?.groupId;
      return computeSidebarPaneDropTarget(
        list,
        clientY,
        dragId,
        panes,
        sidebarMode === "terminal" &&
          groups.some((group) => group.id === sourceGroupId && group.scope === "terminal"),
      );
    }

    return null;
  }


  function computeGroupDragDropTarget(
    clientX: number,
    clientY: number,
    dragGroupId: string,
  ): GroupDropTarget | null {
    const list = paneListRef.current;
    if (!list || !pointInRect(list.getBoundingClientRect(), clientX, clientY)) {
      return null;
    }

    const rows = Array.from(list.querySelectorAll(".pane-group[data-group-id]")).filter(
      (child): child is HTMLElement =>
        child instanceof HTMLElement && child.classList.contains("pane-group"),
    );
    const dragIndex = terminalGroups.findIndex((group) => group.id === dragGroupId);
    if (rows.length === 0 || dragIndex < 0) {
      return null;
    }

    const gapTarget = (index: number): GroupDropTarget | null =>
      index === dragIndex || index === dragIndex + 1 ? null : { index };

    for (const row of rows) {
      const rowIndex = terminalGroups.findIndex((group) => group.id === row.dataset.groupId);
      if (rowIndex < 0) {
        continue;
      }
      const rect = row.getBoundingClientRect();
      if (clientY < rect.top) {
        return gapTarget(rowIndex);
      }
      if (clientY <= rect.bottom) {
        return gapTarget(clientY < rect.top + rect.height / 2 ? rowIndex : rowIndex + 1);
      }
    }
    const lastVisibleIndex = terminalGroups.findIndex(
      (group) => group.id === rows[rows.length - 1]?.dataset.groupId,
    );
    return gapTarget(lastVisibleIndex >= 0 ? lastVisibleIndex + 1 : terminalGroups.length);
  }

  function computeTerminalSplitDropTarget(
    clientX: number,
    clientY: number,
    dragId: string,
  ): PaneDropTarget | null {
    const stageRect = mainStageRef.current?.getBoundingClientRect();
    const dragPane = panes.find((pane) => pane.id === dragId);
    if (!stageRect || !dragPane || visibleTerminalPanes.length === 0) {
      return null;
    }
    // A 2-D hit test: the old single-axis cursor walk had no way to tell nested
    // panes apart, since several of them share a band along either axis.
    const stage = { width: stageRect.width, height: stageRect.height };
    const x = clientX - stageRect.left;
    const y = clientY - stageRect.top;
    const inStage = x >= 0 && x <= stage.width && y >= 0 && y <= stage.height;
    const targetPaneId = activeSplitLayout
      ? paneAtStagePoint(activeSplitLayout, stage, x, y)
      : inStage
        ? (visibleTerminalPaneIds[0] ?? null)
        : null;
    const targetPane = targetPaneId ? paneById.get(targetPaneId) : undefined;
    if (!targetPane || targetPane.id === dragId || targetPane.groupId !== dragPane.groupId) {
      return null;
    }
    const rect = splitRectForVisiblePane(targetPane.id);
    if (!rect) {
      return null;
    }
    // The drop splits along the axis the target's own branch already uses, so
    // dragging never invents a nesting the split gestures did not.
    const box = splitRectPixels(rect, stage);
    const horizontal = terminalSplitDropAxis(targetPane.id) === "horizontal";
    return {
      kind: "terminal-split",
      groupId: targetPane.groupId,
      targetPaneId: targetPane.id,
      position: horizontal
        ? x < box.left + box.width / 2
          ? "above"
          : "below"
        : y < box.top + box.height / 2
          ? "above"
          : "below",
    };
  }

  function paneClickSuppressed() {
    return suppressPaneTabClickRef.current;
  }

  return {
    draggingPaneId, paneDropTarget, draggingGroupId, groupDropTarget,
    handleGroupHeaderPointerDown, handleGroupHeaderPointerMove, handleGroupHeaderPointerUp,
    handleGroupHeaderPointerCancel, handlePaneTabPointerDown, handlePaneTabPointerMove,
    handlePaneTabPointerUp, handlePaneTabPointerCancel, paneClickSuppressed,
  };
}
