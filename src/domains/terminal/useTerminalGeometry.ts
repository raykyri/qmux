import {
  useLayoutEffect,
  useMemo,
  useRef,
  type CSSProperties,
  type RefObject,
  type Dispatch,
  type SetStateAction,
} from "react";
import { setNativeTerminalLayout } from "../../lib/api";
import { nativeTerminalLayoutRect, type NativeTerminalRect } from "../../lib/nativeTerminalLayout";
import {
  createLayoutPublisher,
  observeTerminal,
  terminalInputPolicy,
  type TerminalInteraction,
} from "./terminalGeometry";

interface GeometryOptions extends TerminalInteraction {
  hostRef: RefObject<HTMLDivElement | null>;
  paneId: string;
  visible: boolean;
  expanded: boolean;
  style?: CSSProperties;
  coveredByOverlay: boolean;
  deferGeometryUpdates: boolean;
  searchOpenRef: RefObject<boolean>;
  searchFocusPendingRef: RefObject<boolean>;
  terminalFocusPendingRef: RefObject<boolean>;
  focus: () => void;
  focusSearchInput: () => void;
  setExpandedRect: Dispatch<SetStateAction<NativeTerminalRect | null>>;
}

export function useTerminalGeometry({
  paneId,
  hostRef,
  active,
  visible,
  expanded,
  coveredByOverlay,
  style,
  terminalInputBlocked,
  readOnly,
  searchOpen,
  confirmOpen,
  webEditableFocused,
  deferGeometryUpdates,
  searchOpenRef,
  searchFocusPendingRef,
  terminalFocusPendingRef,
  focus,
  focusSearchInput,
  setExpandedRect,
}: GeometryOptions) {
  const lastVisibleRectRef = useRef<NativeTerminalRect | null>(null);
  const measure = useRef<((rect: DOMRect) => void) | undefined>(undefined);
  const publish = useMemo(() => createLayoutPublisher(setNativeTerminalLayout), [paneId]);
  // The last visibility reported to the native surface, and whether the one-frame
  // reveal hold has already been spent for the current covered→visible transition.
  // Together these keep the surface's hidden→visible AppKit reveal from beating
  // WebKit's paint of the opaque expanded-transcript overlay above it — otherwise
  // the raw terminal flashes for a frame when control-tabbing to a covered pane.
  const nativeSurfaceVisibleRef = useRef(false);
  const coveredRevealHeldRef = useRef(false);

  // Expansion replaces the host through a portal. Other interaction changes
  // reuse the observation and synchronously update the measured policy below.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (host) return observeTerminal(host, (rect) => measure.current?.(rect));
  }, [hostRef, expanded, paneId]);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) {
      return;
    }
    let frame: number | null = null;
    let cancelled = false;
    let sequence = 0;
    let retry: number | undefined;
    let failures = 0;
    const syncLayout = (measuredRect: DOMRect) => {
      window.clearTimeout(retry);
      const syncSequence = ++sequence;
      const wantSurfaceVisible = visible && measuredRect.width > 0 && measuredRect.height > 0;
      const rect = nativeTerminalLayoutRect(
        measuredRect,
        wantSurfaceVisible,
        lastVisibleRectRef.current,
      );
      if (wantSurfaceVisible) {
        lastVisibleRectRef.current = rect;
      }
      let surfaceVisible = wantSurfaceVisible;
      // When a pane that is fully covered by the opaque expanded-transcript overlay
      // becomes visible, its native surface's hidden→visible transition can reach
      // AppKit before WebKit paints the covering overlay, flashing the raw terminal
      // for a frame on a control-tab switch. Hold that first reveal one frame so the
      // overlay paints first; the surface then shows behind it and stays visible, so
      // collapsing the transcript still reveals the terminal instantly. Only the
      // hidden→visible transition is held: a surface already visible when the
      // transcript expands is never hidden (that would SIGWINCH the TUI).
      if (
        wantSurfaceVisible &&
        coveredByOverlay &&
        !nativeSurfaceVisibleRef.current &&
        !coveredRevealHeldRef.current
      ) {
        // Release the hold only from the rAF callback, never synchronously: a
        // second layout pass in the same pre-paint commit must keep holding
        // rather than reveal early (which would defeat the hold and flash again).
        surfaceVisible = false;
        if (frame !== null) {
          cancelAnimationFrame(frame);
        }
        frame = requestAnimationFrame(() => {
          coveredRevealHeldRef.current = true;
          frame = null;
          syncLayout(host.getBoundingClientRect());
        });
      } else if (!wantSurfaceVisible) {
        coveredRevealHeldRef.current = false;
      }
      nativeSurfaceVisibleRef.current = surfaceVisible;
      const { ownsKeyboard, acceptsPointerInput, acceptsKeyboardClaim } = terminalInputPolicy(
        { active, terminalInputBlocked, readOnly, searchOpen, confirmOpen, webEditableFocused },
        surfaceVisible,
      );
      const settleSearchFocus = () => {
        if (!searchOpen || !searchOpenRef.current || !searchFocusPendingRef.current) {
          return;
        }
        searchFocusPendingRef.current = false;
        focusSearchInput();
      };
      const settleTerminalFocus = () => {
        if (!ownsKeyboard || !terminalFocusPendingRef.current) {
          return;
        }
        terminalFocusPendingRef.current = false;
        // setNativeTerminalLayout has now re-enabled keyboard input in Swift;
        // explicitly focus once more so Escape/X always complete the handoff.
        focus();
      };
      // Wait until AppKit has synchronously released the native surface as
      // first responder. Focusing the DOM input on an unrelated animation
      // frame can race this bridge call and leave the find field unfocused.
      void publish({
        paneId,
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
        visible: surfaceVisible,
        acceptsPointerInput,
        acceptsKeyboardClaim,
        deferGeometry: expanded ? false : deferGeometryUpdates,
      }).then(
        () => {
          if (cancelled || syncSequence !== sequence) return;
          failures = 0;
          if (expanded)
            setExpandedRect((old) =>
              old &&
              old.left === rect.left &&
              old.top === rect.top &&
              old.width === rect.width &&
              old.height === rect.height
                ? old
                : { left: rect.left, top: rect.top, width: rect.width, height: rect.height },
            );
          settleSearchFocus();
          settleTerminalFocus();
        },
        () => {
          if (cancelled || syncSequence !== sequence) return;
          settleSearchFocus();
          // A rejected initial fit leaves replay parked. The observer may
          // already have fired, so a stationary pane needs its own retry.
          if (failures < 4) {
            retry = window.setTimeout(() => {
              if (!cancelled && syncSequence === sequence) syncLayout(host.getBoundingClientRect());
            }, 100 * 2 ** failures++);
          }
        },
      );
    };
    measure.current = syncLayout;
    // Ownership changes must reach AppKit in the same React layout phase. A
    // second animation-frame delay leaves a window where a newly focused web
    // editor can have its first key stolen by the native surface.
    syncLayout(host.getBoundingClientRect());
    return () => {
      cancelled = true;
      window.clearTimeout(retry);
      measure.current = undefined;
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
    };
  }, [
    active,
    expanded,
    confirmOpen,
    coveredByOverlay,
    deferGeometryUpdates,
    focus,
    focusSearchInput,
    terminalInputBlocked,
    readOnly,
    paneId,
    publish,
    searchOpen,
    style,
    visible,
    webEditableFocused,
  ]);
}
