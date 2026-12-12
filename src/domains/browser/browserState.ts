import type { BrowserState } from "../../appTypes";

export type BrowsersByOwner = Record<string, BrowserState>;

// Browser-overlay / link-action owner for a research tree's document. Keyed
// per tree so an overlay opened from one tree's links doesn't follow the user
// into another tree (each tree keeps its own overlay, like panes do).
export const RESEARCH_BROWSER_OWNER_PREFIX = "__research_document__:";
export function researchBrowserOwnerId(treeId: string) {
  return `${RESEARCH_BROWSER_OWNER_PREFIX}${treeId}`;
}

function emptyBrowser(): BrowserState {
  return { open: false, url: null, sandbox: false, reloadNonce: 0, artifactId: null };
}

export function openBrowserState(
  current: BrowsersByOwner,
  ownerId: string,
  page: Pick<BrowserState, "url" | "sandbox" | "artifactId">,
): BrowsersByOwner {
  const previous = current[ownerId] ?? emptyBrowser();
  return {
    ...current,
    [ownerId]: {
      ...previous,
      ...page,
      artifactId: page.artifactId ?? null,
      open: true,
      reloadNonce: previous.reloadNonce + 1,
    },
  };
}

export function toggleBrowserState(current: BrowsersByOwner, ownerId: string): BrowsersByOwner {
  const previous = current[ownerId] ?? emptyBrowser();
  return { ...current, [ownerId]: { ...previous, open: !previous.open } };
}

export function updateBrowserPopout(
  current: BrowsersByOwner,
  ownerId: string,
  changes: NonNullable<BrowserState["popout"]>,
): BrowsersByOwner {
  const previous = current[ownerId];
  if (!previous) return current;
  return {
    ...current,
    [ownerId]: { ...previous, popout: { ...previous.popout, ...changes } },
  };
}

export function updateBrowserLocation(
  current: BrowsersByOwner,
  ownerId: string,
  url: string,
): BrowsersByOwner {
  const previous = current[ownerId];
  if (!previous?.open) return current;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return current;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return current;
  if (previous.url === parsed.href) return current;
  return { ...current, [ownerId]: { ...previous, url: parsed.href, artifactId: null } };
}

export function reloadBrowserState(current: BrowsersByOwner, ownerId: string): BrowsersByOwner {
  const previous = current[ownerId];
  if (!previous) return current;
  return { ...current, [ownerId]: { ...previous, reloadNonce: previous.reloadNonce + 1 } };
}

export function closeBrowserState(
  overlays: BrowsersByOwner,
  ownerId: string,
): BrowsersByOwner {
  const overlay = overlays[ownerId];
  if (!overlay?.open) {
    return overlays;
  }
  return { ...overlays, [ownerId]: { ...overlay, open: false } };
}

export function anyBrowserOverlayOpen(
  overlays: BrowsersByOwner,
): boolean {
  return Object.values(overlays).some((state) => state.open);
}

/** Marks every overlay closed. Returns the previous record when nothing changed. */
export function closeAllBrowserOverlaysState(
  overlays: BrowsersByOwner,
): BrowsersByOwner {
  let changed = false;
  const next: BrowsersByOwner = {};
  for (const [ownerId, state] of Object.entries(overlays)) {
    if (state.open) {
      next[ownerId] = { ...state, open: false };
      changed = true;
    } else {
      next[ownerId] = state;
    }
  }
  return changed ? next : overlays;
}
