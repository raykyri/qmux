import { useTranscriptViewport } from "../domains/transcript/useTranscriptViewport";
import { useTranscriptSelection } from "../domains/transcript/useTranscriptSelection";
import { MessageTimelineItemView } from "../domains/transcript/components/MessageRow";
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { ArrowDown, ArrowUpRight, GitBranch, History, LoaderCircle, X } from "lucide-react";
import type { ParentTranscriptTurn, SideBranch } from "../lib/sideBranches";
import type { MessageAnchor, Turn, TranscriptOption } from "../types";
import { IS_MAC } from "../lib/appHelpers";
import { useNativeWebOverlayRegion } from "../hooks/useNativeWebOverlayRegion";
import { nativeResizeHandleProps } from "../lib/nativeTerminalKeyboard";
import { claimNativeTerminalPointerForWebDrag } from "../lib/api";
import { writeClipboardText } from "../lib/clipboard";
import { buildHandoffDocument, type HandoffContext } from "../lib/handoff";
import { transcriptScrollRestoreTop, type TranscriptScrollPosition } from "../lib/transcriptScroll";
import {
  assistantGroupTimestamp,
  assistantRunForItemKey,
  assistantCopyActions,
  buildTimelineItems,
  createTimelineProjection,
  formatAbsoluteMessageTimestamp,
  formatMessageTimestamp,
  hasToolCall,
  messageItemCopyText,
  messageItemIsTaggedInstruction,
  shouldShowAssistantGroupTimestamp,
} from "../lib/turnTimeline";
import type { MessageItem } from "../lib/turnTimeline";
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

const MIN_TRANSCRIPT_SPLIT_HEIGHT = 96;
const MIN_QUEUE_SPLIT_HEIGHT = 120;
const MIN_QUEUE_AREA_HEIGHT = 56;
const QUEUE_SPLIT_RESIZER_HALF_HEIGHT = 5;
const SPLIT_KEYBOARD_STEP = 16;
// A pinned last-user-message taller than this share of the pane would blanket
// the reply scrolling beneath it, so sticking is disabled for tall bubbles.
const STICKY_USER_MAX_HEIGHT_RATIO = 0.4;
interface QueueSplitDrag {
  pointerId: number;
  startY: number;
  startHeight: number;
}

// Stable across app renders. Actions always see the last committed timeline.
function useRowAction<Args extends unknown[], R>(action: (...args: Args) => R) {
  const ref = useRef(action);
  useLayoutEffect(() => {
    ref.current = action;
  });
  return useCallback((...args: Args) => ref.current(...args), []);
}

const EMPTY_HISTORY: ConversationHistorySegment[] = [];

export default function TurnOverlay({
  turns,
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
    Boolean(onOpenSideBranchQuickAsk),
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
  const readerScrollRestoreRef = useRef<TranscriptScrollPosition | null>(null);
  const readerModeWasActiveRef = useRef(false);
  const onFocusAssistantTurnRef = useRef(onFocusAssistantTurn);
  onFocusAssistantTurnRef.current = onFocusAssistantTurn;
  // Zero-height marker after the last timeline row; see the observer effect below.
  const bottomSentinelRef = useRef<HTMLDivElement | null>(null);
  const regenerateTitleFromUserMessageRef = useRef(onRegenerateTitleFromUserMessage);
  regenerateTitleFromUserMessageRef.current = onRegenerateTitleFromUserMessage;
  const titleGenerationEnabled = Boolean(onRegenerateTitleFromUserMessage);
  const handleRegenerateTitleFromUserMessage = useCallback((message: string) => {
    regenerateTitleFromUserMessageRef.current?.(message);
  }, []);
  // Relative footer labels ("just now" / "N min ago") drift; a coarse tick
  // keeps them honest without re-parsing markdown. Message bodies live in a
  // memoized child, so this only refreshes the timestamps.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!showAssistantTimestamps) {
      return;
    }
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, [showAssistantTimestamps]);

  const queueSplitDragRef = useRef<QueueSplitDrag | null>(null);
  const queueSplitPointerReleaseRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!queueSplit) {
      queueSplitDragRef.current = null;
      queueSplitPointerReleaseRef.current?.();
      queueSplitPointerReleaseRef.current = null;
    }
  }, [queueSplit]);
  useEffect(
    () => () => {
      queueSplitPointerReleaseRef.current?.();
      queueSplitPointerReleaseRef.current = null;
    },
    [],
  );
  const [composerHeight, setComposerHeight] = useState(0);
  const [composerBaseHeight, setComposerBaseHeight] = useState(0);
  const splitBounds = () => {
    const sidebar = sidebarRef.current;
    const timeline = timelineRef.current;
    const totalHeight = Math.max(0, (sidebar?.clientHeight ?? 0) - (timeline?.offsetTop ?? 0));
    const composerMinHeight = Math.ceil(composerBaseHeight || 0);
    const min = Math.max(MIN_QUEUE_SPLIT_HEIGHT, composerMinHeight + MIN_QUEUE_AREA_HEIGHT);
    const max = Math.max(min, totalHeight - MIN_TRANSCRIPT_SPLIT_HEIGHT);
    return { min, max };
  };

  const clampQueueSplitHeight = (height: number) => {
    const { min, max } = splitBounds();
    return Math.max(min, Math.min(max, Math.round(height)));
  };

  const defaultQueueSplitHeight = () => {
    const sidebar = sidebarRef.current;
    const timeline = timelineRef.current;
    const totalHeight = Math.max(0, (sidebar?.clientHeight ?? 0) - (timeline?.offsetTop ?? 0));
    const preferred = totalHeight > 0 ? Math.round(totalHeight * 0.38) : 320;
    return clampQueueSplitHeight(Math.max(preferred, composerBaseHeight + 180));
  };

  const effectiveQueueSplitHeight = queueSplit
    ? clampQueueSplitHeight(queueSplitHeight ?? defaultQueueSplitHeight())
    : 0;

  const startQueueSplitResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!queueSplit) {
      return;
    }
    event.preventDefault();
    queueSplitPointerReleaseRef.current?.();
    event.currentTarget.setPointerCapture(event.pointerId);
    queueSplitPointerReleaseRef.current = claimNativeTerminalPointerForWebDrag();
    queueSplitDragRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: effectiveQueueSplitHeight,
    };
  };

  const moveQueueSplitResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = queueSplitDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const nextHeight = drag.startHeight + (drag.startY - event.clientY);
    onQueueSplitHeightChange?.(clampQueueSplitHeight(nextHeight));
  };

  const endQueueSplitResize = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = queueSplitDragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    queueSplitDragRef.current = null;
    queueSplitPointerReleaseRef.current?.();
    queueSplitPointerReleaseRef.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  const resizeQueueSplitWithKeyboard = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!queueSplit || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) {
      return;
    }
    event.preventDefault();
    const delta = event.key === "ArrowUp" ? SPLIT_KEYBOARD_STEP : -SPLIT_KEYBOARD_STEP;
    onQueueSplitHeightChange?.(clampQueueSplitHeight(effectiveQueueSplitHeight + delta));
  };

  const {
    jumpToLatestVisible,
    jumpToLatest,
    currentTimelineScrollPosition,
    handleTimelineScroll,
    handleTimelineWheel,
    handleTimelineKeyDown,
    handleTimelinePointerDown,
    handleTimelinePointerMove,
    handleTimelinePointerEnd,
    jumpingToLatestRef,
    setJumpToLatestVisible,
    stickToBottomRef,
    historyPrependSnapshotRef,
  } = useTranscriptViewport({
    agentId,
    getTranscriptScroll,
    saveTranscriptScroll,
    registerScrollCapture,
    readerModeRequested,
    timelineRef,
    bottomSentinelRef,
    conversationHistory,
    reduceMotion,
    composerHeight,
    effectiveQueueSplitHeight,
    queueSplit,
    thinking,
    turns,
    readerModeWasActiveRef,
    scheduleStickyUserStuckUpdate: () => scheduleStickyUserStuckUpdate(),
  });

  // The composer normally floats over the transcript, so reserve scroll room
  // beneath the last message equal to the live input height. In split mode, also
  // measure the composer-only portion so the divider cannot be dragged down over it.
  useLayoutEffect(() => {
    const element = inputWrapRef.current;
    if (!element) {
      setComposerHeight(0);
      setComposerBaseHeight(0);
      return;
    }
    const measure = () => {
      setComposerHeight(element.offsetHeight);
      const composer = element.querySelector(".native-input-composer") as HTMLElement | null;
      const styles = window.getComputedStyle(element);
      const paddingY =
        Number.parseFloat(styles.paddingTop || "0") +
        Number.parseFloat(styles.paddingBottom || "0");
      setComposerBaseHeight((composer?.offsetHeight ?? 0) + paddingY);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    const composer = element.querySelector(".native-input-composer");
    if (composer) {
      observer.observe(composer);
    }
    return () => observer.disconnect();
  }, [agentId, Boolean(input)]);

  const queueSplitHeightRef = useRef(queueSplitHeight);
  queueSplitHeightRef.current = queueSplitHeight;
  const onQueueSplitHeightChangeRef = useRef(onQueueSplitHeightChange);
  onQueueSplitHeightChangeRef.current = onQueueSplitHeightChange;
  useLayoutEffect(() => {
    if (!queueSplit || !onQueueSplitHeightChange) {
      return;
    }
    const clamped = clampQueueSplitHeight(queueSplitHeight ?? defaultQueueSplitHeight());
    if (queueSplitHeight !== clamped) {
      onQueueSplitHeightChange(clamped);
    }
    // The clamp intentionally depends on live measurements read from refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queueSplit, queueSplitHeight, composerBaseHeight, agentId, Boolean(input)]);
  // Re-clamp when the pane itself resizes. Split off from the effect above and
  // reading the live height through a ref, so a divider drag (which changes
  // queueSplitHeight on every pointermove) doesn't tear down and recreate the
  // ResizeObserver once per frame.
  useLayoutEffect(() => {
    if (!queueSplit || !onQueueSplitHeightChange) {
      return;
    }
    const sidebar = sidebarRef.current;
    if (!sidebar) {
      return;
    }
    const observer = new ResizeObserver(() => {
      const current = queueSplitHeightRef.current;
      const next = clampQueueSplitHeight(current ?? defaultQueueSplitHeight());
      if (next !== current) {
        onQueueSplitHeightChangeRef.current?.(next);
      }
    });
    observer.observe(sidebar);
    return () => observer.disconnect();
    // The clamp intentionally depends on live measurements read from refs.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queueSplit, composerBaseHeight, agentId, Boolean(input)]);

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
    () => [...historyTimelineSections.flatMap((section) => section.items), ...currentTimelineItems],
    [currentTimelineItems, historyTimelineSections],
  );
  const timelineSectionPositionByItemKey = useMemo(() => {
    const positions = new Map<string, { items: MessageItem[]; index: number }>();
    for (const items of [
      ...historyTimelineSections.map((section) => section.items),
      currentTimelineItems,
    ]) {
      items.forEach((item, index) => positions.set(item.key, { items, index }));
    }
    return positions;
  }, [currentTimelineItems, historyTimelineSections]);
  const historyItemKeys = useMemo(
    () =>
      new Set(historyTimelineSections.flatMap((section) => section.items.map((item) => item.key))),
    [historyTimelineSections],
  );
  const sectionLabelsByFirstItemKey = useMemo(() => {
    const labels = new Map<string, string>();
    for (const section of historyTimelineSections) {
      const first = section.items[0];
      if (first) {
        labels.set(first.key, "Previous conversation");
      }
    }
    if (historyTimelineSections.length > 0 && currentTimelineItems[0]) {
      labels.set(currentTimelineItems[0].key, "Current conversation");
    }
    return labels;
  }, [currentTimelineItems, historyTimelineSections]);
  const currentFirstItemKey = currentTimelineItems[0]?.key ?? null;
  const focusedAssistantItems = useMemo(
    () =>
      focusedAssistantTurnKey
        ? assistantRunForItemKey(currentTimelineItems, focusedAssistantTurnKey)
        : [],
    [currentTimelineItems, focusedAssistantTurnKey],
  );
  const readerMode = readerModeRequested && focusedAssistantItems.length > 0;
  const queueSplitRegionRef = useNativeWebOverlayRegion<HTMLDivElement>(
    IS_MAC && queueSplit && !readerMode,
    effectiveQueueSplitHeight,
  );
  const displayedTimelineItems = readerMode ? focusedAssistantItems : timelineItems;
  const hasTimelineContent = readerMode
    ? displayedTimelineItems.length > 0
    : timelineItems.length > 0 || thinking;

  // Stable so memoized message rows can offer "Open turn in new window" without
  // re-rendering the timeline every time App passes a new focus callback.
  const focusAssistantTurn = useCallback((itemKey: string) => {
    const timeline = timelineRef.current;
    if (timeline) {
      readerScrollRestoreRef.current = currentTimelineScrollPosition(timeline);
    }
    onFocusAssistantTurnRef.current?.(itemKey);
  }, []);

  useLayoutEffect(() => {
    if (readerMode) {
      readerModeWasActiveRef.current = true;
      jumpingToLatestRef.current = false;
      setJumpToLatestVisible(false);
      timelineRef.current?.scrollTo({ top: 0 });
      if (readerCloseRef.current) {
        readerCloseRef.current.focus();
      } else {
        sidebarRef.current?.focus();
      }
      return;
    }
    if (readerModeWasActiveRef.current) {
      readerModeWasActiveRef.current = false;
      const saved = readerScrollRestoreRef.current;
      readerScrollRestoreRef.current = null;
      const timeline = timelineRef.current;
      if (timeline && saved) {
        stickToBottomRef.current = saved.stuck;
        timeline.scrollTop = transcriptScrollRestoreTop(saved, timeline.scrollHeight);
        handleTimelineScroll();
      }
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
    if (readerModeRequested && focusedAssistantItems.length === 0) {
      onFocusAssistantTurn?.(null);
    }
  }, [focusedAssistantItems.length, onFocusAssistantTurn, readerModeRequested]);

  // Loading a history snapshot prepends DOM above the reader. Offset scrollTop by the
  // new height so the current conversation stays under the reader's eyes.
  useLayoutEffect(() => {
    const snapshot = historyPrependSnapshotRef.current;
    const timeline = timelineRef.current;
    if (!snapshot || !timeline) {
      return;
    }
    historyPrependSnapshotRef.current = null;
    timeline.scrollTop = snapshot.top + (timeline.scrollHeight - snapshot.height);
  }, [conversationHistory.length]);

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
  const splitBoundsNow = queueSplit ? splitBounds() : null;
  const assistantRunCopyText = useMemo(() => {
    const copyText = new Map<string, () => string>();
    for (const items of [
      ...historyTimelineSections.map((section) => section.items),
      currentTimelineItems,
    ]) {
      for (const [key, text] of assistantCopyActions(items)) {
        copyText.set(key, text);
      }
    }
    return copyText;
  }, [currentTimelineItems, historyTimelineSections]);

  const copyAssistant = useRowAction((key: string) => assistantRunCopyText.get(key)?.() ?? "");
  const fork = useRowAction((anchor: MessageAnchor) => onForkFromMessage?.(anchor));
  const openBranch = useRowAction((id: string) => onOpenSideBranch?.(id));
  const quickAsk = useRowAction((index: number, triggerEl: HTMLElement) => {
    let anchorIndex = index;
    if (displayedTimelineItems[index]?.role === "assistant") {
      while (
        displayedTimelineItems[anchorIndex + 1]?.role === "assistant" &&
        !sectionLabelsByFirstItemKey.has(displayedTimelineItems[anchorIndex + 1].key)
      ) {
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
      triggerEl,
    });
  });

  // "Copy handoff" reads live transcript state through a ref so its callback
  // identity never changes: it is passed to every memoized message row, and a
  // fresh function per render would re-render the whole timeline on every
  // streamed event.
  const handoffSourceRef = useRef({
    turns,
    assistantLabel,
    handoffContext,
    timelineItems: currentTimelineItems,
  });
  handoffSourceRef.current = {
    turns,
    assistantLabel,
    handoffContext,
    timelineItems: currentTimelineItems,
  };
  const copyHandoff = useCallback(async (anchorKey: string) => {
    const source = handoffSourceRef.current;
    // Rebuild with activity detail forced on: the file paths a handoff needs
    // are in the tool calls, which the pane itself may be configured to hide.
    // Message keys are stable across that flag, but the detail-on fold can
    // split a merged card, so fall back to the pane's own items if the anchor
    // is missing rather than copying the wrong slice.
    const handoffText =
      buildHandoffDocument({
        items: buildTimelineItems(source.turns, true),
        anchorKey,
        assistantLabel: source.assistantLabel,
        context: source.handoffContext,
      }) ??
      buildHandoffDocument({
        items: source.timelineItems,
        anchorKey,
        assistantLabel: source.assistantLabel,
        context: source.handoffContext,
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
  }, []);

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
  }, [stickyUserKey, agentId, queueSplit]);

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
        resetKey={agentId}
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
          {!readerMode &&
          (hasPreviousConversation || previousConversationLoading || previousConversationError) ? (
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
            displayedTimelineItems.map((item, index) => {
              const historical = historyItemKeys.has(item.key);
              const sectionLabel = sectionLabelsByFirstItemKey.get(item.key);
              const sectionPosition = timelineSectionPositionByItemKey.get(item.key);
              // A continued agent turn — agent text, then a tool-call group, then
              // more agent text — is still the same speaker, so drop the repeated
              // name on the continuation. (Consecutive agent messages only stay
              // separate when activities sit between them; see buildTimelineItems.)
              const previous = sectionPosition?.items[sectionPosition.index - 1];
              const next = sectionPosition?.items[sectionPosition.index + 1];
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
                  ? assistantGroupTimestamp(
                      sectionPosition?.items ?? displayedTimelineItems,
                      sectionPosition?.index ?? index,
                    )
                  : null;
              const showGroupTimestamp =
                groupTimestamp !== null &&
                shouldShowAssistantGroupTimestamp(groupTimestamp, {
                  atTranscriptTail: next === undefined,
                  // A focused historical response is its temporary visual tail,
                  // but a newer live response elsewhere must not suppress its
                  // timestamp as though this were the real working tail.
                  working: readerMode ? false : thinking,
                  now,
                });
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
                  {sectionLabel ? (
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
                    onForkFromMessage={
                      historical || item.key === currentFirstItemKey
                        ? undefined
                        : onForkFromMessage && fork
                    }
                    onCopyHandoff={historical ? undefined : copyHandoff}
                    // Same action as the timestamp arrow, from the answer header.
                    // Stays available when the clock footer is hidden.
                    onFocusAssistantTurn={
                      item.role === "assistant" &&
                      assistantTurnFocusEnabled &&
                      !historical &&
                      !readerMode
                        ? focusAssistantTurn
                        : undefined
                    }
                    sideBranches={
                      historical || readerMode ? undefined : rootSideBranchesByTurnKey.get(item.key)
                    }
                    turnIndex={index}
                    sideBranchStreamingIds={
                      rootSideBranchesByTurnKey.has(item.key) ? sideBranchStreamingIds : undefined
                    }
                    activeSideBranchId={
                      rootSideBranchesByTurnKey.has(item.key) ? activeSideBranchId : null
                    }
                    onOpenSideBranchQuickAsk={
                      !historical && !readerMode && onOpenSideBranchQuickAsk ? quickAsk : undefined
                    }
                    onOpenSideBranch={onOpenSideBranch && openBranch}
                  />
                  {showGroupTimestamp ? (
                    <div className="turn-assistant-timestamp">
                      <time
                        dateTime={new Date(groupTimestamp).toISOString()}
                        title={formatAbsoluteMessageTimestamp(groupTimestamp)}
                      >
                        {formatMessageTimestamp(groupTimestamp, now)}
                      </time>
                      {assistantTurnFocusEnabled &&
                      !historical &&
                      !readerMode &&
                      onFocusAssistantTurn ? (
                        <button
                          type="button"
                          className="turn-assistant-focus-button"
                          title="Open this assistant turn in a window"
                          aria-label="Open this assistant turn in a window"
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            event.stopPropagation();
                            focusAssistantTurn(item.key);
                          }}
                        >
                          <ArrowUpRight size={13} aria-hidden="true" />
                        </button>
                      ) : null}
                    </div>
                  ) : null}
                </Fragment>
              );
            })
          )}
          {!readerMode && conversationHistory.length > 0 && currentTimelineItems.length === 0 ? (
            <>
              <div className="turn-conversation-divider" role="separator">
                <span>Current conversation</span>
              </div>
              <div className="turn-conversation-current-empty">No activity yet</div>
            </>
          ) : null}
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
                    if (card.dataset.messageKey === hint.anchorTurnKey) {
                      anchorCard = card;
                      break;
                    }
                  }
                }
                const triggerEl =
                  anchorCard?.querySelector<HTMLElement>(".turn-message-menu-trigger") ??
                  anchorCard ??
                  timelineRef.current;
                if (!triggerEl) return;
                const parentTurns: ParentTranscriptTurn[] = [];
                for (let i = 0; i <= hint.anchorTurnIndex; i += 1) {
                  const entry = displayedTimelineItems[i];
                  if (!entry) continue;
                  const text = (messageItemCopyText(entry) ?? "").trim();
                  if (!text) continue;
                  parentTurns.push({
                    role: entry.role === "assistant" ? "assistant" : "user",
                    text,
                  });
                }
                onOpenSideBranchQuickAsk({
                  anchorTurnKey: hint.anchorTurnKey,
                  anchorTurnIndex: hint.anchorTurnIndex,
                  quote: hint.quote,
                  parentTurns,
                  triggerEl,
                });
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
