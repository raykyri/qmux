import type { PointerEvent as ReactPointerEvent } from "react";
import { claimNativeTerminalPointerForWebDrag } from "../../lib/api";

export function claimResizePointer(event: ReactPointerEvent<HTMLDivElement>): () => void {
  const handle = event.currentTarget;
  const pointerId = event.pointerId;
  handle.setPointerCapture(pointerId);
  const releaseNativePointer = claimNativeTerminalPointerForWebDrag();
  let released = false;
  return () => {
    if (released) {
      return;
    }
    released = true;
    if (handle.hasPointerCapture(pointerId)) {
      handle.releasePointerCapture(pointerId);
    }
    releaseNativePointer();
  };
}
