import { reconcileStartupArtifacts } from "../../lib/startupHydration";
import { useCallback, useRef, useState } from "react";
import type { SetStateAction } from "react";
import { type ArtifactTrayPosition } from "../../components/ArtifactTray";
import {
  artifactClear,
  artifactOpenExternal,
  artifactRemove,
  artifactRestore,
  artifactReveal,
} from "../../lib/api";
import type { ArtifactInfo, QmuxEvent } from "../../types";

import type { Dispatch } from "react";

// How long the artifact tray's undo footer holds the last removal.
const ARTIFACT_UNDO_MS = 10_000;

type ArtifactsOptions = {
  setError: Dispatch<SetStateAction<string | null>>;
  focusTerminalPaneAfterChromeChange: (paneId: string | null | undefined) => void;
};

export function useArtifacts({
  setError, focusTerminalPaneAfterChromeChange,
}: ArtifactsOptions) {
  // Artifact tray: files/URLs agent panes opened via `qmux open`. The backend owns
  // the durable list (oldest first); this mirror is hydrated at startup and kept
  // current by artifact.added/removed events.
  const [artifacts, setArtifacts] = useState<ArtifactInfo[]>([]);
  const startupArtifactOverridesRef = useRef<Map<string, ArtifactInfo | null> | null>(new Map());
  // The last tray removal, held for the undo footer until it times out or the
  // user restores it.
  const [artifactUndo, setArtifactUndo] = useState<ArtifactInfo | null>(null);
  const artifactUndoTimerRef = useRef<number | null>(null);
  // Per-workspace tray chrome: closed (paperclip toggle / titlebar ×), collapsed
  // to the titlebar, and the dragged position (null = default top-right anchor).
  // Unset means hidden at startup. Only live additions or the paperclip open it.
  // This is intentionally a hard cutover from pane-keyed state: every tab in a
  // workspace reads and updates the same entry.
  const [artifactTrayUiByWorkspace, setArtifactTrayUiByWorkspace] = useState<
    Record<string, { closed?: boolean; collapsed?: boolean; pos?: ArtifactTrayPosition | null }>
  >({});

  const handleArtifactEvent = useCallback((event: QmuxEvent) => {
    if (event.type === "artifact.added") {
      const artifact = event.payload.artifact as ArtifactInfo | undefined;
      if (!artifact || typeof artifact.id !== "string") {
        return;
      }
      const removedIds = new Set(
        Array.isArray(event.payload.removedIds)
          ? (event.payload.removedIds as unknown[]).filter(
              (id): id is string => typeof id === "string",
            )
          : [],
      );
      for (const id of removedIds) startupArtifactOverridesRef.current?.set(id, null);
      startupArtifactOverridesRef.current?.set(artifact.id, artifact);
      const groupId = artifact.groupId;
      if (groupId) {
        setArtifactTrayUiByWorkspace((current) =>
          current[groupId]?.closed !== undefined
            ? current
            : { ...current, [groupId]: { ...current[groupId], closed: false } },
        );
      }
      setArtifacts((current) =>
        [
          ...current.filter(
            (entry) => entry.id !== artifact.id && !removedIds.has(entry.id),
          ),
          artifact,
        ].sort((a, b) => a.createdAt - b.createdAt),
      );
      return;
    }
    if (event.type === "artifact.removed") {
      const id = event.payload.id;
      if (typeof id === "string") {
        startupArtifactOverridesRef.current?.set(id, null);
        setArtifacts((current) => current.filter((entry) => entry.id !== id));
      }
    }
  }, []);

  function clearArtifactUndoTimer() {
    if (artifactUndoTimerRef.current !== null) {
      window.clearTimeout(artifactUndoTimerRef.current);
      artifactUndoTimerRef.current = null;
    }
  }

  const removeArtifact = useCallback((artifact: ArtifactInfo) => {
    void artifactRemove(artifact.id)
      .then((removed) => {
        clearArtifactUndoTimer();
        setArtifactUndo(removed);
        artifactUndoTimerRef.current = window.setTimeout(() => {
          setArtifactUndo(null);
          artifactUndoTimerRef.current = null;
        }, ARTIFACT_UNDO_MS);
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function undoArtifactRemove() {
    if (!artifactUndo) {
      return;
    }
    clearArtifactUndoTimer();
    const restoring = artifactUndo;
    setArtifactUndo(null);
    void artifactRestore(restoring).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    );
  }

  // Clears the panel's rows only. `artifact.removed` events drop them from the
  // mirror; a pending single-row undo for this workspace is dismissed so it
  // cannot put one entry back.
  function clearGroupArtifacts(groupId: string) {
    void artifactClear(groupId)
      .then(() => {
        setArtifactUndo((current) => (current?.groupId === groupId ? null : current));
      })
      .catch((err) => setError(err instanceof Error ? err.message : String(err)));
  }


  const openArtifactExternally = useCallback((artifact: ArtifactInfo) => {
    void artifactOpenExternal(artifact.id).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    );
  }, []);

  const revealArtifact = useCallback((artifact: ArtifactInfo) => {
    void artifactReveal(artifact.id).catch((err) =>
      setError(err instanceof Error ? err.message : String(err)),
    );
  }, []);


  function artifactsForGroup(groupId: string) {
    return artifacts.filter((artifact) => artifact.groupId === groupId);
  }

  function patchArtifactTrayUi(
    workspaceId: string,
    patch: Partial<{
      closed: boolean;
      collapsed: boolean;
      pos: ArtifactTrayPosition | null;
    }>,
  ) {
    setArtifactTrayUiByWorkspace((current) => ({
      ...current,
      [workspaceId]: { ...current[workspaceId], ...patch },
    }));
  }

  function setArtifactTrayClosed(workspaceId: string, paneId: string, closed: boolean) {
    patchArtifactTrayUi(workspaceId, { closed });
    if (closed) {
      focusTerminalPaneAfterChromeChange(paneId);
    }
  }

  function hydrateArtifacts(snapshot: ArtifactInfo[] | null) {
    const overrides = startupArtifactOverridesRef.current ?? new Map();
    startupArtifactOverridesRef.current = null;
    if (snapshot) setArtifacts(reconcileStartupArtifacts(snapshot, overrides));
  }

  const hideOpenArtifactTray = useCallback((workspaceId: string) => {
    setArtifactTrayUiByWorkspace((current) => {
      const existing = current[workspaceId];
      if (existing?.closed !== false) return current;
      return { ...current, [workspaceId]: { ...existing, closed: true } };
    });
  }, []);

  return {
    artifactUndo, artifactTrayUiByWorkspace, hideOpenArtifactTray, handleArtifactEvent,
    removeArtifact, undoArtifactRemove, clearGroupArtifacts, openArtifactExternally,
    revealArtifact, artifactsForGroup, patchArtifactTrayUi, setArtifactTrayClosed,
    hydrateArtifacts,
  };
}
