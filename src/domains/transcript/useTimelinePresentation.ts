import { useMemo } from "react";
import {
  assistantRunForItemKey,
  buildTimelineItems,
  createTimelineProjection,
  messageItemIsTaggedInstruction,
} from "../../lib/turnTimeline";
import type { ConversationHistorySegment, TurnOverlayProps } from "../../components/TurnOverlay";

export function useTimelinePresentation({
  turns,
  agentId,
  transcriptPath,
  showActivityDetail,
  focusedAssistantTurnKey,
  readerModeRequested,
  conversationHistory,
  stickyUserMessages,
}: Pick<
  TurnOverlayProps,
  | "turns"
  | "agentId"
  | "transcriptPath"
  | "showActivityDetail"
  | "focusedAssistantTurnKey"
  | "stickyUserMessages"
> & {
  readerModeRequested: boolean;
  conversationHistory: ConversationHistorySegment[];
}) {
  const projectTimeline = useMemo(
    () => createTimelineProjection(showActivityDetail),
    [agentId, transcriptPath, showActivityDetail],
  );
  const currentTimelineItems = useMemo(() => projectTimeline(turns), [projectTimeline, turns]);
  const historyTimelineSections = useMemo(
    () =>
      conversationHistory.map((segment) => ({
        ...segment,
        items: buildTimelineItems(segment.turns, showActivityDetail),
      })),
    [conversationHistory, showActivityDetail],
  );
  const timelineItems = useMemo(
    () =>
      historyTimelineSections.length
        ? historyTimelineSections.flatMap((section) => section.items).concat(currentTimelineItems)
        : currentTimelineItems,
    [currentTimelineItems, historyTimelineSections],
  );
  const focusedAssistantItems = useMemo(
    () =>
      focusedAssistantTurnKey
        ? assistantRunForItemKey(currentTimelineItems, focusedAssistantTurnKey)
        : [],
    [currentTimelineItems, focusedAssistantTurnKey],
  );
  const readerMode = readerModeRequested && focusedAssistantItems.length > 0;
  const displayedTimelineItems = readerMode ? focusedAssistantItems : timelineItems;
  // The last real user message (a bubble — not a tagged instruction, not a
  // dropped turn) is the sticky candidate: it pins to the top of the pane while
  // the turn beneath it scrolls, and releases as the view scrolls back up to
  // its original slot.
  const stickyUserKey = useMemo(() => {
    // A null key disables the whole pipeline downstream: no candidate class on
    // the card, no fit measurement, no stuck tracking.
    if (!stickyUserMessages) {
      return null;
    }
    for (let index = currentTimelineItems.length - 1; index >= 0; index -= 1) {
      const item = currentTimelineItems[index];
      if (
        item.role === "user" &&
        item.blocks.length > 0 &&
        !item.status &&
        !messageItemIsTaggedInstruction(item)
      ) {
        return item.key;
      }
    }
    return null;
  }, [currentTimelineItems, stickyUserMessages]);

  return {
    currentTimelineItems,
    historyTimelineSections,
    timelineItems,
    displayedTimelineItems,
    readerMode,
    stickyUserKey,
  };
}
