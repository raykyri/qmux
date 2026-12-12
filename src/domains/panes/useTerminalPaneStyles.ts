import type { PaneSplitLayout } from "../../lib/paneSplits";
import { splitRectStyle } from "./geometry";
import { useMemo } from "react";
import type { CSSProperties } from "react";
import type { PaneSplitInfo } from "../../types";

type TerminalPaneStylesOptions = {
  activePaneSplit: PaneSplitInfo | null;
  activeSplitLayout: PaneSplitLayout | null;
  reservedInlineTurnPaneKey: string;
  reservedDockedTurnPaneKey: string;
};

export function useTerminalPaneStyles({
  activePaneSplit, activeSplitLayout, reservedInlineTurnPaneKey, reservedDockedTurnPaneKey,
}: TerminalPaneStylesOptions) {
  // Per-pane split styles with stable identities: TerminalPane receives the
  // style as a prop and lists it in its native layout-sync effect deps, so a
  // fresh object every render would defeat its memo and re-issue a layout FFI
  // call per visible pane on every unrelated App re-render.
  const terminalPaneStyleByPaneId = useMemo(() => {
    const styles = new Map<string, CSSProperties>();
    if (!activePaneSplit || !activeSplitLayout) {
      return styles;
    }
    const reservedInlineTurnPaneIds = new Set(
      reservedInlineTurnPaneKey ? reservedInlineTurnPaneKey.split("\n") : [],
    );
    const reservedDockedTurnPaneIds = new Set(
      reservedDockedTurnPaneKey ? reservedDockedTurnPaneKey.split("\n") : [],
    );
    activePaneSplit.paneIds.forEach((paneId) => {
      const rect = activeSplitLayout.panes.get(paneId);
      if (!rect) {
        return;
      }
      const style = splitRectStyle(rect);
      if (reservedInlineTurnPaneIds.has(paneId) || reservedDockedTurnPaneIds.has(paneId)) {
        // Both sets contain only panes that span the stage width: a flat
        // top/bottom stack, or a full-width leaf of a nested split. Inset
        // just that terminal. Keep the inset while the transcript is
        // expanded: the overlay covers the stage, so the strip is invisible,
        // and holding terminal geometry constant means expand/collapse never
        // resizes the PTY. A resize would SIGWINCH full-screen TUIs (Claude
        // Code clears and re-lays-out on every resize), losing their scroll
        // position. Column panes are absent from both sets; giving them
        // width:auto and a stage-right edge would stretch them over their
        // siblings.
        style.width = "auto";
        style.right = "var(--inline-turn-pane-width)";
      }
      styles.set(paneId, style);
    });
    return styles;
  }, [activePaneSplit, activeSplitLayout, reservedInlineTurnPaneKey, reservedDockedTurnPaneKey]);

  function terminalPaneStyle(paneId: string): CSSProperties | undefined {
    return terminalPaneStyleByPaneId.get(paneId);
  }

  return {
    terminalPaneStyle,
  };
}
