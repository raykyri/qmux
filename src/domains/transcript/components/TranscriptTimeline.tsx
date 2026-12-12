import { Fragment, memo, useEffect, useMemo, useState, createContext, useContext } from "react";
import { ArrowUpRight } from "lucide-react";
import { useCommittedCallback } from "../../../hooks/useCommittedCallback";
import type { TurnOverlayProps } from "../../../components/TurnOverlay";
import type { SideBranch } from "../../../lib/sideBranches";
import type { useTranscriptActions } from "../useTranscriptActions";
import {
  assistantGroupTimestamp,
  assistantCopyActions,
  formatAbsoluteMessageTimestamp,
  formatMessageTimestamp,
  hasToolCall,
  shouldShowAssistantGroupTimestamp,
  type MessageItem,
} from "../../../lib/turnTimeline";
import { MessageTimelineItemView } from "./MessageRow";

const Clock = createContext(0);
function Timestamp({
  groupTimestamp,
  tail,
  working,
  focusAssistantTurn,
  itemKey,
}: {
  groupTimestamp: number;
  tail: boolean;
  working: boolean;
  focusAssistantTurn?: (key: string) => void;
  itemKey: string;
}) {
  const now = useContext(Clock);
  if (!shouldShowAssistantGroupTimestamp(groupTimestamp, { atTranscriptTail: tail, working, now }))
    return null;
  return (
    <div className="turn-assistant-timestamp">
      <time
        dateTime={new Date(groupTimestamp).toISOString()}
        title={formatAbsoluteMessageTimestamp(groupTimestamp)}
      >
        {formatMessageTimestamp(groupTimestamp, now)}
      </time>
      {focusAssistantTurn ? (
        <button
          type="button"
          className="turn-assistant-focus-button"
          title="Open this assistant turn in a window"
          aria-label="Open this assistant turn in a window"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation();
            focusAssistantTurn(itemKey);
          }}
        >
          <ArrowUpRight size={13} aria-hidden="true" />
        </button>
      ) : null}
    </div>
  );
}

type SectionProps = Pick<
  TurnOverlayProps,
  | "agentId"
  | "assistantLabel"
  | "savePromptAgentId"
  | "sideBranchStreamingIds"
  | "activeSideBranchId"
> &
  ReturnType<typeof useTranscriptActions> & {
    rootSideBranchesByTurnKey: Map<string, SideBranch[]>;
    items: MessageItem[];
    sourceItems?: MessageItem[];
    historical?: boolean;
    readerMode: boolean;
    offset: number;
    sectionLabel?: string;
    showAssistantTimestamps: boolean;
    thinking: boolean;
    stickyUserKey: string | null;
    stickyUserStuck: boolean;
    titleGenerationEnabled: boolean;
    titleGenerationBusy: boolean;
    focusAssistantTurn?: (key: string) => void;
  };

const Section = memo(function Section({
  items,
  sourceItems = items,
  historical = false,
  readerMode,
  offset,
  sectionLabel,
  showAssistantTimestamps,
  thinking,
  stickyUserKey,
  stickyUserStuck,
  agentId,
  assistantLabel,
  savePromptAgentId,
  titleGenerationEnabled,
  titleGenerationBusy,
  focusAssistantTurn,
  rootSideBranchesByTurnKey,
  sideBranchStreamingIds,
  activeSideBranchId,
  fork,
  openBranch,
  quickAsk,
  copyHandoff,
  regenerate: handleRegenerateTitleFromUserMessage,
}: SectionProps) {
  const assistantRunCopyText = useMemo(() => assistantCopyActions(sourceItems), [sourceItems]);
  const copyAssistant = useCommittedCallback(
    (key: string) => assistantRunCopyText.get(key)?.() ?? "",
  );
  return items.map((item, localIndex) => {
    const index = offset + localIndex;
    // A continued agent turn — agent text, then a tool-call group, then
    // more agent text — is still the same speaker, so drop the repeated
    // name on the continuation. (Consecutive agent messages only stay
    // separate when activities sit between them; see buildTimelineItems.)
    const previous = items[localIndex - 1];
    const next = items[localIndex + 1];
    const showName = !(
      item.role === "assistant" &&
      previous?.role === "assistant" &&
      previous.blocks.length > 0 &&
      hasToolCall(previous)
    );
    // Only the last item of a consecutive assistant run gets a footer
    // timestamp — before the next user/system message, or at the tail.
    const groupTimestamp =
      showAssistantTimestamps &&
      item.role === "assistant" &&
      (next === undefined || next.role !== "assistant")
        ? assistantGroupTimestamp(items, localIndex)
        : null;
    // The candidate keeps its marker class even while sticky is
    // disarmed (the height measurement finds it by this class); the
    // sticky styling only activates under the timeline's
    // has-sticky-user class.
    const stickyClassName =
      item.key === stickyUserKey
        ? ` is-sticky-user-message${stickyUserStuck ? " is-stuck" : ""}`
        : "";
    return (
      <Fragment key={item.key}>
        {sectionLabel && localIndex === 0 ? (
          <div className="turn-conversation-divider" role="separator">
            <span>{sectionLabel}</span>
          </div>
        ) : null}
        <MessageTimelineItemView
          item={item}
          agentId={historical ? undefined : agentId}
          savePromptAgentId={historical ? null : savePromptAgentId}
          copyOnly={historical}
          assistantLabel={assistantLabel}
          showName={showName}
          assistantCopyText={assistantRunCopyText.has(item.key) ? copyAssistant : null}
          stickyClassName={stickyClassName}
          titleGenerationEnabled={!historical && titleGenerationEnabled}
          onRegenerateTitleFromUserMessage={handleRegenerateTitleFromUserMessage}
          titleGenerationBusy={titleGenerationBusy}
          // Hidden on the very first rendered message: a fork from there
          // keeps nothing, which is a new agent rather than a branch.
          // When the per-agent cap has truncated older turns this is
          // conservative by one item, which beats offering an action the
          // backend would refuse.
          onForkFromMessage={historical || item === sourceItems[0] ? undefined : fork}
          onCopyHandoff={historical ? undefined : copyHandoff}
          // Same action as the timestamp arrow, from the answer header.
          // Stays available when the clock footer is hidden.
          onFocusAssistantTurn={
            item.role === "assistant" && focusAssistantTurn && !historical && !readerMode
              ? focusAssistantTurn
              : undefined
          }
          sideBranches={
            historical || readerMode ? undefined : rootSideBranchesByTurnKey.get(item.key)
          }
          turnIndex={index}
          sideBranchStreamingIds={
            !historical && rootSideBranchesByTurnKey.has(item.key)
              ? sideBranchStreamingIds
              : undefined
          }
          activeSideBranchId={
            !historical && rootSideBranchesByTurnKey.has(item.key) ? activeSideBranchId : null
          }
          onOpenSideBranchQuickAsk={!historical && !readerMode && quickAsk ? quickAsk : undefined}
          onOpenSideBranch={openBranch}
        />

        {groupTimestamp !== null && (
          <Timestamp
            groupTimestamp={groupTimestamp}
            tail={!next}
            working={!readerMode && thinking}
            itemKey={item.key}
            focusAssistantTurn={!historical && !readerMode ? focusAssistantTurn : undefined}
          />
        )}
      </Fragment>
    );
  });
});

// Clock ticks update time labels via context without walking the message list.
function TimestampClock({ enabled, children }: { enabled: boolean; children: React.ReactNode }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!enabled) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30000);
    return () => window.clearInterval(timer);
  }, [enabled]);
  return <Clock.Provider value={now}>{children}</Clock.Provider>;
}

export function TranscriptTimeline({
  history,
  ...props
}: Omit<SectionProps, "offset"> & {
  history: { snapshotId: string; items: MessageItem[] }[];
}) {
  let offset = 0;
  return (
    <TimestampClock enabled={props.showAssistantTimestamps}>
      {!props.readerMode &&
        history.map((section) => {
          const start = offset;
          offset += section.items.length;
          return (
            <Section
              {...props}
              key={section.snapshotId}
              historical
              items={section.items}
              sourceItems={section.items}
              offset={start}
              sectionLabel="Previous conversation"
              stickyUserKey={null}
              stickyUserStuck={false}
            />
          );
        })}
      <Section
        {...props}
        key="current"
        offset={offset}
        sectionLabel={!props.readerMode && history.length ? "Current conversation" : undefined}
      />
    </TimestampClock>
  );
}
