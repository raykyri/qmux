import type { BrowserState } from "../appTypes";
import { browserOverlayIsOpen } from "../domains/browser/browserOverlay";

type RightPaneLayoutInput = {
  collapsed: boolean;
  width: number;
  splitRightPaneMode: boolean;
  splitOverlayTranscriptMode: boolean;
  transcriptExpanded: boolean;
  activePaneHasTurnSidebar: boolean;
  hasTurnSurfaces: boolean;
  hasDockedLeaves: boolean;
};

/** A single pane uses the shell grid. Stacked panes share an inline strip.
 * Nested layouts can reserve strips for individual full-width leaves. */
export function resolveRightPaneLayout({
  collapsed, width, splitRightPaneMode, splitOverlayTranscriptMode,
  transcriptExpanded, activePaneHasTurnSidebar, hasTurnSurfaces, hasDockedLeaves,
}: RightPaneLayoutInput) {
  const expanded = transcriptExpanded && (splitOverlayTranscriptMode || !collapsed);
  const hasVisibleRightBar = !collapsed && hasTurnSurfaces;
  const hasGlobalTurnSidebar = hasVisibleRightBar && !splitRightPaneMode;
  // Keep the inset under an expanded transcript. Releasing it would resize the
  // PTY and clear full-screen TUIs on SIGWINCH. Collapse does release it.
  const dockedTranscriptReserved = !collapsed && hasDockedLeaves;
  const activeStrip = splitRightPaneMode && !collapsed && activePaneHasTurnSidebar && !expanded;
  const activeWidth = hasGlobalTurnSidebar || activeStrip || dockedTranscriptReserved ? width : 0;
  const inlineWidth = (splitRightPaneMode && hasVisibleRightBar) || dockedTranscriptReserved
    ? width : 0;
  return {
    activeTranscriptVisibleExpanded: expanded,
    hasVisibleRightBar,
    hasGlobalTurnSidebar,
    dockedTranscriptReserved,
    activeWidth,
    inlineWidth,
    reservedWidth: hasVisibleRightBar || dockedTranscriptReserved ? width : 0,
    browserGeometryRevision: expanded ? -1 : activeWidth,
  };
}

/** The same stage-covering surfaces revoke Ghostty input and terminal zoom.
 * Only the browser captures Escape in both the DOM and AppKit. */
export function resolveStageInput({
  browser, modalOpen, readerOpen, transcriptExpanded,
}: {
  browser: BrowserState | undefined;
  modalOpen: boolean;
  readerOpen: boolean;
  transcriptExpanded: boolean;
}) {
  const browserCapturesStage = browserOverlayIsOpen(browser);
  return {
    browserCapturesStage,
    stageCovered: modalOpen || readerOpen || transcriptExpanded || browserCapturesStage,
  };
}
