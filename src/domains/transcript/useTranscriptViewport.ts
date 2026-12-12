import type { WindowController, WindowGeometry } from "./components/TimelineWindow";
import { followsLatest, transitionViewport, type ViewportMode } from "./model/viewport";
import { useCommittedCallback } from "../../hooks/useCommittedCallback";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { isEditableTarget } from "../../lib/appHelpers";
import {
  captureTranscriptScrollPosition,
  transcriptUserMessageIndex,
  shouldPersistTranscriptScroll,
  transcriptPointerDownSignalsScrollIntent,
  transcriptRestoreHasSettled,
  transcriptScrollKeySignalsIntent,
  transcriptScrollRestoreTop,
  type TranscriptScrollPosition,
} from "../../lib/transcriptScroll";

import type { RefObject } from "react";
import type { TurnOverlayProps } from "../../components/TurnOverlay";

// How close to the bottom (in px) the user must be for new turns or a growing
// composer to keep the transcript pinned to the bottom.
const STICK_TO_BOTTOM_THRESHOLD = 100;
// WebKit can deliver a focus-driven scroll well after the tab's React commit.
// Keep restores authoritative across that first-responder/layout settling
// window, while still bounding the transaction if content keeps animating.
const TRANSCRIPT_RESTORE_MIN_SETTLE_MS = 120;
const TRANSCRIPT_RESTORE_MAX_SETTLE_MS = 400;
const TRANSCRIPT_RESTORE_STABLE_FRAMES = 2;
const TRANSCRIPT_RESTORE_TOP_EPSILON = 1;
// Wheel/key scroll events can arrive after the input event that caused them.
// Pointer moves refresh this window during a scrollbar or touch drag.
const TRANSCRIPT_USER_SCROLL_INTENT_MS = 800;

export function useTranscriptViewport({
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

  scheduleStickyUserStuckUpdate,
}: Pick<
  TurnOverlayProps,
  | "agentId"
  | "transcriptPath"
  | "historyPending"
  | "getTranscriptScroll"
  | "saveTranscriptScroll"
  | "registerScrollCapture"
  | "reduceMotion"
  | "queueSplit"
  | "thinking"
  | "focusedAssistantTurnKey"
  | "onFocusAssistantTurn"
  | "turns"
> & {
  readerModeRequested: boolean;
  readerMode: boolean;
  timelineRef: RefObject<HTMLDivElement | null>;
  bottomSentinelRef: RefObject<HTMLDivElement | null>;

  composerHeight: number;
  effectiveQueueSplitHeight: number;
  scheduleStickyUserStuckUpdate: () => void;
}) {
  const mode = useRef<ViewportMode>("following");
  const readerScroll = useRef<{ agentId?: string; position: TranscriptScrollPosition } | null>(
    null,
  );
  const readerActive = useRef(false);
  const [jumpToLatestVisible, setJumpToLatestVisible] = useState(false);
  const userScrollIntentUntilRef = useRef(0);
  const pointerScrollIntentRef = useRef(false);
  const lastFollowTop = useRef(0);
  const geometry = useRef<WindowGeometry | null>(null);
  const readSaved = useCommittedCallback((id: string) => {
    const saved = getTranscriptScroll?.(id);
    return saved?.transcriptPath === undefined || saved.transcriptPath === transcriptPath
      ? saved
      : undefined;
  });
  const restoreTarget = useRef<TranscriptScrollPosition | undefined>(undefined);

  function restoreTop(saved: TranscriptScrollPosition | null | undefined, timeline: HTMLElement) {
    const window = geometry.current;
    if (window && saved?.anchor && !saved.atEnd) {
      return window.origin + window.layout.resolve(saved.anchor);
    }
    return transcriptScrollRestoreTop(saved, timeline.scrollHeight);
  }

  // Both measurements and structural edits can move the same logical row.
  // There is just one scroll correction per geometry change, even on prepend.
  const prepareSearch = useCommittedCallback(
    (...args: Parameters<WindowGeometry["prepareSearch"]>) =>
      geometry.current?.prepareSearch(...args),
  );
  const windowController: WindowController = {
    geometry,
    correct(timeline, top, atEnd) {
      if (mode.current === "restoring") {
        timeline.scrollTop = restoreTop(restoreTarget.current, timeline);
      } else if (atEnd && followsLatest(mode.current)) {
        timeline.scrollTop = timeline.scrollHeight;
        lastFollowTop.current = timeline.scrollTop;
      } else if (Math.abs(timeline.scrollTop - top) > 0.5) {
        timeline.scrollTop = top;
      }
    },
  };

  // A prepend can commit before WebKit has settled. Subsequent restore
  // frames must use the same coordinates as the newly anchored row.
  const onHistoryPrepend = (height: number) => {
    const saved = restoreTarget.current;
    if (mode.current === "restoring" && saved && !saved.atEnd) {
      restoreTarget.current = { ...saved, scrollTop: saved.scrollTop + height };
    }
  };

  const scrollToBottom = () => {
    const timeline = timelineRef.current;
    if (timeline) {
      // WebKit can dispatch a sentinel/resize callback before the scroll
      // event for a wheel gesture. Require actual upward movement, since
      // newly appended content alone can open a large gap below the reader.
      if (
        (pointerScrollIntentRef.current || performance.now() <= userScrollIntentUntilRef.current) &&
        timeline.scrollTop < lastFollowTop.current - TRANSCRIPT_RESTORE_TOP_EPSILON &&
        timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight >
          STICK_TO_BOTTOM_THRESHOLD
      ) {
        mode.current = transitionViewport(mode.current, {
          type: "scroll",
          nearEnd: false,
          user: true,
        });
        setJumpToLatestVisible(true);
        return;
      }
      timeline.scrollTop = timeline.scrollHeight;
      lastFollowTop.current = timeline.scrollTop;
    }
  };

  const currentTimelineScrollPosition = (timeline: HTMLDivElement): TranscriptScrollPosition => {
    const position = captureTranscriptScrollPosition(
      timeline,
      mode.current === "jumping",
      STICK_TO_BOTTOM_THRESHOLD,
    );
    const window = geometry.current;
    return {
      ...position,
      transcriptPath,
      anchor: window?.layout.anchor(timeline.scrollTop - window.origin),
    };
  };

  const handleTimelineScroll = () => {
    const timeline = timelineRef.current;
    if (!timeline || readerModeRequested || readerActive.current) {
      return;
    }
    const now = performance.now();
    const pointerIntent = pointerScrollIntentRef.current;
    if (pointerIntent) {
      // The scroll confirms that the pending scrollbar/touch/selection drag
      // really moved the viewport. Preserve a short tail for momentum events
      // that can arrive after pointerup.
      userScrollIntentUntilRef.current = now + TRANSCRIPT_USER_SCROLL_INTENT_MS;
    }
    const userScrollIntent = pointerIntent || now <= userScrollIntentUntilRef.current;
    if (mode.current === "restoring" && !userScrollIntent) return;
    const nearEnd =
      timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <=
      STICK_TO_BOTTOM_THRESHOLD;
    mode.current = transitionViewport(mode.current, {
      type: "scroll",
      nearEnd,
      user: userScrollIntent,
    });
    if (nearEnd) lastFollowTop.current = timeline.scrollTop;
    const position = currentTimelineScrollPosition(timeline);
    setJumpToLatestVisible(!followsLatest(mode.current));
    // WebKit reports focus clamps and our own scrollTop assignments through the
    // same event as a wheel/scrollbar gesture. Only user-intent-backed events
    // may replace the durable per-agent snapshot; tab selection also performs
    // an explicit synchronous capture before React touches this DOM.
    if (agentId && shouldPersistTranscriptScroll(mode.current === "restoring", userScrollIntent)) {
      saveTranscriptScroll?.(agentId, position);
    }
    scheduleStickyUserStuckUpdate();
  };

  // Give App a last-chance synchronous capture for tab switches. The ordinary
  // onScroll path normally has the same value, but WebKit may clamp/reflow an
  // expanded pane during the tab commit without delivering a final usable
  // event. Registering before the switch avoids reading the shared timeline
  // after React has reconciled it with the incoming transcript.
  useLayoutEffect(() => {
    if (!agentId || !registerScrollCapture || readerModeRequested) {
      return;
    }
    return registerScrollCapture(() => {
      // An empty or capped loading view cannot replace the saved position.
      if (mode.current === "restoring" && historyPending) return;
      const timeline = timelineRef.current;
      if (timeline) {
        saveTranscriptScroll?.(agentId, currentTimelineScrollPosition(timeline));
      }
    });
  }, [
    agentId,
    transcriptPath,
    historyPending,
    readerModeRequested,
    registerScrollCapture,
    saveTranscriptScroll,
  ]);

  const jumpToLatest = () => {
    const timeline = timelineRef.current;
    if (!timeline) {
      return;
    }
    // Treat the click as an explicit return to live output immediately. The
    // intent stays armed through intermediate smooth-scroll events so a growing
    // transcript still lands at its current physical end.
    mode.current = transitionViewport(mode.current, { type: "jump" });
    userScrollIntentUntilRef.current = 0;
    pointerScrollIntentRef.current = false;
    setJumpToLatestVisible(false);
    timeline.scrollTo({
      top: timeline.scrollHeight,
      behavior:
        reduceMotion || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
          ? "auto"
          : "smooth",
    });
  };

  const cancelJumpToLatest = () => {
    if (mode.current !== "jumping") {
      return;
    }
    mode.current = transitionViewport(mode.current, { type: "gesture" });
    handleTimelineScroll();
  };

  const noteTimelineUserScrollIntent = () => {
    userScrollIntentUntilRef.current = performance.now() + TRANSCRIPT_USER_SCROLL_INTENT_MS;
    mode.current = transitionViewport(mode.current, { type: "gesture" });
  };

  const userMessageCursorRef = useRef<{ agentId: string | undefined; key: string } | null>(null);

  const handleTimelinePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    userMessageCursorRef.current = null;
    const timeline = event.currentTarget;
    const control =
      event.target instanceof Element
        ? event.target.closest("input, textarea, select, button, a, [contenteditable], [tabindex]")
        : null;
    if (event.button === 0 && (!control || control === timeline)) {
      timeline.focus({ preventScroll: true });
    }
    const rect = timeline.getBoundingClientRect();
    pointerScrollIntentRef.current = transcriptPointerDownSignalsScrollIntent(
      event.pointerType,
      event.clientX,
      rect.right,
      timeline.offsetWidth - timeline.clientWidth,
    );
    cancelJumpToLatest();
  };

  const handleTimelinePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.buttons !== 0) {
      // A drag inside the content can autoscroll a text selection even when it
      // did not begin on the scrollbar gutter.
      pointerScrollIntentRef.current = true;
    }
  };

  const handleTimelinePointerEnd = () => {
    pointerScrollIntentRef.current = false;
  };

  const handleTimelineWheel = () => {
    userMessageCursorRef.current = null;
    noteTimelineUserScrollIntent();
    cancelJumpToLatest();
  };

  const navigateUserMessage = (direction: -1 | 1) => {
    const timeline = timelineRef.current;
    if (!timeline) return;
    const window = geometry.current;
    if (window) {
      const { layout, origin } = window;
      const { users } = layout;
      if (!users.length) return;
      const cursor = userMessageCursorRef.current;
      const current =
        cursor?.agentId === agentId && cursor
          ? users.indexOf(layout.byKey.get(cursor.key) ?? -1)
          : -1;
      if (direction === 1 && current === users.length - 1) {
        jumpToLatest();
        return;
      }
      noteTimelineUserScrollIntent();
      const index = transcriptUserMessageIndex(
        layout.userTops,
        timeline.scrollTop - origin,
        current,
        direction,
      );
      userMessageCursorRef.current = { agentId, key: layout.rows[users[index]].key };
      timeline.scrollTop = layout.userTops[index] + origin;
      handleTimelineScroll();
      return;
    }
    const cards = Array.from(timeline.querySelectorAll<HTMLElement>(".turn-card.role-user"));
    if (cards.length === 0) return;
    noteTimelineUserScrollIntent();
    cancelJumpToLatest();
    const cursor = userMessageCursorRef.current;
    const current =
      cursor?.agentId === agentId
        ? cards.findIndex((card) => card.dataset.messageKey === cursor?.key)
        : -1;
    // The next stop after the final user message is the transcript's physical
    // end. Both the chevron button and the plain Right Arrow key use this path.
    if (direction === 1 && current === cards.length - 1) {
      jumpToLatest();
      return;
    }
    // Measure normal-flow positions, including the currently sticky user card.
    const sticky = timeline.classList.contains("has-sticky-user");
    timeline.classList.remove("has-sticky-user");
    const top = timeline.getBoundingClientRect().top;
    const padding = Number.parseFloat(getComputedStyle(timeline).paddingTop) || 0;
    const positions = cards.map(
      (card) => card.getBoundingClientRect().top - top + timeline.scrollTop - padding,
    );
    if (sticky) timeline.classList.add("has-sticky-user");
    const index = transcriptUserMessageIndex(positions, timeline.scrollTop, current, direction);
    userMessageCursorRef.current = { agentId, key: cards[index].dataset.messageKey! };
    timeline.scrollTo({ top: Math.max(0, positions[index]), behavior: "instant" });
    handleTimelineScroll();
  };

  const handleTimelineKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (
      (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey &&
      !event.nativeEvent.isComposing &&
      !isEditableTarget(event.target) &&
      !(
        event.target instanceof Element &&
        event.target.closest('[role="slider"], [role="separator"], [role="menu"], [role="tablist"]')
      )
    ) {
      event.preventDefault();
      event.stopPropagation();
      navigateUserMessage(event.key === "ArrowLeft" ? -1 : 1);
      return;
    }
    if (transcriptScrollKeySignalsIntent(event.key)) {
      userMessageCursorRef.current = null;
      noteTimelineUserScrollIntent();
    }
    cancelJumpToLatest();
  };

  // When a different transcript loads (or this pane remounts after switching
  // away to Home/Research), restore that agent's remembered scroll position.
  // Absent one — or if the view was physically at the end when it was saved —
  // start at the latest turn. Every other offset is restored verbatim, even if
  // it was inside the wider live-follow threshold. That distinction matters
  // when the latest user card is sticky: it can be pinned while the viewport is
  // near the tail, but tabbing must not turn "near" into "at the end".
  // useLayoutEffect runs before paint, so the pane never flashes at the wrong
  // spot first. A generation-scoped rAF transaction then keeps reasserting the
  // target until focus and layout have remained stable: WebKit can clamp the
  // shared scroller after the first frame when first responder moves between
  // the right pane and Ghostty.
  //
  // A user gesture, reader entry or explicit jump takes ownership immediately.
  useLayoutEffect(() => {
    if (readerMode) return;
    if (readerActive.current && readerScroll.current?.agentId === agentId && readerScroll.current)
      return;
    userMessageCursorRef.current = null;
    restoreTarget.current = agentId ? readSaved(agentId) : undefined;
    mode.current = transitionViewport(mode.current, { type: "restore" });
    lastFollowTop.current = 0;
    userScrollIntentUntilRef.current = 0;
    pointerScrollIntentRef.current = false;
    setJumpToLatestVisible(false);
  }, [agentId, transcriptPath, readerMode, readSaved]);

  // Start the bounded layout-settling window only once the history is
  // available. A gesture while waiting cancels this restore permanently.
  useLayoutEffect(() => {
    if (readerMode || mode.current !== "restoring") return;
    const saved = restoreTarget.current;

    let frame: number | null = null;
    let lastRestoredTop: number | null = null;
    let lastGeometry = "";
    let stableFrames = 0;
    const startedAt = performance.now();

    const restore = () => {
      const timeline = timelineRef.current;
      if (!timeline) {
        return;
      }
      const displaced =
        lastRestoredTop !== null &&
        Math.abs(timeline.scrollTop - lastRestoredTop) > TRANSCRIPT_RESTORE_TOP_EPSILON;
      timeline.scrollTop = restoreTop(restoreTarget.current, timeline);
      const restoredTop = timeline.scrollTop;
      const geometry = `${timeline.scrollHeight}:${timeline.clientHeight}:${restoredTop}`;
      stableFrames = !displaced && geometry === lastGeometry ? stableFrames + 1 : 0;
      lastRestoredTop = restoredTop;
      lastGeometry = geometry;
      if (saved && !saved.atEnd) {
        const distanceFromBottom = timeline.scrollHeight - restoredTop - timeline.clientHeight;
        setJumpToLatestVisible(!saved.stuck && distanceFromBottom > STICK_TO_BOTTOM_THRESHOLD);
      }
    };

    const finishRestore = () => {
      mode.current = transitionViewport(mode.current, {
        type: "settled",
        nearEnd: saved?.stuck ?? true,
      });
      // Synchronize live-follow UI, but do not publish: restoration and focus
      // clamps are programmatic. The next tab switch captures the DOM directly,
      // while only a real scroll gesture may replace the stored snapshot.
      handleTimelineScroll();
    };

    const settle = () => {
      frame = null;
      if (mode.current !== "restoring") return;
      restore();
      if (
        transcriptRestoreHasSettled(
          performance.now() - startedAt,
          stableFrames,
          TRANSCRIPT_RESTORE_MIN_SETTLE_MS,
          TRANSCRIPT_RESTORE_MAX_SETTLE_MS,
          TRANSCRIPT_RESTORE_STABLE_FRAMES,
        )
      ) {
        finishRestore();
        return;
      }
      frame = requestAnimationFrame(settle);
    };

    restore();
    if (historyPending && saved && !saved.atEnd) return;
    frame = requestAnimationFrame(settle);
    return () => {
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
    };
  }, [agentId, transcriptPath, readerMode, historyPending]);

  const focusAssistantTurn = useCommittedCallback((itemKey: string) => {
    const timeline = timelineRef.current;
    if (timeline)
      readerScroll.current = { agentId, position: currentTimelineScrollPosition(timeline) };
    onFocusAssistantTurn?.(itemKey);
  });

  useLayoutEffect(() => {
    if (readerMode) {
      readerActive.current = true;
      mode.current = transitionViewport(mode.current, { type: "reader" });
      setJumpToLatestVisible(false);
      timelineRef.current?.scrollTo({ top: 0 });
    } else if (readerActive.current) {
      readerActive.current = false;
      const saved =
        readerScroll.current?.agentId === agentId ? readerScroll.current?.position : null;
      readerScroll.current = null;
      const timeline = timelineRef.current;
      if (timeline && saved) {
        timeline.scrollTop = restoreTop(saved, timeline);
        handleTimelineScroll();
      }
    }
  }, [readerMode, focusedAssistantTurnKey]);

  // Keep pinned to the bottom when new turns arrive or the composer grows (e.g. a
  // queued message), but only while the user is already near the bottom — instant,
  // so reading older turns is never interrupted.
  useLayoutEffect(() => {
    if (followsLatest(mode.current)) {
      scrollToBottom();
    }
  }, [turns, composerHeight, effectiveQueueSplitHeight, queueSplit, thinking]);

  // Re-pin outside React commits too. Content grows asynchronously — diagrams
  // render once their chunk loads, images decode late — and the scroller
  // itself resizes with the window and pane dividers; none of that passes
  // through the layout effects above, so a pinned view drifted off the
  // bottom. The sentinel observer fires whenever the timeline's bottom edge
  // crosses the viewport, but re-pins only when scrollHeight actually changed:
  // plain user scrolling flips the sentinel's visibility too and must never
  // be fought. Growth right after a pointer/key interaction inside the
  // timeline is also left alone — that shape is a disclosure being expanded
  // (a details toggle, a long-message reveal), and yanking to the bottom
  // would pull the view off the content the user just opened. Scroller
  // resizes re-pin on stickiness alone — a resize isn't a scroll gesture, so
  // being pinned beforehand is the only signal that matters. Timeline and
  // sentinel are rendered unconditionally, so the empty deps are safe.
  useEffect(() => {
    const timeline = timelineRef.current;
    const sentinel = bottomSentinelRef.current;
    if (!timeline) {
      return;
    }
    let lastScrollHeight = timeline.scrollHeight;
    let suppressAutoPinUntil = 0;
    const noteUserInteraction = () => {
      suppressAutoPinUntil = performance.now() + 250;
    };
    timeline.addEventListener("pointerdown", noteUserInteraction, true);
    timeline.addEventListener("keydown", noteUserInteraction, true);
    const contentObserver =
      sentinel && typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver(
            () => {
              const grew = timeline.scrollHeight !== lastScrollHeight;
              lastScrollHeight = timeline.scrollHeight;
              if (
                grew &&
                followsLatest(mode.current) &&
                performance.now() >= suppressAutoPinUntil
              ) {
                scrollToBottom();
              }
            },
            { root: timeline },
          )
        : null;
    if (sentinel && contentObserver) {
      contentObserver.observe(sentinel);
    }
    const resizeObserver = new ResizeObserver(() => {
      lastScrollHeight = timeline.scrollHeight;
      if (followsLatest(mode.current)) {
        scrollToBottom();
      }
    });
    resizeObserver.observe(timeline);
    return () => {
      timeline.removeEventListener("pointerdown", noteUserInteraction, true);
      timeline.removeEventListener("keydown", noteUserInteraction, true);
      contentObserver?.disconnect();
      resizeObserver.disconnect();
    };
  }, []);

  return {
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
  };
}
