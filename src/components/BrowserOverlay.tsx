import {
  ArrowLeft,
  ArrowRight,
  Expand,
  ExternalLink,
  Minimize2,
  RotateCw,
  X,
} from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  CSSProperties,
  ReactNode,
  PointerEvent as ReactPointerEvent,
} from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { Button, Input } from "./ui";
import ArtifactPreviewMode from "./ArtifactPreviewMode";
import { blockedPreviewSummary, configureArtifactPreview, getArtifactPreviewInfo, type ArtifactPreviewInfo, type ArtifactPreviewSettings } from "../lib/artifactPreview";
import type {
  BrowserOverlaySize,
  BrowserPreviewScrollPosition,
} from "../appTypes";
import {
  claimNativeTerminalPointerForWebDrag,
  getHumanBrowserSnapshot,
  listenToHumanBrowserEvents,
  navigateHumanBrowserHistory,
  syncHumanBrowser,
} from "../lib/api";
import type { HumanBrowserSnapshot } from "../lib/api";
import { isHumanBrowserLifecycleBusy } from "../lib/humanBrowserLifecycleQueue";
import { IS_MAC } from "../lib/appHelpers";
import { useNativeWebOverlayRegion } from "../hooks/useNativeWebOverlayRegion";
import { nativeResizeHandleProps } from "../lib/nativeTerminalKeyboard";
import type { HumanBrowserNavigationState } from "../lib/humanBrowserState";

const MIN_BROWSER_OVERLAY_WIDTH = 360;
const MIN_BROWSER_OVERLAY_HEIGHT = 240;
const BROWSER_OVERLAY_LEFT_INSET_FALLBACK = 64;
const BROWSER_OVERLAY_BOTTOM_INSET = 20;
const HUMAN_BROWSER_LOCATION_POLL_MS = 500;
const HUMAN_BROWSER_NAVIGATION_GRACE_MS = 1200;
const HUMAN_BROWSER_BUSY_RETRY_MS = 250;

function ignoreBrowserCommand(command: Promise<unknown>) {
  void command.catch(() => undefined);
}

function clampSize(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value));
}

function cssPixelValue(value: string, fallback: number) {
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

// The browser overlay floats over the sidebar + center terminal (leaving a left
// strip of the tabs visible) and renders a URL bound to the active tab. A minimal
// navigation bar at the top shows the current URL and lets the user navigate. The
// close control stays on the left and page controls stay on the right.
interface BrowserOverlayProps {
  paneId: string;
  sourceLabel?: string;
  previewStatus?: ReactNode;
  url: string | null;
  // Bumped when a URL must be replayed. Human-browser Refresh uses the native
  // reload command directly so a just-changed page URL cannot be overwritten.
  reloadNonce: number;
  navigationState: HumanBrowserNavigationState;
  // Protected file previews use a capability-specific origin in a native child.
  // The backend enforces origin-bound navigation and the response CSP sandbox.
  sandbox: boolean;
  // Passed to the token-gated file server so Markdown documents rendered in
  // this isolated child use the same body font as the application. Arbitrary
  // localhost pages remain untouched.
  bodyFontId: string;
  initialPreviewScroll: BrowserPreviewScrollPosition | null;
  size?: BrowserOverlaySize | null;
  fullWidth: boolean;
  toggleShortcutLabel?: string | null;
  // A native child cannot be covered by DOM stacking. Hide it while an app
  // modal/menu is above this overlay, then restore it to the measured slot.
  occluded: boolean;
  // Menus beside the browser must not blank its native page.
  occludingRect?: DOMRect | null;
  onEscapeHandlerChange?: (handler: (() => boolean) | null) => void;
  // Changes whenever app layout can move a fixed-size overlay without resizing
  // it, ensuring the native child's full bounding rect is republished.
  geometryRevision: number;
  // Navigate to a typed address (a URL, or a bare host that gets http:// prefixed).
  onNavigate: (rawInput: string) => void;
  // Redirects and in-page navigation update the per-pane address state.
  onLocationChange: (url: string) => void;
  onPreviewScroll: (position: BrowserPreviewScrollPosition) => void;
  // Reload the current page.
  onRefresh: () => void;
  // Open the current page, or a protected preview's source file, externally.
  onOpenExternal: (currentUrl?: string) => void;
  // Close the overlay.
  onClose: () => void;
  // Persist a user-resized overlay size in the app's per-pane React state.
  onResize: (size: BrowserOverlaySize) => void;
  // Expand across the transcript pane, or restore the browser's saved width.
  onFullWidthChange: (fullWidth: boolean) => void;
}

export default function BrowserOverlay({
  paneId,
  sourceLabel,
  previewStatus,
  url,
  reloadNonce,
  navigationState,
  sandbox,
  bodyFontId,
  initialPreviewScroll,
  size,
  fullWidth,
  toggleShortcutLabel,
  occluded,
  occludingRect,
  onEscapeHandlerChange,
  geometryRevision,
  onNavigate,
  onLocationChange,
  onPreviewScroll,
  onRefresh,
  onOpenExternal,
  onClose,
  onResize,
  onFullWidthChange,
}: BrowserOverlayProps) {
  // Editable copy of the address, re-synced whenever the loaded URL changes so the
  // bar tracks navigation without clobbering what the user is mid-typing.
  const [draft, setDraft] = useState(url ?? "");
  const [resizing, setResizing] = useState(false);
  const [humanBrowserError, setHumanBrowserError] = useState<string | null>(null);
  const [humanBrowserSnapshot, setHumanBrowserSnapshot] = useState<HumanBrowserSnapshot | null>(
    null,
  );
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const resizeRegionRef = useNativeWebOverlayRegion<HTMLDivElement>(
    IS_MAC && !fullWidth,
    resizing
      ? undefined
      : `${size?.width ?? 0}x${size?.height ?? 0}:${geometryRevision}`,
  );
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const addressInputRef = useRef<HTMLInputElement | null>(null);
  const addressEditedRef = useRef(false);
  const frameScrollRef = useRef<BrowserPreviewScrollPosition | null>(initialPreviewScroll);
  const cleanupResizeRef = useRef<(() => void) | null>(null);
  const humanBrowserUrlRef = useRef(url);
  const sourceUrlRef = useRef(url);
  sourceUrlRef.current = url;
  const [previewInfo, setPreviewInfo] = useState<ArtifactPreviewInfo | null>(null);
  const [previewModeOpen, setPreviewModeOpen] = useState(false);
  const [suggestStaticSite, setSuggestStaticSite] = useState(false);
  const previewOrigin = (() => {
    if (!url) return null;
    try { return new URL(url).origin; } catch { return url; }
  })();
  const previewGeneration = useRef(0);
  useLayoutEffect(() => {
    previewGeneration.current += 1;
    return () => { previewGeneration.current += 1; };
  }, [previewOrigin]);
  const [previewModeBusy, setPreviewModeBusy] = useState(false);
  const [previewModeError, setPreviewModeError] = useState<string | null>(null);
  const previewUrlRef = useRef(url);
  previewUrlRef.current = url;
  const refreshPreviewInfoRef = useRef<() => void>(() => {});
  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let sequence = 0;
    setPreviewInfo(null);
    setPreviewModeOpen(false);
    setPreviewModeBusy(false);
    setPreviewModeError(null);
    if (!sandbox || !previewOrigin || sourceLabel) return;
    const refresh = async () => {
      const current = ++sequence;
      clearTimeout(timer);
      const target = previewUrlRef.current;
      if (!target) return;
      try {
        const info = await getArtifactPreviewInfo(target);
        if (cancelled || current !== sequence) return;
        setPreviewInfo(info);
        if (info) timer = setTimeout(() => void refresh(), 1500);
      } catch { /* Non-configurable previews keep their existing controls. */ }
    };
    refreshPreviewInfoRef.current = () => void refresh();
    void refresh();
    return () => {
      cancelled = true;
      clearTimeout(timer);
      refreshPreviewInfoRef.current = () => {};
    };
  }, [previewOrigin, sandbox, sourceLabel]);
  useEffect(() => { refreshPreviewInfoRef.current(); }, [url]);

  const applyPreviewMode = async (settings: ArtifactPreviewSettings, remember: boolean) => {
    if (!url || previewModeBusy) return;
    const source = url;
    const generation = previewGeneration.current;
    const isCurrent = () => previewGeneration.current === generation;
    setPreviewModeBusy(true);
    setPreviewModeError(null);
    try {
      const next = await configureArtifactPreview(source, settings, remember);
      if (!isCurrent()) return;
      setPreviewModeOpen(false);
      addressInputRef.current?.focus();
      onNavigate(next);
    } catch (error) {
      if (isCurrent()) setPreviewModeError(error instanceof Error ? error.message : String(error));
    } finally {
      if (isCurrent()) setPreviewModeBusy(false);
    }
  };
  const humanBrowserOccludedRef = useRef(occluded);
  const occludingRectRef = useRef(occludingRect);
  const humanBrowserNavigationRevisionRef = useRef(reloadNonce);
  const onLocationChangeRef = useRef(onLocationChange);
  const onNavigateRef = useRef(onNavigate);
  const onPreviewScrollRef = useRef(onPreviewScroll);
  const syncHumanBrowserSlotRef = useRef<() => void>(() => undefined);

  const humanBrowser = url !== null;
  const frameUrl = (() => {
    if (!url || !sandbox) {
      return url;
    }
    try {
      const parsed = new URL(url);
      parsed.searchParams.set("qmux-body-font", bodyFontId);
      return parsed.toString();
    } catch {
      return url;
    }
  })();

  humanBrowserUrlRef.current = frameUrl;
  humanBrowserOccludedRef.current = occluded || previewModeOpen;
  occludingRectRef.current = occludingRect;
  humanBrowserNavigationRevisionRef.current = reloadNonce;
  onLocationChangeRef.current = onLocationChange;
  onNavigateRef.current = onNavigate;
  onPreviewScrollRef.current = onPreviewScroll;

  useLayoutEffect(() => {
    if (sourceLabel) {
      overlayRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    } else {
      addressInputRef.current?.focus();
      addressInputRef.current?.select();
    }
  }, [sourceLabel]);

  useEffect(() => {
    frameScrollRef.current =
      initialPreviewScroll?.url === url ? initialPreviewScroll : null;
  }, [initialPreviewScroll, url]);

  useEffect(() => {
    // Opening auto-focuses the address; only an actual edit should prevent
    // navigation events from updating it.
    if (!addressEditedRef.current) {
      setDraft(url ?? "");
    }
  }, [url]);

  useLayoutEffect(() => {
    if (!humanBrowser) {
      setHumanBrowserError(null);
      setHumanBrowserSnapshot(null);
      syncHumanBrowserSlotRef.current = () => undefined;
      return;
    }

    let cancelled = false;
    let frame: number | null = null;
    let unlisten: UnlistenFn | null = null;
    let locationPollTimer: number | null = null;
    let busyRetryTimer: number | null = null;
    let locationPollInFlight = false;
    let lastNavigationRevision = humanBrowserNavigationRevisionRef.current;
    let locationEventSequence = 0;
    let locationPollSuppressedUntil = 0;
    let syncSequence = 0;
    let lastSyncedUrl = url;
    let syncInFlight = false;
    let syncPending = false;

    const syncSlot = async () => {
      frame = null;
      if (cancelled || syncInFlight || !syncPending) {
        return;
      }
      syncPending = false;
      const body = bodyRef.current;
      const currentUrl = humanBrowserUrlRef.current;
      if (!body || !currentUrl) {
        return;
      }
      syncInFlight = true;
      const rect = body.getBoundingClientRect();
      const sequence = ++syncSequence;
      const locationSequence = locationEventSequence;
      const navigationRevision = humanBrowserNavigationRevisionRef.current;
      const requestedNavigationRevision = navigationRevision === navigationState.settledRevision
        ? navigationState.acknowledgedRevision : navigationRevision;
      const menu = occludingRectRef.current;
      const menuOverlaps = menu && menu.left < rect.right && menu.right > rect.left
        && menu.top < rect.bottom && menu.bottom > rect.top;
      const visible = !humanBrowserOccludedRef.current && !menuOverlaps && rect.width >= 1 && rect.height >= 1;
      if (navigationRevision !== lastNavigationRevision) {
        lastNavigationRevision = navigationRevision;
        locationPollSuppressedUntil = performance.now() + HUMAN_BROWSER_NAVIGATION_GRACE_MS;
      }
      lastSyncedUrl = currentUrl;
      try {
        const result = await syncHumanBrowser({
          ownerId: paneId,
          url: currentUrl,
          x: rect.left,
          y: rect.top,
          width: rect.width,
          height: rect.height,
          visible,
          navigationRevision: requestedNavigationRevision,
          previewScroll: frameScrollRef.current,
        });
        if (!cancelled && sequence === syncSequence && result.applied) {
          // Native hide requests acknowledge surface ownership only; they do
          // not deliver a typed navigation queued while the slot is occluded.
          if (visible) {
            navigationState.acknowledgedRevision = Math.max(
              navigationState.acknowledgedRevision, requestedNavigationRevision,
            );
            navigationState.settledRevision = navigationRevision;
            if (
              navigationRevision === humanBrowserNavigationRevisionRef.current &&
              requestedNavigationRevision === navigationRevision
            ) {
              setHumanBrowserError(null);
            }
          }
          if (
            result.snapshot &&
            navigationRevision === humanBrowserNavigationRevisionRef.current &&
            locationSequence === locationEventSequence
          ) {
            setHumanBrowserSnapshot(result.snapshot);
          }
        }
      } catch (error) {
        if (
          !cancelled && sequence === syncSequence &&
          navigationRevision === humanBrowserNavigationRevisionRef.current
        ) {
          setHumanBrowserError(error instanceof Error ? error.message : String(error));
          // A close/reopen can interrupt the frontend queue while the old
          // native child is still being created. Its permit can outlast the
          // API's short retry burst; keep the current mounted slot pending.
          if (isHumanBrowserLifecycleBusy(error) && busyRetryTimer === null) {
            busyRetryTimer = window.setTimeout(() => {
              busyRetryTimer = null;
              scheduleSync();
            }, HUMAN_BROWSER_BUSY_RETRY_MS);
          } else if (visible && !isHumanBrowserLifecycleBusy(error)) {
            // A definitive failure ends this attempt, not the surviving page.
            // Resume observation without treating the failed revision as
            // acknowledged: replaying it with an observed URL could reload
            // that page. A new explicit navigation still sends its new nonce.
            navigationState.settledRevision = navigationRevision;
          }
        }
      } finally {
        syncInFlight = false;
        if (!cancelled && syncPending) {
          scheduleSync();
        }
      }
    };

    const scheduleSync = () => {
      if (busyRetryTimer !== null) {
        window.clearTimeout(busyRetryTimer);
        busyRetryTimer = null;
      }
      syncPending = true;
      if (!syncInFlight && frame === null) {
        frame = requestAnimationFrame(() => void syncSlot());
      }
    };
    syncHumanBrowserSlotRef.current = scheduleSync;

    const resizeObserver = new ResizeObserver(scheduleSync);
    if (bodyRef.current) {
      resizeObserver.observe(bodyRef.current);
    }
    window.addEventListener("resize", scheduleSync);

    void listenToHumanBrowserEvents((event) => {
      if (cancelled || event.ownerId !== paneId) {
        return;
      }
      // React can publish a typed URL before rAF sends its navigation. Old
      // document callbacks, including popups, must not replace that destination
      // while sync waits in the queue or retries a busy native lifecycle.
      if (
        humanBrowserNavigationRevisionRef.current !== lastNavigationRevision ||
        humanBrowserNavigationRevisionRef.current !== navigationState.settledRevision
      ) {
        return;
      }
      if (event.kind === "newWindow" && event.url) {
        onNavigateRef.current(event.url);
        return;
      }
      if ((event.kind === "navigation" || event.kind === "title") && event.url) {
        locationEventSequence += 1;
        locationPollSuppressedUntil = 0;
        onLocationChangeRef.current(event.url);
      }
    }).then(
      (stop) => {
        if (cancelled) {
          stop();
        } else {
          unlisten = stop;
        }
      },
      (error) => {
        if (!cancelled) {
          setHumanBrowserError(error instanceof Error ? error.message : String(error));
        }
      },
    );

    const pollLocation = async () => {
      if (cancelled || locationPollInFlight || humanBrowserOccludedRef.current) {
        return;
      }
      const navigationRevision = humanBrowserNavigationRevisionRef.current;
      const locationSequence = locationEventSequence;
      // A React navigation render can precede the rAF that sends it to the
      // native child. Do not let a poll from that narrow window restore the
      // page's old URL before syncSlot establishes the navigation grace period.
      if (
        navigationRevision !== lastNavigationRevision ||
        navigationRevision !== navigationState.settledRevision
      ) {
        return;
      }
      locationPollInFlight = true;
      try {
        const snapshot = await getHumanBrowserSnapshot(paneId);
        // Page/history navigation does not increment the typed navigation
        // revision. A newer native event also makes this older poll obsolete.
        if (
          cancelled ||
          navigationRevision !== humanBrowserNavigationRevisionRef.current ||
          navigationRevision !== navigationState.settledRevision ||
          locationSequence !== locationEventSequence
        ) {
          return;
        }
        if (snapshot) {
          setHumanBrowserSnapshot(snapshot);
          if (snapshot.previewScroll) {
            const position = { ...snapshot.previewScroll, url: sourceUrlRef.current ?? snapshot.url };
            frameScrollRef.current = position;
            onPreviewScrollRef.current(position);
          }
        }
        if (
          snapshot?.url &&
          snapshot.url !== humanBrowserUrlRef.current &&
          performance.now() >= locationPollSuppressedUntil
        ) {
          onLocationChangeRef.current(snapshot.url);
        }
      } catch {
        // Page-load events remain the primary path. Polling is only the
        // same-document navigation fallback, so a transient miss is harmless.
      } finally {
        locationPollInFlight = false;
      }
    };
    locationPollTimer = window.setInterval(
      () => void pollLocation(),
      HUMAN_BROWSER_LOCATION_POLL_MS,
    );

    scheduleSync();
    return () => {
      cancelled = true;
      syncPending = false;
      syncHumanBrowserSlotRef.current = () => undefined;
      if (frame !== null) {
        cancelAnimationFrame(frame);
      }
      resizeObserver.disconnect();
      window.removeEventListener("resize", scheduleSync);
      if (locationPollTimer !== null) {
        window.clearInterval(locationPollTimer);
      }
      if (busyRetryTimer !== null) {
        window.clearTimeout(busyRetryTimer);
      }
      unlisten?.();
      if (lastSyncedUrl) {
        void syncHumanBrowser({
          ownerId: paneId,
          url: lastSyncedUrl,
          x: 0,
          y: 0,
          width: 0,
          height: 0,
          visible: false,
          navigationRevision: humanBrowserNavigationRevisionRef.current,
        }).catch(() => undefined);
      }
    };
  }, [humanBrowser, navigationState, paneId]);

  useLayoutEffect(() => {
    syncHumanBrowserSlotRef.current();
  }, [geometryRevision, humanBrowser, occluded, occludingRect, previewModeOpen, reloadNonce, frameUrl]);

  useEffect(() => {
    return () => {
      cleanupResizeRef.current?.();
    };
  }, []);

  function startResize(event: ReactPointerEvent<HTMLDivElement>, resizeWidth: boolean) {
    const overlay = overlayRef.current;
    const parent = overlay?.offsetParent instanceof HTMLElement ? overlay.offsetParent : null;
    if (!overlay || !parent) {
      return;
    }

    event.preventDefault();
    event.stopPropagation();
    event.currentTarget.setPointerCapture(event.pointerId);
    const releaseNativePointer = claimNativeTerminalPointerForWebDrag();

    const overlayRect = overlay.getBoundingClientRect();
    const parentRect = parent.getBoundingClientRect();
    const parentStyles = getComputedStyle(parent);
    const leftInset = cssPixelValue(
      parentStyles.getPropertyValue("--browser-overlay-left"),
      BROWSER_OVERLAY_LEFT_INSET_FALLBACK,
    );
    const maxWidth = Math.max(
      MIN_BROWSER_OVERLAY_WIDTH,
      overlayRect.right - parentRect.left - leftInset,
    );
    const maxHeight = Math.max(
      MIN_BROWSER_OVERLAY_HEIGHT,
      parentRect.bottom - overlayRect.top - BROWSER_OVERLAY_BOTTOM_INSET,
    );
    const startX = event.clientX;
    const startY = event.clientY;
    const startWidth = overlayRect.width;
    const startHeight = overlayRect.height;
    const handle = event.currentTarget;
    const previousCursor = document.body.style.cursor;
    const previousUserSelect = document.body.style.userSelect;

    document.body.style.cursor = resizeWidth ? "nesw-resize" : "ns-resize";
    document.body.style.userSelect = "none";
    setResizing(true);

    const cleanup = () => {
      document.body.style.cursor = previousCursor;
      document.body.style.userSelect = previousUserSelect;
      window.removeEventListener("pointermove", handlePointerMove);
      window.removeEventListener("pointerup", stopResize);
      window.removeEventListener("pointercancel", stopResize);
      if (handle.hasPointerCapture(event.pointerId)) {
        handle.releasePointerCapture(event.pointerId);
      }
      releaseNativePointer();
      setResizing(false);
      cleanupResizeRef.current = null;
    };

    const stopResize = () => cleanup();

    const handlePointerMove = (moveEvent: PointerEvent) => {
      const width = resizeWidth
        ? clampSize(
            startWidth - (moveEvent.clientX - startX),
            MIN_BROWSER_OVERLAY_WIDTH,
            maxWidth,
          )
        : startWidth;
      const height = clampSize(
        startHeight + (moveEvent.clientY - startY),
        MIN_BROWSER_OVERLAY_HEIGHT,
        maxHeight,
      );
      onResize({ width: Math.round(width), height: Math.round(height) });
    };

    cleanupResizeRef.current?.();
    cleanupResizeRef.current = cleanup;
    window.addEventListener("pointermove", handlePointerMove);
    window.addEventListener("pointerup", stopResize);
    window.addEventListener("pointercancel", stopResize);
  }

  const overlayStyle: CSSProperties | undefined = size
    ? {
        ...(fullWidth ? {} : { width: `${size.width}px` }),
        height: `${size.height}px`,
      }
    : undefined;
  const closeTitle = toggleShortcutLabel
    ? `Hide browser (Esc, ${toggleShortcutLabel})`
    : "Hide browser (Esc)";
  function navigateHistory(direction: "back" | "forward") {
    if (humanBrowser) {
      ignoreBrowserCommand(navigateHumanBrowserHistory(paneId, direction));
    }
  }

  return (
    <div
      ref={overlayRef}
      className={`browser-overlay${url ? "" : " is-empty"}${fullWidth ? " is-full-width" : ""}${resizing ? " is-resizing" : ""}`}
      style={overlayStyle}
      role="region"
      aria-label={sourceLabel ? "Remote file preview" : "Browser overlay"}
      onKeyDown={(event) => {
        if (sourceLabel && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onClose();
        }
      }}
    >
      <div className="browser-overlay-nav">
        <button
          type="button"
          className="icon-button browser-overlay-button browser-overlay-close-button"
          title={closeTitle}
          aria-label="Hide browser"
          onClick={onClose}
        >
          <X size={14} aria-hidden="true" />
        </button>
        <div className="browser-overlay-history-controls" role="group" aria-label="Page history">
          <button
            type="button"
            className="icon-button browser-overlay-button"
            title="Go back"
            aria-label="Go back"
            onClick={() => navigateHistory("back")}
            disabled={!humanBrowser || !humanBrowserSnapshot?.canGoBack}
          >
            <ArrowLeft size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button browser-overlay-button"
            title="Go forward"
            aria-label="Go forward"
            onClick={() => navigateHistory("forward")}
            disabled={!humanBrowser || !humanBrowserSnapshot?.canGoForward}
          >
            <ArrowRight size={14} aria-hidden="true" />
          </button>
        </div>
        <form
          className="browser-overlay-nav-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (!sourceLabel && (!previewInfo || addressEditedRef.current)) onNavigate(draft);
            event.currentTarget.querySelector("input")?.blur();
          }}
        >
          <Input
            ref={addressInputRef}
            type="text"
            className="browser-overlay-url"
            value={sourceLabel ?? (previewInfo && !addressEditedRef.current ? previewInfo.source : draft)}
            readOnly={sourceLabel !== undefined}
            aria-label={sourceLabel ? "Remote file path" : "Address"}
            onChange={(event) => {
              addressEditedRef.current = true;
              setDraft(event.currentTarget.value);
            }}
            onBlur={() => {
              addressEditedRef.current = false;
              setDraft(url ?? "");
            }}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                setDraft(url ?? "");
                event.currentTarget.blur();
              }
            }}
            placeholder="Enter a URL"
            spellCheck={false}
            autoComplete="off"
            autoCapitalize="off"
          />
        </form>
        <div className="browser-overlay-nav-controls">
          {previewInfo && <ArtifactPreviewMode key={previewOrigin ?? undefined} info={previewInfo} open={previewModeOpen}
            suggestStaticSite={suggestStaticSite} onEscapeHandlerChange={onEscapeHandlerChange}
            onOpenChange={(open) => { setSuggestStaticSite(false); setPreviewModeOpen(open); }} onApply={(settings, remember) => void applyPreviewMode(settings, remember)}
            busy={previewModeBusy} error={previewModeError} />}
          <button
            type="button"
            className={`icon-button browser-overlay-button${fullWidth ? " is-active" : ""}`}
            title={fullWidth ? "Restore browser width" : "Expand browser to full width"}
            aria-label={fullWidth ? "Restore browser width" : "Expand browser to full width"}
            aria-pressed={fullWidth}
            onClick={() => onFullWidthChange(!fullWidth)}
          >
            {fullWidth ? (
              <Minimize2 size={14} aria-hidden="true" />
            ) : (
              <Expand size={14} aria-hidden="true" />
            )}
          </button>
          <button
            type="button"
            className="icon-button browser-overlay-button"
            title={sourceLabel ? "Refresh from remote" : "Refresh browser"}
            aria-label={sourceLabel ? "Refresh from remote" : "Refresh browser"}
            onClick={onRefresh}
          >
            <RotateCw size={14} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button browser-overlay-button"
            title={sandbox ? "Open source file externally" : "Open in external browser"}
            aria-label={sandbox ? "Open source file externally" : "Open in external browser"}
            onClick={() => onOpenExternal(url ?? undefined)}
            disabled={!url || sourceLabel !== undefined}
          >
            <ExternalLink size={14} aria-hidden="true" />
          </button>
        </div>
      </div>
      {previewStatus}
      {previewInfo && !previewInfo.settings.staticSite && (previewInfo.blockedAssets > 0 || previewInfo.networkBlocked) &&
        <div className="browser-preview-blocked" role="status">
          <span>{blockedPreviewSummary(previewInfo)}</span>
          <Button size="sm" onClick={() => { setSuggestStaticSite(true); setPreviewModeOpen(true); }}>View as site…</Button>
        </div>}
      <div ref={bodyRef} className="browser-overlay-body">
        {humanBrowser ? (
          <div className="browser-overlay-native-slot" aria-label="WebKit browser content">
            {humanBrowserError ? <p>{humanBrowserError}</p> : null}
          </div>
        ) : sourceLabel ? null : (
          <div className="browser-overlay-empty">
            <p>
              Nothing loaded yet. Run <code>qmux open &lt;file&gt;</code> (or enter a
              <code>http://localhost</code> URL above) to render a page here.
            </p>
          </div>
        )}
      </div>
      {fullWidth ? null : (
        <div
          ref={resizeRegionRef}
          className="browser-overlay-resize-border"
          {...nativeResizeHandleProps()}
          role="separator"
          aria-label="Resize browser height"
          title="Drag to resize browser height"
          onPointerDown={(event) => startResize(event, false)}
        >
          <div
            className="browser-overlay-resize-corner"
            role="separator"
            aria-label="Resize browser"
            title="Drag to resize browser"
            onPointerDown={(event) => startResize(event, true)}
          />
        </div>
      )}
    </div>
  );
}
