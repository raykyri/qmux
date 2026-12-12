import { useCallback, useRef, useState } from "react";
import type { SetStateAction, Dispatch } from "react";
import type { ResearchFolderScope } from "../../lib/researchScope";
import {
  createResearchFolder,
  emptyResearchFolderState,
  isEmptyResearchFolderState,
  loadResearchFolderState,
  removeTreesFromResearchFolders,
  RESEARCH_FOLDERS_STORAGE_KEY,
  toggleResearchStar,
  type ResearchFolderState,
} from "../../lib/researchFolders";
import { setResearchFolders } from "../../lib/api";

export const RESEARCH_FOLDER_SCOPE_KEY = "qmux.research-folder-scope.v1";

type ResearchFoldersOptions = {
  setResearchMultiSelectIds: Dispatch<SetStateAction<string[]>>;
};

export function useResearchFolders({
  setResearchMultiSelectIds,
}: ResearchFoldersOptions) {
  // Client-side folder grouping over the backend's flat research order.
  // The grouping is owned by the backend (state.json), hydrated in boot(). It
  // starts empty rather than reading localStorage: a stale localStorage copy is
  // only consulted once, for the one-time migration in boot().
  // Display building ignores memberships whose trees are absent, so this can
  // safely lag behind deletions performed elsewhere.
  const [researchFolderState, setResearchFolderState] =
    useState<ResearchFolderState>(emptyResearchFolderState);
  const [newResearchFolderRequest, setNewResearchFolderRequest] = useState<{
    workspaceId: string;
    treeIds: string[];
  } | null>(null);
  const researchFolderStateRef = useRef(researchFolderState);
  researchFolderStateRef.current = researchFolderState;
  // Serializes backend persists so a burst of edits lands in order and the last
  // write wins, mirroring how tree reordering chains its persistence.
  const researchFolderPersistChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const commitResearchFolderState = useCallback((next: ResearchFolderState) => {
    if (next === researchFolderStateRef.current) {
      return;
    }
    researchFolderStateRef.current = next;
    setResearchFolderState(next);
    // Optimistic locally; the durable copy lives in state.json now. A failed
    // persist keeps the in-memory grouping (the next successful edit rewrites
    // it) rather than reverting the user's action under them.
    researchFolderPersistChainRef.current = researchFolderPersistChainRef.current
      .catch(() => undefined)
      .then(() => setResearchFolders(next))
      .catch((err) => {
        console.error("failed to persist research folders", err);
      });
  }, []);

  // Which single folder the Research sidebar is scoped to. The raw stored
  // value is resolved against live research workspaces wherever it is read.
  const [researchFolderScope, setResearchFolderScope] = useState<ResearchFolderScope>(
    () => localStorage.getItem(RESEARCH_FOLDER_SCOPE_KEY),
  );
  const changeResearchFolderScope = useCallback((scope: ResearchFolderScope) => {
    setResearchFolderScope(scope);
    if (scope) {
      localStorage.setItem(RESEARCH_FOLDER_SCOPE_KEY, scope);
    } else {
      localStorage.removeItem(RESEARCH_FOLDER_SCOPE_KEY);
    }
  }, []);

  const confirmResearchFolderCreation = useCallback(
    (name: string) => {
      const request = newResearchFolderRequest;
      if (!request) {
        return;
      }
      const { state } = createResearchFolder(
        researchFolderStateRef.current,
        request.workspaceId,
        request.treeIds,
        name,
      );
      commitResearchFolderState(state);
      setResearchMultiSelectIds([]);
      setNewResearchFolderRequest(null);
    },
    [commitResearchFolderState, newResearchFolderRequest],
  );
  const toggleResearchStarFromSidebar = useCallback(
    (id: string) => {
      commitResearchFolderState(toggleResearchStar(researchFolderStateRef.current, id));
    },
    [commitResearchFolderState],
  );


  function hydrateResearchFolders(existingResearchFolders: ResearchFolderState) {
    // Adopt the backend-owned grouping. One-time migration: earlier builds
    // kept folders in localStorage. If the backend has none yet but a
    // localStorage copy survives, push it up once and clear the local key so
    // the backend becomes the sole owner; otherwise adopt the backend copy
    // and drop any now-obsolete local key.
    const legacyResearchFolders = loadResearchFolderState();
    if (
      isEmptyResearchFolderState(existingResearchFolders) &&
      !isEmptyResearchFolderState(legacyResearchFolders)
    ) {
      researchFolderStateRef.current = legacyResearchFolders;
      setResearchFolderState(legacyResearchFolders);
      researchFolderPersistChainRef.current = researchFolderPersistChainRef.current
        .catch(() => undefined)
        .then(() => setResearchFolders(legacyResearchFolders))
        .then(() => localStorage.removeItem(RESEARCH_FOLDERS_STORAGE_KEY))
        .catch((err) => {
          console.error("failed to migrate research folders", err);
        });
    } else {
      researchFolderStateRef.current = existingResearchFolders;
      setResearchFolderState(existingResearchFolders);
      if (!isEmptyResearchFolderState(legacyResearchFolders)) {
        localStorage.removeItem(RESEARCH_FOLDERS_STORAGE_KEY);
      }
    }
  }

  const removeTreeFromFolders = useCallback((treeId: string) => {
    commitResearchFolderState(
      removeTreesFromResearchFolders(researchFolderStateRef.current, [treeId]),
    );
  }, [commitResearchFolderState]);

  return {
    researchFolderState, newResearchFolderRequest, setNewResearchFolderRequest,
    researchFolderScope, changeResearchFolderScope, confirmResearchFolderCreation,
    toggleResearchStarFromSidebar, hydrateResearchFolders, removeTreeFromFolders,
  };
}
