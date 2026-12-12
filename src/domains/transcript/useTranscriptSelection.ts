import { useEffect, useLayoutEffect, useState, type RefObject } from "react";

export function useTranscriptSelection(
  timelineRef: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  agentId?: string,
  transcriptPath?: string | null,
) {
  const [selectionBranchHint, setSelectionBranchHint] = useState<{
    anchorTurnKey: string;
    quote: string;
    x: number;
    y: number;
  } | null>(null);

  // The same mounted scroller can switch sessions and reuse positional IDs.
  // Never offer the outgoing selection as a quote in the next conversation.
  useLayoutEffect(() => setSelectionBranchHint(null), [agentId, transcriptPath]);

  useEffect(() => {
    if (!enabled) {
      setSelectionBranchHint(null);
      return;
    }
    const timeline = timelineRef.current;
    if (!timeline) return;

    const updateSelectionHint = () => {
      const sel = window.getSelection();
      if (!sel || sel.isCollapsed || sel.rangeCount === 0) {
        setSelectionBranchHint(null);
        return;
      }
      const quote = sel.toString().trim();
      if (quote.length < 2) {
        setSelectionBranchHint(null);
        return;
      }
      const anchorNode = sel.anchorNode;
      const focusNode = sel.focusNode;
      if (
        !anchorNode ||
        !focusNode ||
        !timeline.contains(anchorNode) ||
        !timeline.contains(focusNode)
      ) {
        setSelectionBranchHint(null);
        return;
      }
      const startEl = anchorNode instanceof Element ? anchorNode : anchorNode.parentElement;
      const card = startEl?.closest<HTMLElement>(".turn-card[data-message-key]");
      if (!card || card.dataset.historical === "true") {
        setSelectionBranchHint(null);
        return;
      }
      const anchorTurnKey = card.dataset.messageKey ?? "";
      if (!anchorTurnKey) {
        setSelectionBranchHint(null);
        return;
      }
      const rect = sel.getRangeAt(0).getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        setSelectionBranchHint(null);
        return;
      }
      setSelectionBranchHint({
        anchorTurnKey,
        quote: quote.slice(0, 240),
        x: Math.round(rect.left + rect.width / 2),
        y: Math.max(48, Math.round(rect.top - 8)),
      });
    };

    const clearOnScroll = () => setSelectionBranchHint(null);
    timeline.addEventListener("mouseup", updateSelectionHint);
    timeline.addEventListener("keyup", updateSelectionHint);
    timeline.addEventListener("scroll", clearOnScroll, { passive: true });
    document.addEventListener("selectionchange", updateSelectionHint);
    return () => {
      timeline.removeEventListener("mouseup", updateSelectionHint);
      timeline.removeEventListener("keyup", updateSelectionHint);
      timeline.removeEventListener("scroll", clearOnScroll);
      document.removeEventListener("selectionchange", updateSelectionHint);
    };
  }, [enabled]);
  return { selectionBranchHint, setSelectionBranchHint };
}
