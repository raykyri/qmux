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
  scheduleStickyUserStuckUpdate,
}: Pick<
  TurnOverlayProps,
  | "agentId"
  | "getTranscriptScroll"
  | "saveTranscriptScroll"
  | "registerScrollCapture"
  | "reduceMotion"
  | "queueSplit"
  | "thinking"
  | "turns"
> & {
  readerModeRequested: boolean;
  readerModeWasActiveRef: RefObject<boolean>;
  timelineRef: RefObject<HTMLDivElement | null>;
  bottomSentinelRef: RefObject<HTMLDivElement | null>;
  conversationHistory: NonNullable<TurnOverlayProps["conversationHistory"]>;
  composerHeight: number;
  effectiveQueueSplitHeight: number;
  scheduleStickyUserStuckUpdate: () => void;
}) {
  // Whether the view is parked near the bottom, so incoming content can keep it
  // pinned there. Starts true (we load at the bottom) and tracks user scrolling.
  const stickToBottomRef = useRef(true);
  // Smooth scrolling emits intermediate scroll events far from the bottom. Keep
  // an explicit jump intent so streamed growth during that animation cannot
  // turn live following back off before the view reaches its moving target.
  const jumpingToLatestRef = useRef(false);
  const [jumpToLatestVisible, setJumpToLatestVisible] = useState(false);
  // When the shared timeline swaps transcripts, the browser clamps the previous
  // scrollTop onto the new content and fires onScroll *before* layout effects
  // run. That intermediate event would overwrite the incoming agent's saved
  // position (often as stuck-at-bottom) and the restore effect would then read
  // the poisoned value. Snapshot the restore target during render — still
  // before any DOM mutation — and ignore scroll events until restore finishes.
  const prevTranscriptAgentIdRef = useRef<string | undefined>(undefined);
  const restoringScrollRef = useRef(false);
  const restoreGenerationRef = useRef(0);
  const userScrollIntentUntilRef = useRef(0);
  const pointerScrollIntentRef = useRef(false);
  const pendingRestoreRef = useRef<TranscriptScrollPosition | null | undefined>(undefined);
  if (agentId !== prevTranscriptAgentIdRef.current) {
    prevTranscriptAgentIdRef.current = agentId;
    restoreGenerationRef.current += 1;
    restoringScrollRef.current = true;
    // Intent belongs to the outgoing DOM interaction. Carrying its deadline
    // onto the reused incoming scroller would let a focus clamp masquerade as
    // the tail of the old wheel/drag gesture.
    userScrollIntentUntilRef.current = 0;
    pointerScrollIntentRef.current = false;
    pendingRestoreRef.current = agentId ? getTranscriptScroll?.(agentId) : undefined;
  }
  const historyRenderRef = useRef({ agentId, count: conversationHistory.length });
  const historyPrependSnapshotRef = useRef<{ height: number; top: number } | null>(null);
  const previousHistoryRender = historyRenderRef.current;
  if (
    previousHistoryRender.agentId === agentId &&
    conversationHistory.length > previousHistoryRender.count &&
    timelineRef.current
  ) {
    historyPrependSnapshotRef.current = {
      height: timelineRef.current.scrollHeight,
      top: timelineRef.current.scrollTop,
    };
  }
  historyRenderRef.current = { agentId, count: conversationHistory.length };

  const scrollToBottom = () => {
    const timeline = timelineRef.current;
    if (timeline) {
      timeline.scrollTop = timeline.scrollHeight;
    }
  };

  const currentTimelineScrollPosition = (timeline: HTMLDivElement): TranscriptScrollPosition =>
    captureTranscriptScrollPosition(
      timeline,
      jumpingToLatestRef.current,
      STICK_TO_BOTTOM_THRESHOLD,
    );

  const handleTimelineScroll = () => {
    const timeline = timelineRef.current;
    if (!timeline || readerModeRequested || readerModeWasActiveRef.current) {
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
    // Clamp/restore churn while switching agents is not user intent — leave
    // stickiness and the store alone until the agentId layout effect settles.
    // A genuine gesture cancels the transaction instead of being fought.
    if (restoringScrollRef.current) {
      if (!userScrollIntent) {
        return;
      }
      restoreGenerationRef.current += 1;
      restoringScrollRef.current = false;
    }
    // The stick-to-bottom ref must update synchronously (layout effects read it
    // on the very next commit); the sticky-message geometry can wait for the
    // next frame — see scheduleStickyUserStuckUpdate.
    const position = currentTimelineScrollPosition(timeline);
    const reachedLatest =
      timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight <=
      STICK_TO_BOTTOM_THRESHOLD;
    if (reachedLatest) {
      jumpingToLatestRef.current = false;
    }
    stickToBottomRef.current = position.stuck;
    setJumpToLatestVisible(!position.stuck);
    // WebKit reports focus clamps and our own scrollTop assignments through the
    // same event as a wheel/scrollbar gesture. Only user-intent-backed events
    // may replace the durable per-agent snapshot; tab selection also performs
    // an explicit synchronous capture before React touches this DOM.
    if (agentId && shouldPersistTranscriptScroll(restoringScrollRef.current, userScrollIntent)) {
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
      const timeline = timelineRef.current;
      if (timeline) {
        saveTranscriptScroll?.(agentId, currentTimelineScrollPosition(timeline));
      }
    });
  }, [agentId, readerModeRequested, registerScrollCapture, saveTranscriptScroll]);

  const jumpToLatest = () => {
    const timeline = timelineRef.current;
    if (!timeline) {
      return;
    }
    // Treat the click as an explicit return to live output immediately. The
    // intent stays armed through intermediate smooth-scroll events so a growing
    // transcript still lands at its current physical end.
    jumpingToLatestRef.current = true;
    stickToBottomRef.current = true;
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
    if (!jumpingToLatestRef.current) {
      return;
    }
    jumpingToLatestRef.current = false;
    handleTimelineScroll();
  };

  const noteTimelineUserScrollIntent = () => {
    userScrollIntentUntilRef.current = performance.now() + TRANSCRIPT_USER_SCROLL_INTENT_MS;
    // A real gesture owns the viewport immediately. Cancel an in-flight restore
    // generation so its next settling frame cannot pull against the user.
    if (restoringScrollRef.current) {
      restoreGenerationRef.current += 1;
      restoringScrollRef.current = false;
    }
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
  // The restore target is snapshotted during render (pendingRestoreRef), not
  // re-read from the store here: content-swap scroll events can poison the
  // store between commit and this effect (see restoringScrollRef above).
  // Keep the snapshot until the next agentId change so React Strict Mode's
  // effect re-run still sees the unpoisoned value.
  useLayoutEffect(() => {
    const saved = pendingRestoreRef.current;
    const generation = restoreGenerationRef.current;
    jumpingToLatestRef.current = false;
    stickToBottomRef.current = saved?.atEnd === false ? saved.stuck : true;
    setJumpToLatestVisible(false);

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
      timeline.scrollTop = transcriptScrollRestoreTop(saved, timeline.scrollHeight);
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
      // Only release the gate if we are still restoring this same agent —
      // a newer agentId change or real user gesture invalidates this generation.
      if (
        prevTranscriptAgentIdRef.current !== agentId ||
        restoreGenerationRef.current !== generation
      ) {
        return;
      }
      restoringScrollRef.current = false;
      // Synchronize live-follow UI, but do not publish: restoration and focus
      // clamps are programmatic. The next tab switch captures the DOM directly,
      // while only a real scroll gesture may replace the stored snapshot.
      handleTimelineScroll();
    };

    const settle = () => {
      frame = null;
      if (
        prevTranscriptAgentIdRef.current !== agentId ||
        restoreGenerationRef.current !== generation
      ) {
        return;
      }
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
    frame = requestAnimationFrame(settle);
    return () => {
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
    };
    // handleTimelineScroll reads live refs/props; agentId is the real trigger.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentId, getTranscriptScroll]);

  // Keep pinned to the bottom when new turns arrive or the composer grows (e.g. a
  // queued message), but only while the user is already near the bottom — instant,
  // so reading older turns is never interrupted.
  useLayoutEffect(() => {
    if (!restoringScrollRef.current && stickToBottomRef.current) {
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
                !restoringScrollRef.current &&
                stickToBottomRef.current &&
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
      if (!restoringScrollRef.current && stickToBottomRef.current) {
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
  };
}
