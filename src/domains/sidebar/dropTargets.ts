import type { GroupDropTarget, PaneDropTarget } from "../../appTypes";

// Structural equality for drag drop targets. Drop targets are recomputed as
// fresh objects on every pointermove of a tab/group drag; without an equality
// gate each move committed an identical target and re-rendered the whole app.
export function paneDropTargetsEqual(
  a: PaneDropTarget | null,
  b: PaneDropTarget | null,
): boolean {
  if (a === b) {
    return true;
  }
  if (!a || !b) {
    return false;
  }
  switch (a.kind) {
    case "new-group":
      return b.kind === "new-group";
    case "gap":
      return b.kind === "gap" && a.groupId === b.groupId && a.index === b.index;
    case "terminal-split":
      return (
        b.kind === "terminal-split" &&
        a.groupId === b.groupId &&
        a.targetPaneId === b.targetPaneId &&
        a.position === b.position
      );
  }
}

export function groupDropTargetsEqual(
  a: GroupDropTarget | null,
  b: GroupDropTarget | null,
): boolean {
  return a === b || (a !== null && b !== null && a.index === b.index);
}

export function pointInRect(rect: DOMRect, clientX: number, clientY: number) {
  return (
    clientX >= rect.left &&
    clientX <= rect.right &&
    clientY >= rect.top &&
    clientY <= rect.bottom
  );
}
