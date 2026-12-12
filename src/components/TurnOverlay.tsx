import { PreserveHistoryPosition } from "../domains/transcript/components/PreserveHistoryPosition";
import { useTranscriptViewport } from "../domains/transcript/useTranscriptViewport";
import { useTranscriptSelection } from "../domains/transcript/useTranscriptSelection";
import { TranscriptTimeline } from "../domains/transcript/components/TranscriptTimeline";
import {
  useTranscriptComposerLayout,
  QUEUE_SPLIT_RESIZER_HALF_HEIGHT,
} from "../domains/transcript/useTranscriptComposerLayout";
import { useTimelinePresentation } from "../domains/transcript/useTimelinePresentation";
import { useTranscriptActions } from "../domains/transcript/useTranscriptActions";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { createPortal } from "react-dom";
import { ArrowDown, GitBranch, History, LoaderCircle, X } from "lucide-react";
import type { ParentTranscriptTurn, SideBranch } from "../lib/sideBranches";
import type { MessageAnchor, Turn, TranscriptOption } from "../types";
import { IS_MAC } from "../lib/appHelpers";
import { useNativeWebOverlayRegion } from "../hooks/useNativeWebOverlayRegion";
import { nativeResizeHandleProps } from "../lib/nativeTerminalKeyboard";
import type { HandoffContext } from "../lib/handoff";
import type { TranscriptScrollPosition } from "../lib/transcriptScroll";
import DomSearchBar from "./DomSearchBar";
import EmptyPromptCards from "./EmptyPromptCards";
import TranscriptPickerLink from "./TranscriptPickerLink";
import { TranscriptLinkActionsProvider, type LinkActions } from "./TranscriptMarkdown";

export type { LinkActions } from "./TranscriptMarkdown";

export interface ConversationHistorySegment {
  snapshotId: string;
  turns: Turn[];
}

// A remembered transcript scroll position. `stuck` retains live-follow intent,
// while `atEnd` separately decides whether a tab restore targets the physical
// tail or the exact saved offset.
export type { TranscriptScrollPosition } from "../lib/transcriptScroll";

export interface TurnOverlayProps {
  turns: Turn[];
  historyPending?: boolean;
  /** Force a rendering mode in the standalone comparison fixture. */
  windowed?: boolean;
  conversationHistory?: ConversationHistorySegment[];
  hasPreviousConversation?: boolean;
  previousConversationLoading?: boolean;
  previousConversationError?: string | null;
  onLoadPreviousConversation?: () => void;
  assistantLabel: string;
  // Top bar pinned across the top of the pane (session and browser controls).
  header?: ReactNode;
  input?: ReactNode;
  // Identifies the agent whose transcript is shown; a change means a different
  // transcript loaded, which is when we restore that agent's remembered scroll
  // position (or, absent one, jump the view to the latest turn).
  agentId?: string;
  // Persist/restore the transcript scroll position across agent switches and
  // right-pane unmounts (Home/Research and back). Backed by an App-level store
  // so a remembered position survives the docked pane unmounting entirely.
  getTranscriptScroll?: (agentId: string) => TranscriptScrollPosition | undefined;
  saveTranscriptScroll?: (agentId: string, position: TranscriptScrollPosition) => void;
  // Registers a synchronous capture owned by the active pane. App calls it
  // before changing tabs, while this transcript's DOM geometry is still live.
  registerScrollCapture?: (capture: () => void) => () => void;
  // Identifies the prompt-library listener that can handle "save message as
  // prompt" requests. Unlike agentId, this is absent for detached transcripts.
  savePromptAgentId?: string | null;
  onInsertPrompt?: (text: string) => void;
  // Short diagnostic shown under the empty-state placeholder when the transcript
  // tail is in an unexpected state (stalled/unreadable file, adapter failure).
  notice?: string | null;
  // Sessions offered by the empty-state "No transcript loaded" picker (same set as
  // the header session menu), the currently-loaded transcript path, and
  // the handler that loads a chosen one (or null to detach).
  transcriptOptions?: TranscriptOption[];
  transcriptPath?: string | null;
  onSelectTranscript?: (path: string | null) => void;
  // When true, the queue/composer area is reserved below the transcript instead of
  // floating over it, with a draggable divider between the two regions.
  queueSplit?: boolean;
  queueSplitHeight?: number;
  onQueueSplitHeightChange?: (height: number) => void;
  // How rendered-markdown links behave (left-click opens internally; right-click
  // opens a chooser).
  linkActions: LinkActions;
  // When true, the agent is actively working, so a "Working…" indicator is pinned
  // to the bottom of the transcript. Driven by live status transitions upstream, so
  // an agent merely restored into a working status does not light it up.
  thinking?: boolean;
  thinkingLabel?: string;
  // Code-mode transcript detail: when false, hide historical tool/thinking
  // activity from the visible transcript while keeping normal messages.
  showActivityDetail?: boolean;
  // When false, the latest user message never pins to the top of the pane —
  // it scrolls with the rest of the transcript (Settings → sticky messages).
  stickyUserMessages?: boolean;
  // When true, show a wall-clock timestamp after each consecutive run of
  // assistant messages (before the next non-assistant message, or at the tail).
  showAssistantTimestamps?: boolean;
  // Reader state is owned by App so docked panes can expand into it and split
  // panes still share one focused response. The key may point anywhere inside
  // the assistant run.
  assistantTurnFocusEnabled?: boolean;
  focusedAssistantTurnKey?: string | null;
  onFocusAssistantTurn?: (itemKey: string | null) => void;
  // The floating close button suits the in-window card. A document window uses
  // its own close control, so it can hide this one without leaving reader mode.
  showReaderCloseButton?: boolean;
  // When supplied, user-message headers get a small action that asks App to
  // regenerate the tab title from that message.
  onRegenerateTitleFromUserMessage?: (message: string) => void;
  titleGenerationBusy?: boolean;
  // When supplied, user messages offer "Fork before turn", branching a new agent
  // from the transcript as it stood just before that message. Absent for
  // adapters that cannot fork at a message. The branch opens with an empty
  // composer: its history ends just before the message, so the point is to take
  // that turn somewhere else rather than re-run it.
  onForkFromMessage?: (anchor: MessageAnchor) => void;
  // Where the work lives, for the "Copy handoff" briefing. Every field is
  // optional: a detached transcript has no agent, and a missing field just
  // drops its line from the copied document.
  handoffContext?: HandoffContext;
  // When true (the overlay showing the active pane), Cmd-F/Ctrl-F opens this
  // pane's find bar — unless focus is in the terminal, which owns its own find.
  searchHotkeyActive?: boolean;
  // App-level motion preference. The OS preference is checked at click time too.
  reduceMotion?: boolean;
  // Right-pane transcript side branching (badges, inline branch actions,
  // passage selection hint, and popup/portal overlay slot).
  sideBranches?: readonly SideBranch[];
  sideBranchStreamingIds?: ReadonlySet<string>;
  activeSideBranchId?: string | null;
  onOpenSideBranchQuickAsk?: (target: {
    anchorTurnKey: string;
    anchorTurnIndex: number;
    quote?: string | null;
    parentTurns: ParentTranscriptTurn[];
    triggerEl: HTMLElement;
  }) => void;
  onOpenSideBranch?: (branchId: string) => void;
  sideBranchOverlay?: ReactNode;
}

// Gap kept between the last transcript message and the top of the composer.
const COMPOSER_CLEARANCE = 16;
// Reserve used before the floating composer has completed its first live
// measurement. Matches the transcript's historical CSS bottom padding so a
// fresh mount does not flash its tail underneath the composer for one frame.
const DEFAULT_COMPOSER_RESERVE = 132;

// A pinned last-user-message taller than this share of the pane would blanket
// the reply scrolling beneath it, so sticking is disabled for tall bubbles.
const STICKY_USER_MAX_HEIGHT_RATIO = 0.4;
const WINDOW_THRESHOLD = 400;
const EMPTY_HISTORY: ConversationHistorySegment[] = [];

export default function TurnOverlay({
  turns,
  historyPending = false,
  windowed,
  conversationHistory = EMPTY_HISTORY,
  hasPreviousConversation = false,
  previousConversationLoading = false,
  previousConversationError = null,
  onLoadPreviousConversation,
  assistantLabel,
  header,
  input,
  agentId,
  getTranscriptScroll,
  saveTranscriptScroll,
  registerScrollCapture,
  savePromptAgentId,
  onInsertPrompt,
  notice,
  transcriptOptions = [],
  transcriptPath = null,
  onSelectTranscript,
  queueSplit = false,
  queueSplitHeight,
  onQueueSplitHeightChange,
  linkActions,
  thinking = false,
  thinkingLabel = "Working…",
  showActivityDetail = true,
  stickyUserMessages = true,
  showAssistantTimestamps = false,
  assistantTurnFocusEnabled = false,
  focusedAssistantTurnKey = null,
  onFocusAssistantTurn,
  showReaderCloseButton = true,
  onRegenerateTitleFromUserMessage,
  titleGenerationBusy = false,
  onForkFromMessage,
  handoffContext,
  searchHotkeyActive = false,
  reduceMotion = false,
  sideBranches,
  sideBranchStreamingIds,
  activeSideBranchId = null,
  onOpenSideBranchQuickAsk,
  onOpenSideBranch,
  sideBranchOverlay,
}: TurnOverlayProps) {
  const rootSideBranchesByTurnKey = useMemo(() => {
    const map = new Map<string, SideBranch[]>();
    if (!sideBranches || sideBranches.length === 0) return map;
    for (const branch of sideBranches) {
      if (branch.parentBranchId) continue;
      const list = map.get(branch.anchorTurnKey) ?? [];
      list.push(branch);
      map.set(branch.anchorTurnKey, list);
    }
    return map;
  }, [sideBranches]);
  const readerModeRequested = assistantTurnFocusEnabled && focusedAssistantTurnKey !== null;
  const sidebarRef = useRef<HTMLElement | null>(null);
  const inputWrapRef = useRef<HTMLDivElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);
  const { selectionBranchHint, setSelectionBranchHint } = useTranscriptSelection(
    timelineRef,
    Boolean(onOpenSideBranchQuickAsk) && !readerModeRequested,
    agentId,
    transcriptPath,
  );
  useLayoutEffect(() => {
    const timeline = timelineRef.current;
    return () => {
      if (
        document.activeElement instanceof HTMLElement &&
        timeline?.contains(document.activeElement)
      ) {
        document.activeElement.blur();
      }
    };
  }, []);
  const readerCloseRef = useRef<HTMLButtonElement | null>(null);
  const onFocusAssistantTurnRef = useRef(onFocusAssistantTurn);
  onFocusAssistantTurnRef.current = onFocusAssistantTurn;
  // Zero-height marker after the last timeline row; see the observer effect below.
  const bottomSentinelRef = useRef<HTMLDivElement | null>(null);
  const {
    composerHeight,
    effectiveQueueSplitHeight,
    splitBoundsNow,
    startQueueSplitResize,
    moveQueueSplitResize,
    endQueueSplitResize,
    resizeQueueSplitWithKeyboard,
  } = useTranscriptComposerLayout({
    agentId,
    input,
    queueSplit,
    queueSplitHeight,
    onQueueSplitHeightChange,
    sidebarRef,
    timelineRef,
    inputWrapRef,
  });
  const {
    currentTimelineItems,
    historyTimelineSections,
    timelineItems,
    displayedTimelineItems,
    readerMode,
    stickyUserKey,
  } = useTimelinePresentation({
    turns,
    agentId,
    transcriptPath,
    showActivityDetail,
    focusedAssistantTurnKey,
    readerModeRequested,
    conversationHistory,
    stickyUserMessages,
  });
  const binding = JSON.stringify([agentId, transcriptPath]);
  const long = timelineItems.length >= WINDOW_THRESHOLD;
  // Decide before the first full history commit. If a short conversation grows
  // past the threshold, switch only at a quiet tail. Never remount a reader's
  // selection or open controls just because the projection changed size.
  const [renderMode, setRenderMode] = useState(() =>
    historyPending || !timelineItems.length ? undefined : { binding, windowed: long },
  );
  const decided = renderMode?.binding === binding ? renderMode.windowed : undefined;
  const useWindow = !readerMode && (windowed ?? decided ?? long);
  const saved = useWindow && agentId ? getTranscriptScroll?.(agentId) : undefined;
  const actions = useTranscriptActions({
    turns,
    assistantLabel,
    handoffContext,
    currentTimelineItems,
    displayedTimelineItems,
    onForkFromMessage,
    onOpenSideBranch,
    onOpenSideBranchQuickAsk,
    onRegenerateTitleFromUserMessage,
  });

  const {
    windowController,
    prepareSearch,
    onHistoryPrepend,
    jumpToLatestVisible,
    jumpToLatest,
    focusAssistantTurn,
    handleTimelineScroll,
    handleTimelineWheel,
    handleTimelineKeyDown,
    handleTimelinePointerDown,
    handleTimelinePointerMove,
    handleTimelinePointerEnd,
  } = useTranscriptViewport({
    agentId,
    transcriptPath,
    historyPending,
    getTranscriptScroll,
    saveTranscriptScroll,
    registerScrollCapture,
    readerModeRequested,
    timelineRef,
    bottomSentinelRef,
    readerMode,
    focusedAssistantTurnKey,
    onFocusAssistantTurn,
    reduceMotion,
    composerHeight,
    effectiveQueueSplitHeight,
    queueSplit,
    thinking,
    turns,
    scheduleStickyUserStuckUpdate: () => scheduleStickyUserStuckUpdate(),
  });

  useLayoutEffect(() => {
    if (windowed !== undefined || readerMode || historyPending || !timelineItems.length) return;
    if (decided === undefined) {
      setRenderMode({ binding, windowed: long });
    } else if (!decided && long) {
      const host = timelineRef.current;
      if (
        host && host.scrollHeight - host.clientHeight - host.scrollTop <= 2 &&
        !host.contains(document.activeElement) && window.getSelection()?.isCollapsed &&
        !host.querySelector('details[open], [aria-expanded="true"]')
      ) setRenderMode({ binding, windowed: true });
    }
  }, [binding, decided, long, timelineItems, windowed, readerMode, historyPending]);

  const queueSplitRegionRef = useNativeWebOverlayRegion<HTMLDivElement>(
    IS_MAC && queueSplit && !readerMode,
    effectiveQueueSplitHeight,
  );
  const hasTimelineContent = readerMode
    ? displayedTimelineItems.length > 0
    : timelineItems.length > 0 || thinking;

  useLayoutEffect(() => {
    if (readerMode) {
      if (readerCloseRef.current) {
        readerCloseRef.current.focus();
      } else {
        sidebarRef.current?.focus();
      }
      return;
    }
  }, [focusedAssistantTurnKey, readerMode, showReaderCloseButton]);

  // The dimmed stage around the card is the terminal showing through the
  // reader's scrim. A primary click there closes the reader. The press and
  // the release both have to land outside the card, so dragging a text
  // selection out of the response does not dismiss it.
  useEffect(() => {
    if (!readerMode) return;
    const dialog = sidebarRef.current;
    const scrim = dialog?.closest(".turn-pane.is-reader-mode");
    if (!dialog || !(scrim instanceof HTMLElement)) return;

    let scrimGesture = false;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target;
      scrimGesture =
        event.button === 0 &&
        event.isPrimary &&
        target instanceof Node &&
        scrim.contains(target) &&
        !dialog.contains(target);
    };
    const onPointerUp = (event: PointerEvent) => {
      const dismiss = scrimGesture;
      scrimGesture = false;
      if (!dismiss || event.button !== 0) return;
      const target = event.target;
      if (!(target instanceof Node) || !scrim.contains(target) || dialog.contains(target)) return;
      onFocusAssistantTurnRef.current?.(null);
    };
    const clearGesture = () => {
      scrimGesture = false;
    };
    scrim.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("pointerup", onPointerUp, true);
    document.addEventListener("pointercancel", clearGesture, true);
    return () => {
      scrim.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("pointerup", onPointerUp, true);
      document.removeEventListener("pointercancel", clearGesture, true);
    };
  }, [readerMode]);

  useEffect(() => {
    if (readerModeRequested && !readerMode) {
      onFocusAssistantTurn?.(null);
    }
  }, [readerMode, onFocusAssistantTurn, readerModeRequested]);

  // WebKit can omit a scrollable flex container's block-end padding from its
  // effective scroll range. Represent the floating composer's clearance as a
  // real, non-shrinking tail item instead, so scrollHeight and the bottom
  // sentinel share the same physical end. Split mode already ends the
  // timeline above its queue and needs no tail reserve.
  const tailReserveHeight =
    !readerMode && !queueSplit && input && hasTimelineContent
      ? composerHeight > 0
        ? composerHeight + COMPOSER_CLEARANCE
        : DEFAULT_COMPOSER_RESERVE
      : 0;
  const emptyComposerReserve =
    !readerMode && !queueSplit && input
      ? (composerHeight || DEFAULT_COMPOSER_RESERVE) + COMPOSER_CLEARANCE
      : 0;
  const timelineStyle: CSSProperties & { "--turn-empty-composer-reserve": string } = {
    "--turn-empty-composer-reserve": `${emptyComposerReserve}px`,
    ...(!readerMode && queueSplit
      ? { bottom: effectiveQueueSplitHeight, paddingBottom: 10 }
      : tailReserveHeight > 0
        ? { paddingBottom: 0 }
        : {}),
  };
  const inputStyle: CSSProperties | undefined =
    !readerMode && queueSplit ? { height: effectiveQueueSplitHeight } : undefined;
  // Keep the floating affordance in the visible transcript strip: the composer
  // overlays the bottom in the normal layout, while split mode ends the
  // transcript above its separately-sized queue area.
  const jumpToLatestBottom =
    !readerMode && queueSplit
      ? effectiveQueueSplitHeight + 12
      : input
        ? (composerHeight || DEFAULT_COMPOSER_RESERVE) + 10
        : 12;
  const [stickyUserFits, setStickyUserFits] = useState(false);
  const [stickyUserStuck, setStickyUserStuck] = useState(false);
  const stickyUserEnabled = Boolean(stickyUserKey) && stickyUserFits;

  // Whether the candidate is pinned right now. Drives the stuck-only styling
  // (shadow + backfill mask) so the bubble renders exactly as before whenever
  // it sits in its flow position. Sticky offsets resolve against the scroller's
  // content edge, so the pinned card rests just below the timeline's top
  // padding — the threshold must include it.
  //
  // Scroll events fire this continuously while streaming output is also
  // mutating layout, so the check is coalesced to one run per animation frame
  // and reuses the cached card element (stable for a given stickyUserKey
  // thanks to keyed reconciliation; refreshed by the measurement effect below)
  // instead of re-querying the DOM every event. The top padding is re-read per
  // run — it varies with pane modes (split, headerless-expanded) and font
  // scale that no cache key here observes — but at most once per frame.
  const stickyUserCardRef = useRef<HTMLElement | null>(null);
  const stickyUserStuckFrameRef = useRef<number | null>(null);
  const updateStickyUserStuckRef = useRef(() => {});
  updateStickyUserStuckRef.current = () => {
    const timeline = timelineRef.current;
    const card = stickyUserCardRef.current;
    if (!timeline || !card || !stickyUserEnabled) {
      setStickyUserStuck(false);
      return;
    }
    const paddingTop = Number.parseFloat(window.getComputedStyle(timeline).paddingTop || "0");
    setStickyUserStuck(
      card.getBoundingClientRect().top <= timeline.getBoundingClientRect().top + paddingTop + 1,
    );
  };
  const scheduleStickyUserStuckUpdate = () => {
    if (stickyUserStuckFrameRef.current !== null) {
      return;
    }
    stickyUserStuckFrameRef.current = requestAnimationFrame(() => {
      stickyUserStuckFrameRef.current = null;
      updateStickyUserStuckRef.current();
    });
  };
  useEffect(
    () => () => {
      if (stickyUserStuckFrameRef.current !== null) {
        cancelAnimationFrame(stickyUserStuckFrameRef.current);
      }
    },
    [],
  );

  // Sticky is armed only while the candidate bubble is short relative to the
  // visible transcript strip; re-measured when the bubble, the pane, or the
  // floating queue/composer resizes (font scale, queue split, expand, a
  // collapsed long message being expanded, messages queueing up). Unsplit, the
  // queue/composer floats over the timeline's bottom, so subtract it — that
  // also keeps a pinned card from ever reaching the queue, which would paint
  // beneath it. In split mode the timeline already ends above the queue.
  useLayoutEffect(() => {
    const timeline = timelineRef.current;
    const card = timeline?.querySelector<HTMLElement>(".turn-card.is-sticky-user-message");
    stickyUserCardRef.current = card ?? null;
    if (!timeline || !card) {
      setStickyUserFits(false);
      return;
    }
    const inputWrap = queueSplit ? null : inputWrapRef.current;
    const measure = () => {
      const visibleHeight = timeline.clientHeight - (inputWrap?.offsetHeight ?? 0);
      setStickyUserFits(card.offsetHeight <= visibleHeight * STICKY_USER_MAX_HEIGHT_RATIO);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(timeline);
    observer.observe(card);
    if (inputWrap) {
      observer.observe(inputWrap);
    }
    return () => observer.disconnect();
  }, [stickyUserKey, binding, queueSplit, useWindow, readerMode]);

  // Re-evaluate pinning outside scroll events too: content growing below the
  // bubble or a transcript swap moves it without firing onScroll. Direct call
  // (not the rAF-coalesced schedule): this runs once per commit, and layout
  // effects should settle the state before paint.
  useLayoutEffect(() => {
    updateStickyUserStuckRef.current();
    // The update reads live geometry from refs; these deps are the renders
    // after which that geometry can have changed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    stickyUserEnabled,
    timelineItems,
    composerHeight,
    effectiveQueueSplitHeight,
    agentId,
    thinking,
  ]);

  const visibleHeader = readerMode ? null : header;
  const sideBranchPopupBottom =
    readerMode || !input
      ? undefined
      : `${
          (queueSplit
            ? effectiveQueueSplitHeight
            : composerHeight > 0
              ? composerHeight
              : DEFAULT_COMPOSER_RESERVE) + 8
        }px`;

  return (
    <section
      ref={sidebarRef}
      className={`turn-sidebar${visibleHeader ? " has-header" : ""}${
        !readerMode && queueSplit ? " has-queue-split" : ""
      }${readerMode ? " is-reader-mode" : ""}`}
      style={
        sideBranchPopupBottom
          ? ({ "--sb-popup-bottom": sideBranchPopupBottom } as CSSProperties)
          : undefined
      }
      tabIndex={readerMode && !showReaderCloseButton ? -1 : undefined}
      role={readerMode ? "dialog" : undefined}
      aria-modal={readerMode || undefined}
      aria-label={readerMode ? "Focused assistant turn" : "Agent turns"}
      onKeyDown={(event) => {
        if (readerMode && event.key === "Tab" && !event.defaultPrevented) {
          const focusable = Array.from(
            event.currentTarget.querySelectorAll<HTMLElement>(
              'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]:not([tabindex="-1"]), [contenteditable="true"]',
            ),
          ).filter((element) => element.getClientRects().length > 0);
          const first = focusable[0];
          const last = focusable[focusable.length - 1];
          if (first && last) {
            const active = document.activeElement;
            if (
              (event.shiftKey && (active === first || !event.currentTarget.contains(active))) ||
              (!event.shiftKey && (active === last || !event.currentTarget.contains(active)))
            ) {
              event.preventDefault();
              (event.shiftKey ? last : first).focus();
            }
          }
          return;
        }
        if (readerMode && event.key === "Escape" && !event.defaultPrevented) {
          event.preventDefault();
          event.stopPropagation();
          onFocusAssistantTurn?.(null);
        }
      }}
    >
      {visibleHeader}
      {readerMode && showReaderCloseButton ? (
        <button
          ref={readerCloseRef}
          type="button"
          className="icon-button turn-reader-close-button"
          title="Close reader"
          aria-label="Close assistant response reader"
          onClick={() => onFocusAssistantTurn?.(null)}
        >
          <X size={16} aria-hidden="true" />
        </button>
      ) : null}
      <DomSearchBar
        active={searchHotkeyActive}
        placeholder="Find in transcript"
        rootRef={timelineRef}
        hotkeyScopeRef={sidebarRef}
        prepareSearch={useWindow ? prepareSearch : undefined}
        resetKey={binding}
      />
      {!readerMode && queueSplit ? (
        <div
          ref={queueSplitRegionRef}
          className="turn-queue-resizer"
          {...nativeResizeHandleProps()}
          role="separator"
          aria-label="Resize queue split"
          aria-orientation="horizontal"
          aria-valuemin={splitBoundsNow?.min ?? 0}
          aria-valuemax={splitBoundsNow?.max ?? 0}
          aria-valuenow={effectiveQueueSplitHeight}
          tabIndex={0}
          style={{ bottom: effectiveQueueSplitHeight - QUEUE_SPLIT_RESIZER_HALF_HEIGHT }}
          onPointerDown={startQueueSplitResize}
          onPointerMove={moveQueueSplitResize}
          onPointerUp={endQueueSplitResize}
          onPointerCancel={endQueueSplitResize}
          onKeyDown={resizeQueueSplitWithKeyboard}
        />
      ) : null}
      <TranscriptLinkActionsProvider actions={linkActions}>
        <div
          ref={timelineRef}
          tabIndex={0}
          data-item-count={displayedTimelineItems.length}
          aria-label="Conversation transcript"
          className={`turn-timeline${displayedTimelineItems.length === 0 && !thinking ? " is-empty" : ""}${
            stickyUserEnabled && !readerMode ? " has-sticky-user" : ""
          }`}
          style={timelineStyle}
          onScroll={handleTimelineScroll}
          onPointerDownCapture={handleTimelinePointerDown}
          onPointerMoveCapture={handleTimelinePointerMove}
          onPointerUpCapture={handleTimelinePointerEnd}
          onPointerCancelCapture={handleTimelinePointerEnd}
          onWheelCapture={handleTimelineWheel}
          onKeyDownCapture={handleTimelineKeyDown}
        >
          <PreserveHistoryPosition
            timeline={timelineRef}
            count={useWindow ? 0 : conversationHistory.length}
            onPrepend={onHistoryPrepend}
            agentId={agentId}
          >
            {!readerMode &&
            (hasPreviousConversation ||
              previousConversationLoading ||
              previousConversationError) ? (
              <div className="turn-conversation-history-loader">
                {hasPreviousConversation || previousConversationLoading ? (
                  <button
                    type="button"
                    className="control-button turn-conversation-history-button"
                    disabled={previousConversationLoading}
                    onClick={onLoadPreviousConversation}
                  >
                    {previousConversationLoading ? (
                      <LoaderCircle className="is-spinning" size={13} aria-hidden="true" />
                    ) : (
                      <History size={13} aria-hidden="true" />
                    )}
                    <span>
                      {previousConversationLoading
                        ? "Loading previous conversation…"
                        : "Load previous conversation"}
                    </span>
                  </button>
                ) : null}
                {previousConversationError ? (
                  <span className="turn-conversation-history-error" role="status">
                    {previousConversationError}
                  </span>
                ) : null}
              </div>
            ) : null}
            {displayedTimelineItems.length === 0 && !thinking ? (
              <div className="empty-state turn-empty-state">
                <span>No activity yet</span>
                {/* Adapters emit both the bare "Transcript unavailable" and
                detailed variants ("Transcript unavailable: <reason>"), and
                transcript.error relays arbitrary failure text. Show the
                diagnostic whenever it says more than the picker already
                does, and offer the session picker for every
                transcript-unavailable flavor — an exact-string match here
                used to swallow the detailed ones and misleadingly render
                "Send a message to continue" over a broken transcript. */}
                {notice && notice !== "Transcript unavailable" ? (
                  <span className="turn-empty-notice">{notice}</span>
                ) : null}
                {notice?.startsWith("Transcript unavailable") && onSelectTranscript ? (
                  <TranscriptPickerLink
                    options={transcriptOptions}
                    activePath={transcriptPath}
                    onSelect={onSelectTranscript}
                  />
                ) : notice ? null : (
                  <span className="turn-empty-notice">Send a message to continue</span>
                )}
                {!notice && !readerMode && onInsertPrompt ? (
                  <EmptyPromptCards
                    onInsert={onInsertPrompt}
                    promptLibraryAgentId={savePromptAgentId}
                  />
                ) : null}
              </div>
            ) : (
              <TranscriptTimeline
                key={binding}
                controller={useWindow ? windowController : undefined}
                saved={saved?.transcriptPath === undefined || saved.transcriptPath === transcriptPath
                  ? saved : undefined}
                {...actions}
                agentId={agentId}
                assistantLabel={assistantLabel}
                savePromptAgentId={savePromptAgentId}
                items={readerMode ? displayedTimelineItems : currentTimelineItems}
                sourceItems={readerMode ? currentTimelineItems : undefined}
                history={historyTimelineSections}
                readerMode={readerMode}
                showAssistantTimestamps={showAssistantTimestamps}
                thinking={thinking}
                stickyUserKey={stickyUserKey}
                stickyUserStuck={stickyUserStuck}
                titleGenerationEnabled={Boolean(onRegenerateTitleFromUserMessage)}
                titleGenerationBusy={titleGenerationBusy}
                focusAssistantTurn={
                  assistantTurnFocusEnabled && onFocusAssistantTurn ? focusAssistantTurn : undefined
                }
                rootSideBranchesByTurnKey={rootSideBranchesByTurnKey}
                sideBranchStreamingIds={sideBranchStreamingIds}
                activeSideBranchId={activeSideBranchId}
              />
            )}
            {!readerMode && conversationHistory.length > 0 && currentTimelineItems.length === 0 ? (
              <>
                <div className="turn-conversation-divider" role="separator">
                  <span>Current conversation</span>
                </div>
                <div className="turn-conversation-current-empty">No activity yet</div>
              </>
            ) : null}
          </PreserveHistoryPosition>
          {!readerMode && thinking ? (
            <div className="turn-thinking" aria-live="polite">
              <span className="turn-thinking-dot" aria-hidden="true" />
              <span className="turn-thinking-label">{thinkingLabel}</span>
            </div>
          ) : null}
          <div
            className="turn-timeline-tail-space"
            style={tailReserveHeight > 0 ? { height: tailReserveHeight } : undefined}
            aria-hidden="true"
          >
            <div ref={bottomSentinelRef} className="turn-timeline-sentinel" />
          </div>
        </div>
      </TranscriptLinkActionsProvider>
      {!readerMode ? (
        <button
          type="button"
          className={`turn-jump-to-latest${jumpToLatestVisible ? " is-visible" : ""}`}
          style={{ bottom: jumpToLatestBottom }}
          aria-hidden={!jumpToLatestVisible}
          tabIndex={jumpToLatestVisible ? 0 : -1}
          onClick={(event) => {
            // Once the pill slips away at the bottom, leaving focus on it would
            // strand keyboard users on an invisible control.
            event.currentTarget.blur();
            jumpToLatest();
          }}
        >
          <ArrowDown size={12} aria-hidden="true" />
          Jump to latest
        </button>
      ) : null}
      {!readerMode && input ? (
        <div
          className={`turn-sidebar-input${queueSplit ? " is-split" : ""}`}
          ref={inputWrapRef}
          style={inputStyle}
        >
          <div className="turn-sidebar-input-rail">{input}</div>
        </div>
      ) : null}
      {!readerMode && selectionBranchHint && onOpenSideBranchQuickAsk
        ? createPortal(
            <button
              type="button"
              className="sb-sel-hint"
              style={{ left: selectionBranchHint.x, top: selectionBranchHint.y }}
              onPointerDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={() => {
                const hint = selectionBranchHint;
                setSelectionBranchHint(null);
                window.getSelection()?.removeAllRanges();
                const cards = timelineRef.current?.querySelectorAll<HTMLElement>(
                  ".turn-card[data-message-key]",
                );
                let anchorCard: HTMLElement | null = null;
                if (cards) {
                  for (const card of cards) {
                    if (
                      card.dataset.historical !== "true" &&
                      card.dataset.messageKey === hint.anchorTurnKey
                    ) {
                      anchorCard = card;
                      break;
                    }
                  }
                }
                if (!anchorCard) return;
                const triggerEl =
                  anchorCard.querySelector<HTMLElement>(".turn-message-menu-trigger") ?? anchorCard;
                const index = Number(anchorCard.dataset.turnIndex);
                if (displayedTimelineItems[index]?.key === hint.anchorTurnKey) {
                  actions.quickAsk?.(index, triggerEl, hint.quote);
                }
              }}
            >
              <GitBranch size={12} aria-hidden="true" />
              Branch
            </button>,
            document.body,
          )
        : null}
      {!readerMode ? sideBranchOverlay : null}
    </section>
  );
}
