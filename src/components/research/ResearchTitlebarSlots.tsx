import { createContext, useContext } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";

/** Titlebar elements that research pages portal their navigation (left) and
 * actions (right) into, so pages don't add a second header bar. */
export interface ResearchTitlebarSlotElements {
  left: HTMLElement | null;
  right: HTMLElement | null;
}

const ResearchTitlebarSlotsContext = createContext<ResearchTitlebarSlotElements>({
  left: null,
  right: null,
});

export const ResearchTitlebarSlotsProvider = ResearchTitlebarSlotsContext.Provider;

/** Portals children into one of the titlebar's research slots. Renders
 * nothing when the slot doesn't exist (another surface owns the titlebar) or
 * when the caller passes `hidden`, so a kept-alive page can't leak controls
 * into the visible page's titlebar. */
export function ResearchTitlebarPortal({
  side,
  hidden = false,
  children,
}: {
  side: "left" | "right";
  hidden?: boolean;
  children: ReactNode;
}) {
  const slots = useContext(ResearchTitlebarSlotsContext);
  const target = slots[side];
  if (hidden || !target) {
    return null;
  }
  return createPortal(children, target);
}
