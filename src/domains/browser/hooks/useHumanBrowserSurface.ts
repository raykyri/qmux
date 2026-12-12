import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { UnlistenFn } from "@tauri-apps/api/event";
import type { BrowserPreviewScrollPosition } from "../../../appTypes";
import type { HumanBrowserNavigationState } from "../humanBrowserState";
import {
  getHumanBrowserSnapshot,
  listenToHumanBrowserEvents,
  syncHumanBrowser,
  type HumanBrowserSnapshot,
} from "../../../lib/api";
import { isHumanBrowserLifecycleBusy } from "../humanBrowserLifecycleQueue";

const HUMAN_BROWSER_LOCATION_POLL_MS = 500;
const HUMAN_BROWSER_NAVIGATION_GRACE_MS = 1200;
const HUMAN_BROWSER_BUSY_RETRY_MS = 250;

export interface HumanBrowserSurfaceOptions {
  paneId: string;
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
  // A native child cannot be covered by DOM stacking. Hide it while an app
  // modal/menu is above this overlay, then restore it to the measured slot.
  occluded: boolean;
  // Menus beside the browser must not blank its native page.
  occludingRect?: DOMRect | null;
  // Changes whenever app layout can move a fixed-size overlay without resizing
  // it, ensuring the native child's full bounding rect is republished.
  geometryRevision: number;
  // Navigate to a typed address (a URL, or a bare host that gets http:// prefixed).
  onNavigate: (rawInput: string) => void;
  // Redirects and in-page navigation update the per-pane address state.
  onLocationChange: (url: string) => void;
  onPreviewScroll: (position: BrowserPreviewScrollPosition) => void;
}

export function useHumanBrowserSurface({
  paneId, url, sandbox, bodyFontId, reloadNonce, navigationState, initialPreviewScroll,
  occluded, occludingRect, geometryRevision, onLocationChange, onNavigate, onPreviewScroll,
}: HumanBrowserSurfaceOptions) {
  const [humanBrowserError, setHumanBrowserError] = useState<string | null>(null);
  const [humanBrowserSnapshot, setHumanBrowserSnapshot] = useState<HumanBrowserSnapshot | null>(
    null,
  );
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const frameScrollRef = useRef<BrowserPreviewScrollPosition | null>(initialPreviewScroll);
  const humanBrowserUrlRef = useRef(url);
  const sourceUrlRef = useRef(url);
  sourceUrlRef.current = url;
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
  humanBrowserOccludedRef.current = occluded;
  occludingRectRef.current = occludingRect;
  humanBrowserNavigationRevisionRef.current = reloadNonce;
  onLocationChangeRef.current = onLocationChange;
  onNavigateRef.current = onNavigate;
  onPreviewScrollRef.current = onPreviewScroll;

  useEffect(() => {
    frameScrollRef.current =
      initialPreviewScroll?.url === url ? initialPreviewScroll : null;
  }, [initialPreviewScroll, url]);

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
  }, [geometryRevision, humanBrowser, occluded, occludingRect, reloadNonce, frameUrl]);

  return { bodyRef, humanBrowserError, humanBrowserSnapshot };
}
