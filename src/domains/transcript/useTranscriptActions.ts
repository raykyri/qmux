import { useCommittedCallback } from "../../hooks/useCommittedCallback";
import type { TurnOverlayProps } from "../../components/TurnOverlay";
import type { MessageAnchor } from "../../types";
import type { ParentTranscriptTurn } from "../../lib/sideBranches";
import { buildTimelineItems, messageItemCopyText, type MessageItem } from "../../lib/turnTimeline";
import { buildHandoffDocument } from "../../lib/handoff";
import { writeClipboardText } from "../../lib/clipboard";

export function useTranscriptActions({
  turns,
  assistantLabel,
  handoffContext,
  currentTimelineItems,
  displayedTimelineItems,
  onForkFromMessage,
  onOpenSideBranch,
  onOpenSideBranchQuickAsk,
  onRegenerateTitleFromUserMessage,
}: Pick<
  TurnOverlayProps,
  | "turns"
  | "assistantLabel"
  | "handoffContext"
  | "onForkFromMessage"
  | "onOpenSideBranch"
  | "onOpenSideBranchQuickAsk"
  | "onRegenerateTitleFromUserMessage"
> & { currentTimelineItems: MessageItem[]; displayedTimelineItems: MessageItem[] }) {
  const regenerate = useCommittedCallback((message: string) =>
    onRegenerateTitleFromUserMessage?.(message),
  );
  const fork = useCommittedCallback((anchor: MessageAnchor) => onForkFromMessage?.(anchor));
  const openBranch = useCommittedCallback((id: string) => onOpenSideBranch?.(id));
  const quickAsk = useCommittedCallback((index: number, triggerEl: HTMLElement, quote?: string) => {
    if (!displayedTimelineItems[index]) return;
    let anchorIndex = index;
    if (!quote && displayedTimelineItems[index]?.role === "assistant") {
      while (displayedTimelineItems[anchorIndex + 1]?.role === "assistant") {
        anchorIndex += 1;
      }
    }
    const parentTurns: ParentTranscriptTurn[] = [];
    for (let i = 0; i <= anchorIndex; i += 1) {
      const entry = displayedTimelineItems[i];
      if (!entry) continue;
      const text = (messageItemCopyText(entry) ?? "").trim();
      if (!text) continue;
      parentTurns.push({
        role: entry.role === "assistant" ? "assistant" : "user",
        text,
      });
    }
    onOpenSideBranchQuickAsk?.({
      anchorTurnKey: displayedTimelineItems[anchorIndex].key,
      anchorTurnIndex: anchorIndex,
      parentTurns,
      quote,
      triggerEl,
    });
  });

  const copyHandoff = useCommittedCallback(async (anchorKey: string) => {
    // Rebuild with activity detail forced on: the file paths a handoff needs
    // are in the tool calls, which the pane itself may be configured to hide.
    // Message keys are stable across that flag, but the detail-on fold can
    // split a merged card, so fall back to the pane's own items if the anchor
    // is missing rather than copying the wrong slice.
    const handoffText =
      buildHandoffDocument({
        items: buildTimelineItems(turns, true),
        anchorKey,
        assistantLabel,
        context: handoffContext,
      }) ??
      buildHandoffDocument({
        items: currentTimelineItems,
        anchorKey,
        assistantLabel,
        context: handoffContext,
      });
    if (!handoffText) {
      return false;
    }
    try {
      await writeClipboardText(handoffText);
      return true;
    } catch {
      return false;
    }
  });

  return {
    fork: onForkFromMessage && fork,
    openBranch: onOpenSideBranch && openBranch,
    quickAsk: onOpenSideBranchQuickAsk && quickAsk,
    copyHandoff,
    regenerate,
  };
}
