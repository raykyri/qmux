import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { AgentInfo, PaneInfo, ResearchTreeSummary, RuntimeConfig } from "../../../types";
import type { BrowserOverlaySize, BrowserPreviewScrollPosition } from "../../../appTypes";
import { useRemoteFilePreviews } from "../../../hooks/useRemoteFilePreviews";
import type { RemotePreviewTarget } from "../../../lib/remotePreview";
import { isFileServerUrl } from "../../../lib/links";
import { isArtifactBrowserOpen } from "../../../lib/artifacts";
import {
  browserOpenPreviewExternal,
  destroyHumanBrowser,
  hideAllHumanBrowsers,
  openExternalUrl,
  reloadHumanBrowser,
} from "../../../lib/api";
import {
  humanBrowserNavigationStateFor,
  nativeHumanBrowserOwnerIds,
  pruneHumanBrowserNavigationState,
  type HumanBrowserNavigationState,
} from "../humanBrowserState";
import { openAfterBrowserHide } from "../humanBrowserLifecycleQueue";
import {
  browserPreviewScrollFor,
  browserOverlayTerminalFocusTarget,
  pruneBrowserPreviewScroll,
  rememberBrowserPreviewScroll,
  type BrowserPreviewScrollCache,
} from "../browserOverlay";
import {
  anyBrowserOverlayOpen,
  closeAllBrowserOverlaysState,
  closeBrowserState,
  openBrowserState,
  toggleBrowserState,
  updateBrowserLocation,
  updateBrowserPopout,
  reloadBrowserState,
  researchBrowserOwnerId,
  type BrowsersByOwner,
} from "../browserState";

type BrowserControllerOptions = {
  activeBrowserOwnerId: string | null;
  panes: readonly PaneInfo[];
  agents: readonly AgentInfo[];
  researchTrees: readonly ResearchTreeSummary[];
  archivedResearchTrees: readonly ResearchTreeSummary[];
  configRef: RefObject<RuntimeConfig | null>;
  setError: (message: string) => void;
  terminalPaneIds: () => Iterable<string>;
  focusTerminalPaneAfterChromeChange: (ownerId: string | null) => void;
  activeTerminalId: () => string | null;
};

export function useBrowserController({
  activeBrowserOwnerId, panes, agents, researchTrees, archivedResearchTrees,
  configRef, setError, terminalPaneIds, focusTerminalPaneAfterChromeChange, activeTerminalId,
}: BrowserControllerOptions) {
  const browserByOwnerRef = useRef<BrowsersByOwner>({});
  const browserPreviewScrollByOwnerRef = useRef<BrowserPreviewScrollCache>(new Map());
  const nativeHumanBrowserOwnerIdsRef = useRef<Set<string>>(new Set());
  const humanBrowserNavigationByOwnerRef = useRef(new Map<string, HumanBrowserNavigationState>());
  const activeBrowserOwnerIdRef = useRef<string | null>(null);
  const [browserByOwner, setBrowserByOwner] = useState<BrowsersByOwner>({});
  browserByOwnerRef.current = browserByOwner;
  const { previews: remotePreviews, requests: remotePreviewRequests } = useRemoteFilePreviews();
  const remotePreviewTriggersRef = useRef(new Map<string, HTMLElement>());
  useEffect(() => {
    activeBrowserOwnerIdRef.current = activeBrowserOwnerId;
  }, [activeBrowserOwnerId]);

  // Drop browser state only when its real owner disappears. Browser owners
  // include research trees as well as terminal panes; unrelated pane metadata
  // updates must not retire a research document's preserved browser.
  useEffect(() => {
    const browserOwnerIds = new Set(panes.map((pane) => pane.id));
    for (const tree of [...researchTrees, ...archivedResearchTrees]) {
      browserOwnerIds.add(researchBrowserOwnerId(tree.id));
    }
    pruneBrowserPreviewScroll(browserPreviewScrollByOwnerRef.current, browserOwnerIds);
    pruneHumanBrowserNavigationState(humanBrowserNavigationByOwnerRef.current, browserOwnerIds);
    setBrowserByOwner((current) => {
      const next = Object.fromEntries(
        Object.entries(current).filter(([ownerId]) => browserOwnerIds.has(ownerId)),
      );
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
  }, [archivedResearchTrees, panes, researchTrees]);

  // Retire closed and deleted owners after the surface publishes its final hide.
  // Inactive tabs with an open page keep their native child.
  useEffect(() => {
    const nextOwnerIds = nativeHumanBrowserOwnerIds(browserByOwner);
    const retired = [...nativeHumanBrowserOwnerIdsRef.current].filter(
      (ownerId) => !nextOwnerIds.has(ownerId),
    );
    nativeHumanBrowserOwnerIdsRef.current = nextOwnerIds;
    if (retired.length === 0) {
      return;
    }
    // Each acknowledged retirement also sweeps orphaned native children.
    // Do not publish another global hide here: it can supersede an external
    // handoff's hide or a newly mounted owner's show.
    for (const ownerId of retired) {
      void destroyHumanBrowser(ownerId).catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      });
    }
  }, [browserByOwner, setError]);

  // Opens (or replaces) a pane's browser overlay with a URL, bumping the reload nonce
  // so even re-opening the same URL reloads. Driven by the browser.open event.
  const openBrowserOverlay = useCallback(
    (paneId: string, url: string, sandbox = false, artifactId: string | null = null) => {
      remotePreviewRequests.close(paneId);
      remotePreviewTriggersRef.current.delete(paneId);
      // Force the sandbox on for any token-bearing file-server URL regardless of the
      // caller's flag: only the backend browser.open event passes sandbox=true, so typed
      // navigation and link opens would otherwise load a file-server URL as a trusted
      // same-origin document and defeat the token protection. Dev-server URLs are excluded
      // by isFileServerUrl and keep their real same-origin context.
      const effectiveSandbox =
        sandbox || isFileServerUrl(url, configRef.current?.fileServerPort ?? null);
      setBrowserByOwner((current) =>
        openBrowserState(current, paneId, { url, artifactId, sandbox: effectiveSandbox }),
      );
    },
    [configRef, remotePreviewRequests],
  );

  function focusTerminalAfterBrowserClose(ownerId: string | null | undefined) {
    const trigger = ownerId ? remotePreviewTriggersRef.current.get(ownerId) : undefined;
    if (ownerId) remotePreviewTriggersRef.current.delete(ownerId);
    if (trigger?.isConnected) {
      requestAnimationFrame(() => trigger.focus());
      return;
    }
    const paneId = browserOverlayTerminalFocusTarget(
      browserByOwnerRef.current,
      ownerId,
      new Set(terminalPaneIds()),
    );
    if (!paneId) {
      return;
    }
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && focused.closest(".browser-overlay")) {
      focused.blur();
    }
    requestAnimationFrame(() => focusTerminalPaneAfterChromeChange(paneId));
  }

  function closeBrowserOverlayForPane(paneId: string) {
    remotePreviewRequests.close(paneId);
    setBrowserByOwner((current) => closeBrowserState(current, paneId));
    focusTerminalAfterBrowserClose(paneId);
  }

  function startRemotePreview(target: RemotePreviewTarget, cachedOnly = false, trigger?: HTMLElement) {
    if (trigger?.isConnected) remotePreviewTriggersRef.current.set(target.paneId, trigger);
    setBrowserByOwner((current) =>
      openBrowserState(current, target.paneId, { url: null, sandbox: true }),
    );
    remotePreviewRequests.open(target, cachedOnly);
  }

  useEffect(() => {
    for (const [paneId, preview] of Object.entries(remotePreviews)) {
      const agent = agents.find((a) => a.paneId === paneId);
      if (
        !panes.some((p) => p.id === paneId) ||
        !browserByOwner[paneId]?.open ||
        agent?.transcriptPath !== preview.target.transcript
      ) {
        remotePreviewRequests.close(paneId);
        remotePreviewTriggersRef.current.delete(paneId);
        setBrowserByOwner((current) => closeBrowserState(current, paneId));
      }
    }
  }, [remotePreviews, remotePreviewRequests, agents, panes, browserByOwner]);

  function toggleBrowserOverlay(ownerId: string) {
    setBrowserByOwner((current) => toggleBrowserState(current, ownerId));
  }

  function reportHumanBrowserError(error: unknown) {
    setError(error instanceof Error ? error.message : String(error));
  }

  // Reconcile native children even when React already considers them closed.
  function hideEveryHumanBrowser() {
    return hideAllHumanBrowsers().catch((error) => {
      reportHumanBrowserError(error);
      return false;
    });
  }

  function focusActiveTerminalAfterHiddenBrowserClose() {
    focusTerminalPaneAfterChromeChange(
      activeTerminalId(),
    );
  }

  function closeAllBrowserOverlays(ownerId = activeBrowserOwnerIdRef.current) {
    // Blur the address field while it is still mounted. Commit the close so
    // the terminal layout and keyboard owner are published before the global
    // hide can return a focused child WKWebView to the app's webview.
    focusTerminalAfterBrowserClose(ownerId);
    flushSync(() => {
      remotePreviewRequests.dispose();
      setBrowserByOwner(closeAllBrowserOverlaysState);
    });
    void hideEveryHumanBrowser();
  }

  function toggleActiveBrowserOverlay() {
    if (anyBrowserOverlayOpen(browserByOwnerRef.current)) {
      closeAllBrowserOverlays();
      return;
    }
    // Recovery is independent of the requested toggle. Cached hidden children
    // must never consume the user's request to open the overlay.
    void hideEveryHumanBrowser();
    const ownerId = activeBrowserOwnerIdRef.current;
    if (ownerId) toggleBrowserOverlay(ownerId);
  }

  function closeActiveBrowserOverlay(ownerId = activeBrowserOwnerIdRef.current) {
    if (anyBrowserOverlayOpen(browserByOwnerRef.current)) {
      closeAllBrowserOverlays(ownerId);
      return;
    }
    void hideEveryHumanBrowser().then(() => focusActiveTerminalAfterHiddenBrowserClose());
  }

  async function openBrowserOverlayExternally(ownerId: string, currentUrl: string) {
    const previous = browserByOwnerRef.current[ownerId];
    if (!previous?.open) return;
    const closed = { ...previous, open: false };
    const next = { ...browserByOwnerRef.current, [ownerId]: closed };
    browserByOwnerRef.current = next;
    setBrowserByOwner(next);
    await openAfterBrowserHide({
      hide: hideAllHumanBrowsers,
      isCurrent: () => browserByOwnerRef.current[ownerId] === closed,
      open: () => isFileServerUrl(currentUrl, configRef.current?.fileServerPort ?? null)
        ? browserOpenPreviewExternal(currentUrl) : openExternalUrl(currentUrl),
      restore: () => setBrowserByOwner((current) => current[ownerId] === closed
        ? { ...current, [ownerId]: previous } : current),
    }).catch(reportHumanBrowserError);
  }

  function setBrowserOverlaySize(ownerId: string, size: BrowserOverlaySize) {
    setBrowserByOwner((current) => updateBrowserPopout(current, ownerId, { size }));
  }

  function setBrowserOverlayFullWidth(ownerId: string, fullWidth: boolean) {
    setBrowserByOwner((current) => updateBrowserPopout(current, ownerId, { fullWidth }));
  }

  function setHumanBrowserLocation(ownerId: string, url: string) {
    setBrowserByOwner((current) => updateBrowserLocation(current, ownerId, url));
  }

  function refreshActiveBrowserOverlay() {
    if (!activeBrowserOwnerId) {
      return;
    }
    const remotePreview = remotePreviews[activeBrowserOwnerId];
    if (remotePreview) {
      startRemotePreview(remotePreview.target);
      return;
    }
    const overlay = browserByOwnerRef.current[activeBrowserOwnerId];
    if (overlay?.open && !overlay.sandbox) {
      void reloadHumanBrowser(activeBrowserOwnerId).catch((err) => {
        setError(err instanceof Error ? err.message : String(err));
      });
      return;
    }
    setBrowserByOwner((current) => reloadBrowserState(current, activeBrowserOwnerId));
  }

  // Navigate the overlay's selected browser. A bare host (no scheme) gets http://
  // so `localhost:5173` works; file paths still go through `qmux open`.
  function navigateActiveBrowserOverlay(rawInput: string) {
    const trimmed = rawInput.trim();
    if (!activeBrowserOwnerId || !trimmed) {
      return;
    }
    const candidate = /^[a-z][a-z0-9+.-]*:/i.test(trimmed) ? trimmed : `http://${trimmed}`;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      return;
    }
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      openBrowserOverlay(activeBrowserOwnerId, parsed.href);
    } else if (parsed.protocol === "mailto:") {
      void openExternalUrl(parsed.href);
    }
  }

  function closeArtifactBrowser(ownerId: string, artifactId: string) {
    if (!isArtifactBrowserOpen(browserByOwnerRef.current[ownerId], artifactId)) return false;
    setBrowserByOwner((current) => isArtifactBrowserOpen(current[ownerId], artifactId)
      ? closeBrowserState(current, ownerId) : current);
    focusTerminalAfterBrowserClose(ownerId);
    return true;
  }

  const activeBrowserOverlay = activeBrowserOwnerId ? browserByOwner[activeBrowserOwnerId] : undefined;
  const activeRemotePreview = activeBrowserOwnerId ? remotePreviews[activeBrowserOwnerId] : undefined;
  const activeBrowserProps = activeBrowserOwnerId && activeBrowserOverlay?.open ? {
    reloadNonce: activeBrowserOverlay.reloadNonce,
    navigationState: humanBrowserNavigationStateFor(
      humanBrowserNavigationByOwnerRef.current, activeBrowserOwnerId,
    ),
    sandbox: activeBrowserOverlay.sandbox,
    initialPreviewScroll: browserPreviewScrollFor(
      browserPreviewScrollByOwnerRef.current, activeBrowserOwnerId, activeBrowserOverlay.url,
    ),
    size: activeBrowserOverlay.popout?.size,
    fullWidth: activeBrowserOverlay.popout?.fullWidth ?? false,
    onNavigate: navigateActiveBrowserOverlay,
    onLocationChange: (url: string) => setHumanBrowserLocation(activeBrowserOwnerId, url),
    onPreviewScroll: (position: BrowserPreviewScrollPosition) =>
      rememberBrowserPreviewScroll(browserPreviewScrollByOwnerRef.current, activeBrowserOwnerId, position),
    onRefresh: refreshActiveBrowserOverlay,
    onOpenExternal: (url?: string) => {
      if (url) void openBrowserOverlayExternally(activeBrowserOwnerId, url);
    },
    onClose: () => closeActiveBrowserOverlay(activeBrowserOwnerId),
    onResize: (size: BrowserOverlaySize) => setBrowserOverlaySize(activeBrowserOwnerId, size),
    onFullWidthChange: (fullWidth: boolean) =>
      setBrowserOverlayFullWidth(activeBrowserOwnerId, fullWidth),
  } : null;

  return {
    browserByOwner, activeBrowserOverlay, activeRemotePreview, activeBrowserProps,
    getBrowser: (ownerId: string) => browserByOwnerRef.current[ownerId],
    hasOpenBrowser: () => anyBrowserOverlayOpen(browserByOwnerRef.current),
    openBrowserOverlay, startRemotePreview, closeBrowserOverlayForPane, closeArtifactBrowser,
    reportHumanBrowserError, toggleActiveBrowserOverlay, closeActiveBrowserOverlay,
    hideEveryHumanBrowser,
  };
}
