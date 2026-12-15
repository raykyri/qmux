import { BlockIndex, useDisclosure } from "../model/disclosures";
import { memo, useMemo, useState } from "react";
import type { SideBranch } from "../../../lib/sideBranches";
import SideBranchBadgeDock from "../../../components/side-branches/SideBranchBadgeDock";
import type { MessageAnchor } from "../../../types";
import { splitImageMarkers, type ImageMarkerSegment } from "../../../lib/imageMarkers";
import {
  transcriptMessageContextMenuPoint,
  type TranscriptMessageContextMenuPoint,
} from "../../../lib/messageContextMenu";
import { transcriptDisclosureLabel } from "../../../lib/transcriptDisclosures";
import CollapsedTranscriptDisclosure from "../../../components/CollapsedTranscriptDisclosure";
import PastedContentText, { hasPastedContent } from "../../../components/PastedContentText";
import { formatEstimatedTokenCount } from "../../../lib/tokenEstimate";
import {
  messageItemCopyText,
  messageItemIsTaggedInstruction,
  messageItemText,
  sameMessageItem,
} from "../../../lib/turnTimeline";
import type { MessageBlock, MessageItem } from "../../../lib/turnTimeline";
import TranscriptImage from "../../../components/TranscriptImage";
import TranscriptMarkdown, {
  type OversizedMarkdownPolicy,
} from "../../../components/TranscriptMarkdown";
import {
  DisclosureChevron,
  RawTranscriptDisclosure,
  TranscriptActivityItem,
  timelineContextStatusClass,
  timelineStatusClass,
} from "../../../components/TranscriptActivity";

import { turnRoleLabel } from "../model/formatTranscript";
import { MessageActionsMenu } from "./MessageActionsMenu";

const LONG_USER_MESSAGE_COLLAPSE_THRESHOLD = 12_000;
const LONG_USER_MESSAGE_PREVIEW_CHARS = 1_200;
// Assistant messages past this size render as plain preformatted text instead
// of markdown (same limit as research documents): react-markdown re-parses the
// whole message on every streamed append, so a pathological multi-hundred-KB
// message would otherwise stall the stream per event batch. Hoisted so the
// memoized renderer sees a stable prop identity.
// Past maxCharacters the message renders as plain preformatted text instead of
// markdown; maxDisplayCharacters then bounds what actually lands in the DOM, so
// a single multi-megabyte assistant message can't force the privileged webview
// to allocate and lay out the whole node (the research document view uses the
// same 1M display cap). Content beyond the cap is elided with a notice.
const OVERSIZED_ASSISTANT_MARKDOWN: OversizedMarkdownPolicy = {
  maxCharacters: 100_000,
  maxDisplayCharacters: 1_000_000,
  fallbackClassName: "turn-text",
};
export const MessageTimelineItemView = memo(
  function MessageTimelineItemView({
    item,
    turnIndex = 0,
    agentId,
    savePromptAgentId,
    copyOnly,
    assistantLabel,
    showName,
    assistantCopyText,
    stickyClassName = "",
    titleGenerationEnabled,
    onRegenerateTitleFromUserMessage,
    titleGenerationBusy,
    onForkFromMessage,
    onCopyHandoff,
    onFocusAssistantTurn,
    sideBranches,
    sideBranchStreamingIds,
    activeSideBranchId = null,
    onOpenSideBranchQuickAsk,
    onOpenSideBranch,
  }: {
    item: MessageItem;
    turnIndex?: number;
    agentId?: string;
    savePromptAgentId?: string | null;
    copyOnly?: boolean;
    assistantLabel: string;
    showName: boolean;
    assistantCopyText?: ((key: string) => string) | null;
    stickyClassName?: string;
    titleGenerationEnabled: boolean;
    onRegenerateTitleFromUserMessage: (message: string) => void;
    titleGenerationBusy: boolean;
    onForkFromMessage?: ((anchor: MessageAnchor) => void) | undefined;
    onCopyHandoff?: (anchorKey: string) => Promise<boolean>;
    onFocusAssistantTurn?: (itemKey: string) => void;
    sideBranches?: readonly SideBranch[];
    sideBranchStreamingIds?: ReadonlySet<string>;
    activeSideBranchId?: string | null;
    onOpenSideBranchQuickAsk?: (index: number, triggerEl: HTMLElement) => void;
    onOpenSideBranch?: (branchId: string) => void;
  }) {
    return (
      <>
        {item.blocks.length > 0 ? (
          <MessageItemView
            item={item}
            turnIndex={turnIndex}
            agentId={agentId}
            savePromptAgentId={savePromptAgentId}
            copyOnly={copyOnly}
            assistantLabel={assistantLabel}
            showName={showName}
            assistantCopyText={assistantCopyText}
            stickyClassName={stickyClassName}
            titleGenerationEnabled={titleGenerationEnabled}
            onRegenerateTitleFromUserMessage={onRegenerateTitleFromUserMessage}
            titleGenerationBusy={titleGenerationBusy}
            onForkFromMessage={onForkFromMessage}
            onCopyHandoff={onCopyHandoff}
            onFocusAssistantTurn={onFocusAssistantTurn}
            sideBranches={sideBranches}
            sideBranchStreamingIds={sideBranchStreamingIds}
            activeSideBranchId={activeSideBranchId}
            onOpenSideBranchQuickAsk={onOpenSideBranchQuickAsk}
            onOpenSideBranch={onOpenSideBranch}
          />
        ) : null}
        {item.blocks.length === 0 && item.contextStatus === "rolledBack" ? (
          <div className="turn-context-status is-activity-context-status">
            Excluded from active context
          </div>
        ) : null}
        {item.activities.map((activity) => (
          // deferPayloads keeps collapsed thinking bodies out of the DOM until
          // opened (tool entries already defer their payloads internally). A
          // long transcript carries megabytes of thinking text, and mounting it
          // all inside closed <details> made tab switches pay for content
          // nobody had asked to see. Collapsed payloads were never findable by
          // Cmd-F anyway (unrendered ranges have no client rects), so search
          // behavior is unchanged.
          <TranscriptActivityItem key={activity.key} item={activity} isRootActivity deferPayloads />
        ))}
      </>
    );
  },
  (previous, next) =>
    previous.turnIndex === next.turnIndex &&
    previous.assistantLabel === next.assistantLabel &&
    previous.agentId === next.agentId &&
    previous.savePromptAgentId === next.savePromptAgentId &&
    previous.copyOnly === next.copyOnly &&
    previous.showName === next.showName &&
    previous.assistantCopyText === next.assistantCopyText &&
    previous.stickyClassName === next.stickyClassName &&
    previous.titleGenerationEnabled === next.titleGenerationEnabled &&
    previous.titleGenerationBusy === next.titleGenerationBusy &&
    previous.onRegenerateTitleFromUserMessage === next.onRegenerateTitleFromUserMessage &&
    previous.onCopyHandoff === next.onCopyHandoff &&
    previous.onForkFromMessage === next.onForkFromMessage &&
    previous.onFocusAssistantTurn === next.onFocusAssistantTurn &&
    previous.sideBranches === next.sideBranches &&
    previous.sideBranchStreamingIds === next.sideBranchStreamingIds &&
    previous.activeSideBranchId === next.activeSideBranchId &&
    previous.onOpenSideBranchQuickAsk === next.onOpenSideBranchQuickAsk &&
    previous.onOpenSideBranch === next.onOpenSideBranch &&
    (previous.item === next.item || sameMessageItem(previous.item, next.item)),
);

function MessageItemView({
  item,
  turnIndex = 0,
  savePromptAgentId,
  copyOnly = false,
  assistantLabel,
  showName,
  assistantCopyText,
  stickyClassName = "",
  titleGenerationEnabled,
  onRegenerateTitleFromUserMessage,
  titleGenerationBusy,
  onForkFromMessage,
  onCopyHandoff,
  onFocusAssistantTurn,
  sideBranches,
  sideBranchStreamingIds,
  activeSideBranchId = null,
  onOpenSideBranchQuickAsk,
  onOpenSideBranch,
}: {
  item: MessageItem;
  turnIndex?: number;
  agentId?: string;
  savePromptAgentId?: string | null;
  copyOnly?: boolean;
  assistantLabel: string;
  showName: boolean;
  assistantCopyText?: ((key: string) => string) | null;
  stickyClassName?: string;
  titleGenerationEnabled: boolean;
  onRegenerateTitleFromUserMessage: (message: string) => void;
  titleGenerationBusy: boolean;
  onForkFromMessage?: ((anchor: MessageAnchor) => void) | undefined;
  onCopyHandoff?: (anchorKey: string) => Promise<boolean>;
  onFocusAssistantTurn?: (itemKey: string) => void;
  sideBranches?: readonly SideBranch[];
  sideBranchStreamingIds?: ReadonlySet<string>;
  activeSideBranchId?: string | null;
  onOpenSideBranchQuickAsk?: (index: number, triggerEl: HTMLElement) => void;
  onOpenSideBranch?: (branchId: string) => void;
}) {
  const [contextMenuRequest, setContextMenuRequest] =
    useState<TranscriptMessageContextMenuPoint | null>(null);
  const taggedInstructionMessage = messageItemIsTaggedInstruction(item);
  const messageText =
    item.role === "user" || item.role === "assistant" ? messageItemText(item) : null;
  const copyText =
    item.role === "assistant"
      ? assistantCopyText
        ? () => assistantCopyText(item.key)
        : null
      : messageItemCopyText(item);
  // A fork anchor is only meaningful on a user message, and only when the turn
  // that produced the card carried one (a detached transcript has none).
  const forkFromMessage =
    item.role === "user" && onForkFromMessage && item.anchor
      ? () => onForkFromMessage(item.anchor as MessageAnchor)
      : null;
  // Handing off exports the transcript up to and including this message: from a
  // user message that is an outstanding request, from an assistant message it is
  // where the previous agent stopped. Unlike forking it needs no adapter support
  // and no live agent, so a detached transcript can still be handed to another
  // tool.
  const copyHandoff =
    (item.role === "user" || item.role === "assistant") && onCopyHandoff
      ? () => onCopyHandoff(item.key)
      : null;
  // The "..." menu hangs off the first copyable card of an assistant run.
  // Any key in the run opens the whole response in the reader.
  const readAssistantTurn =
    item.role === "assistant" && onFocusAssistantTurn ? () => onFocusAssistantTurn(item.key) : null;
  const showUserMessageActions = Boolean(
    item.role === "user" &&
    showName &&
    (copyOnly ||
      titleGenerationEnabled ||
      savePromptAgentId ||
      forkFromMessage ||
      copyHandoff ||
      onOpenSideBranchQuickAsk),
  );
  const showMessageActions = Boolean(
    !taggedInstructionMessage &&
    messageText &&
    copyText &&
    (item.role === "assistant" || showUserMessageActions),
  );
  const showHeader =
    !taggedInstructionMessage &&
    (showName || showMessageActions || item.contextStatus === "rolledBack");
  return (
    <article
      data-message-key={item.key}
      data-turn-index={turnIndex}
      data-historical={copyOnly ? "true" : undefined}
      className={`turn-card role-${item.role}${
        taggedInstructionMessage ? " is-tagged-instruction-message" : ""
      }${timelineStatusClass(item.status)}${timelineContextStatusClass(
        item.contextStatus,
      )}${stickyClassName}`}
      onContextMenu={(event) => {
        // Links and external images already own a purpose-built context menu.
        // Preserve that instead of opening two portaled menus for one click.
        const point = transcriptMessageContextMenuPoint({
          hasMessageMenu: showMessageActions,
          defaultPrevented: event.defaultPrevented,
          clientX: event.clientX,
          clientY: event.clientY,
        });
        if (!point) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        // Each call returns a new object, so repeated right-clicks at the same
        // coordinates still retrigger menu placement.
        setContextMenuRequest(point);
      }}
    >
      {showHeader ? (
        <header className={showName ? undefined : "is-actions-only"}>
          {showName ? (
            <span className="turn-card-role-label">
              {turnRoleLabel(item.role, assistantLabel, item.participant)}
            </span>
          ) : null}
          {item.contextStatus === "rolledBack" ? (
            <span className="turn-context-status">Excluded from active context</span>
          ) : null}
          {showMessageActions && messageText && copyText ? (
            <span className="turn-card-actions">
              {showMessageActions && messageText && copyText ? (
                <MessageActionsMenu
                  savePromptAgentId={item.role === "user" ? savePromptAgentId : null}
                  messageText={messageText}
                  timestamp={item.timestamp}
                  copyText={copyText}
                  copyLabel={item.role === "assistant" ? "Copy response" : "Copy message"}
                  titleGenerationEnabled={item.role === "user" && titleGenerationEnabled}
                  titleGenerationBusy={titleGenerationBusy}
                  onRegenerateTitleFromUserMessage={onRegenerateTitleFromUserMessage}
                  onForkFromMessage={forkFromMessage}
                  onCopyHandoff={copyHandoff}
                  onReadAssistantTurn={readAssistantTurn}
                  onBranchAfterTurn={
                    onOpenSideBranchQuickAsk
                      ? (el) => onOpenSideBranchQuickAsk(turnIndex, el)
                      : undefined
                  }
                  contextMenuRequest={contextMenuRequest}
                />
              ) : null}
            </span>
          ) : null}
        </header>
      ) : null}
      <div className="turn-blocks">
        {item.blocks.map((block, index) => (
          <div key={`${item.key}-${index}`} className="turn-message-block">
            <BlockIndex.Provider value={index}>
              <MessageBlockView block={block} role={item.role} />
            </BlockIndex.Provider>
          </div>
        ))}
      </div>
      {sideBranches && sideBranches.length > 0 && onOpenSideBranch ? (
        <SideBranchBadgeDock
          branches={sideBranches}
          streamingBranchIds={sideBranchStreamingIds ?? EMPTY_STREAMING_IDS}
          activeBranchId={activeSideBranchId}
          onOpenBranch={onOpenSideBranch}
        />
      ) : null}
    </article>
  );
}

const EMPTY_STREAMING_IDS: ReadonlySet<string> = new Set();

function MessageBlockView({ block, role }: { block: MessageBlock; role: string }) {
  if (block.type === "text") {
    const disclosureLabel = transcriptDisclosureLabel(block.text, role);
    if (disclosureLabel) {
      return <CollapsedTranscriptDisclosure label={disclosureLabel} text={block.text} />;
    }
    if (role !== "assistant") {
      // Pasted-image markers take precedence over the long-message collapse:
      // the whole point of a pasted screenshot is to be seen, and marker-bearing
      // messages are overwhelmingly short prompts around the paste.
      if (role === "user") {
        const segments = splitImageMarkers(block.text);
        if (segments.some((segment) => segment.kind === "image")) {
          return <UserTextWithImages segments={segments} />;
        }
      }
      if (
        role === "user" &&
        !hasPastedContent(block.text) &&
        block.text.length > LONG_USER_MESSAGE_COLLAPSE_THRESHOLD
      ) {
        return <CollapsedUserText text={block.text} />;
      }
      return (
        <p className="turn-text">
          <PastedContentText text={block.text} />
        </p>
      );
    }
    return (
      <TranscriptMarkdown
        text={block.text}
        messageCwd={block.messageCwd}
        oversizedContent={OVERSIZED_ASSISTANT_MARKDOWN}
        imageBehavior="transcript"
        artifactLinks
      />
    );
  }
  return <RawTranscriptDisclosure value={block.value} deferPayload />;
}

/** A user message containing pasted-image markers keeps its text flowing
 *  exactly as typed (the paragraph stays pre-wrap) while each
 *  "[Image: source: <path>]" marker renders as the actual image at its marker
 *  position. Pathless "[Image #N]" references stay collapsed chips. */
function UserTextWithImages({ segments }: { segments: ImageMarkerSegment[] }) {
  return (
    <p className="turn-text">
      {segments.map((segment, index) =>
        segment.kind === "image" ? (
          <TranscriptImage key={index} marker={segment.text} />
        ) : (
          <span key={index}>
            <PastedContentText text={segment.text} />
          </span>
        ),
      )}
    </p>
  );
}

function CollapsedUserText({ text }: { text: string }) {
  const [expanded, setExpanded] = useDisclosure("long", text);
  const preview = useMemo(() => collapsedUserTextPreview(text), [text]);
  const sizeLabel = useMemo(() => formatEstimatedTokenCount(text), [text]);

  return (
    <div className="long-user-message">
      <button
        type="button"
        className="control-button long-user-message-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <DisclosureChevron />
        <span>{expanded ? "Collapse long message" : "Expand long message"}</span>
        <span className="long-user-message-size">{sizeLabel}</span>
      </button>
      {expanded ? (
        <p className="turn-text">{text}</p>
      ) : (
        <p className="long-user-message-preview">{preview}</p>
      )}
    </div>
  );
}

function collapsedUserTextPreview(text: string) {
  const trimmedPreview = text.slice(0, LONG_USER_MESSAGE_PREVIEW_CHARS).trimEnd();
  return `${trimmedPreview}\n...`;
}
