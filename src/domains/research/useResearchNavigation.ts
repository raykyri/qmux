import type { ResearchFolderScope } from "../../lib/researchScope";
import {
  ACTIVE_RESEARCH_TREE_KEY,
  ACTIVE_RESEARCH_PANE_KEY,
  type useResearchSelection,
} from "./useResearchSelection";
import { useCallback, useEffect, useRef, useState } from "react";
import { reconcileResearchTreeDetail } from "../../lib/researchSnapshots";
import { isEditableTarget, IS_MAC } from "../../lib/appHelpers";
import {
  initResearchWorkspaceHistory,
  pruneResearchWorkspaceHistory,
  pushResearchWorkspaceHistory,
  researchWorkspaceHistoryBack,
  researchWorkspaceHistoryForward,
  type ResearchWorkspaceVisit,
} from "../../lib/researchHistory";
import { researchNavigationStore, saveResearchNavigation } from "../../lib/researchNavigation";
import type { SidebarMode } from "../../lib/sidebarMode";
import { getResearchTree } from "../../lib/api";
import type { RecentResearchQuery, ResearchTreeSummary } from "../../types";

import type { RefObject } from "react";

type ResearchNavigationOptions = {
  researchSelection: ReturnType<typeof useResearchSelection>;
  journalOpen: boolean;
  journalOpenRef: RefObject<boolean>;
  setJournalOpen: (open: boolean) => void;
  archivedResearchTreesRef: RefObject<ResearchTreeSummary[]>;
  changeResearchFolderScope: (scope: ResearchFolderScope) => void;
  sidebarModeRef: RefObject<SidebarMode>;
  activeSurfaceRef: RefObject<"research" | "pane">;
  setActiveSurface: (surface: "pane" | "research") => void;
  setSidebarMode: (mode: SidebarMode) => void;
  newDocumentOpenRef: RefObject<boolean>;
  dismissPristineNewDocumentComposer: () => void;
  researchScopeRef: RefObject<ResearchFolderScope>;
  markVisibleResearchTreeViewed: (treeId: string, options: { force: true }) => Promise<void>;
};

export function useResearchNavigation({
  researchSelection, journalOpen, journalOpenRef, setJournalOpen, archivedResearchTreesRef,
  changeResearchFolderScope, sidebarModeRef, activeSurfaceRef, setActiveSurface, setSidebarMode,
  newDocumentOpenRef, dismissPristineNewDocumentComposer, researchScopeRef,
  markVisibleResearchTreeViewed,
}: ResearchNavigationOptions) {
  const {
    setActiveResearchTreeId, activeResearchTreeIdRef, researchDetailRequestSeqRef,
    setActiveResearchPaneId, activeResearchPaneIdRef, setResearchMultiSelectIds,
    changeResearchVisibilityFilter, setActiveResearchDetail, setActiveResearchDetailError,
  } = researchSelection;
  const [researchWorkspaceHistory, setResearchWorkspaceHistory] = useState(() =>
    initResearchWorkspaceHistory(
      journalOpen
        ? { kind: "journal" }
        : { kind: "feed" },
    ),
  );
  const researchWorkspaceHistoryRef = useRef(researchWorkspaceHistory);
  researchWorkspaceHistoryRef.current = researchWorkspaceHistory;

  const recordResearchDocument = useCallback((treeId: string) => {
    setResearchWorkspaceHistory((current) => {
      const seeded =
        current.index < 0
          ? initResearchWorkspaceHistory({ kind: "feed" })
          : current;
      const next = pushResearchWorkspaceHistory(seeded, {
        kind: "document",
        treeId,
      });
      researchWorkspaceHistoryRef.current = next;
      return next;
    });
  }, []);

  const pruneResearchVisits = useCallback((treeIds: string[], deletingActive: boolean) => {
    if (!treeIds.length) return;
    setResearchWorkspaceHistory((current) => {
      let next = current;
      for (const id of treeIds) next = pruneResearchWorkspaceHistory(next, id);
      if (deletingActive) next = pushResearchWorkspaceHistory(next, { kind: "feed" });
      researchWorkspaceHistoryRef.current = next;
      return next;
    });
  }, []);

  const selectResearchTree = useCallback(async (treeId: string) => {
    const requestSeq = researchDetailRequestSeqRef.current + 1;
    researchDetailRequestSeqRef.current = requestSeq;
    dismissPristineNewDocumentComposer();
    setSidebarMode("research");
    setActiveSurface("research");
    setJournalOpen(false);
    // A single selection always dissolves a sidebar multi-selection; leaving
    // it standing would keep the placeholder covering the opened document.
    setResearchMultiSelectIds([]);
    activeResearchPaneIdRef.current = null;
    setActiveResearchPaneId(null);
    localStorage.removeItem(ACTIVE_RESEARCH_PANE_KEY);
    activeResearchTreeIdRef.current = treeId;
    setActiveResearchTreeId(treeId);
    localStorage.setItem(ACTIVE_RESEARCH_TREE_KEY, treeId);
    // Keep the current document visible while refreshing a repeated selection.
    setActiveResearchDetail((current) => current?.tree.id === treeId ? current : null);
    setActiveResearchDetailError(null);
    try {
      const detail = await getResearchTree(treeId);
      if (
        researchDetailRequestSeqRef.current === requestSeq &&
        activeResearchTreeIdRef.current === treeId
      ) {
        setActiveResearchDetail((current) =>
          reconcileResearchTreeDetail(current, detail),
        );
        // Selection can arrive from outside the scoped sidebar (archive
        // restore, a remembered tree on mode switch). Follow it with the
        // folder scope, or the document would show a tree the sidebar
        // doesn't list — with nothing highlighted anywhere.
        if (researchScopeRef.current !== detail.tree.workspaceId) {
          changeResearchFolderScope(detail.tree.workspaceId);
        }
        void markVisibleResearchTreeViewed(treeId, { force: true }).catch(() => undefined);
      }
    } catch (err) {
      // Surfaced inside the document (with a working Retry) rather than as a
      // global banner: without detail the document has no node to load, so
      // the error and its recovery belong where the user is looking.
      if (
        researchDetailRequestSeqRef.current === requestSeq &&
        activeResearchTreeIdRef.current === treeId
      ) {
        setActiveResearchDetail(null);
        setActiveResearchDetailError(err instanceof Error ? err.message : String(err));
      }
    }
  }, [
    changeResearchFolderScope,
    dismissPristineNewDocumentComposer,
    markVisibleResearchTreeViewed,
    setJournalOpen,
    setSidebarMode,
  ]);
  const recordResearchWorkspaceVisit = useCallback((visit: ResearchWorkspaceVisit) => {
    setResearchWorkspaceHistory((current) => {
      const next = pushResearchWorkspaceHistory(current, visit);
      researchWorkspaceHistoryRef.current = next;
      return next;
    });
  }, []);
  const navigateToResearchDocument = useCallback(
    (treeId: string) => {
      recordResearchDocument(treeId);
      void selectResearchTree(treeId);
    },
    [recordResearchDocument, selectResearchTree],
  );
  const openRecentResearchQuery = useCallback(
    (query: RecentResearchQuery) => {
      const navigationStore = researchNavigationStore();
      const navigation = navigationStore[query.treeId] ?? { scrollByNode: {} };
      navigation.selectedNodeId = query.nodeId;
      navigationStore[query.treeId] = navigation;
      saveResearchNavigation();
      if (archivedResearchTreesRef.current.some((tree) => tree.id === query.treeId)) {
        changeResearchVisibilityFilter("all");
      }
      navigateToResearchDocument(query.treeId);
    },
    [changeResearchVisibilityFilter, navigateToResearchDocument],
  );

  const retryActiveResearchDetail = useCallback(() => {
    const treeId = activeResearchTreeIdRef.current;
    if (treeId) {
      void selectResearchTree(treeId);
    }
  }, [selectResearchTree]);
  const focusResearchHome = useCallback(() => {
    // Invalidate a tree request that may still be landing while Home is
    // selected; otherwise its detail can repaint behind the launcher.
    researchDetailRequestSeqRef.current += 1;
    dismissPristineNewDocumentComposer();
    setSidebarMode("research");
    setActiveSurface("research");
    setJournalOpen(false);
    setResearchMultiSelectIds([]);
    activeResearchPaneIdRef.current = null;
    setActiveResearchPaneId(null);
    localStorage.removeItem(ACTIVE_RESEARCH_PANE_KEY);
    activeResearchTreeIdRef.current = null;
    setActiveResearchTreeId(null);
    setActiveResearchDetail(null);
    setActiveResearchDetailError(null);
    localStorage.removeItem(ACTIVE_RESEARCH_TREE_KEY);
  }, [dismissPristineNewDocumentComposer, setActiveSurface, setJournalOpen, setSidebarMode]);
  // Opening the journal clears the selected document just like returning home.
  const showJournal = useCallback(() => {
    // The Journal is a peer page of a research document, not an overlay on one:
    // opening it drops the tree selection the way Home does, so the sidebar
    // never shows a selected row behind the tab that is actually forward.
    researchDetailRequestSeqRef.current += 1;
    dismissPristineNewDocumentComposer();
    setSidebarMode("research");
    setActiveSurface("research");
    setResearchMultiSelectIds([]);
    activeResearchPaneIdRef.current = null;
    setActiveResearchPaneId(null);
    localStorage.removeItem(ACTIVE_RESEARCH_PANE_KEY);
    activeResearchTreeIdRef.current = null;
    setActiveResearchTreeId(null);
    setActiveResearchDetail(null);
    setActiveResearchDetailError(null);
    localStorage.removeItem(ACTIVE_RESEARCH_TREE_KEY);
    setJournalOpen(true);
  }, [dismissPristineNewDocumentComposer, setActiveSurface, setJournalOpen, setSidebarMode]);
  const openJournal = useCallback(() => {
    const treeId = activeResearchTreeIdRef.current;
    setResearchWorkspaceHistory((current) => {
      const seeded =
        current.index < 0 && !treeId
          ? initResearchWorkspaceHistory({ kind: "feed" })
          : current;
      const withDocument = treeId
        ? pushResearchWorkspaceHistory(seeded, { kind: "document", treeId })
        : seeded;
      const next = pushResearchWorkspaceHistory(withDocument, { kind: "journal" });
      researchWorkspaceHistoryRef.current = next;
      return next;
    });
    showJournal();
  }, [showJournal]);
  const applyResearchWorkspaceVisit = useCallback(
    (visit: ResearchWorkspaceVisit) => {
      if (visit.kind === "feed") {
        focusResearchHome();
        return;
      }
      if (visit.kind === "journal") {
        showJournal();
        return;
      }
      void selectResearchTree(visit.treeId);
    },
    [focusResearchHome, selectResearchTree, showJournal],
  );
  const goResearchWorkspaceBack = useCallback(() => {
    const step = researchWorkspaceHistoryBack(researchWorkspaceHistoryRef.current);
    if (!step) {
      return;
    }
    researchWorkspaceHistoryRef.current = step.history;
    setResearchWorkspaceHistory(step.history);
    applyResearchWorkspaceVisit(step.visit);
  }, [applyResearchWorkspaceVisit]);
  const goResearchWorkspaceForward = useCallback(() => {
    const step = researchWorkspaceHistoryForward(researchWorkspaceHistoryRef.current);
    if (!step) {
      return;
    }
    researchWorkspaceHistoryRef.current = step.history;
    setResearchWorkspaceHistory(step.history);
    applyResearchWorkspaceVisit(step.visit);
  }, [applyResearchWorkspaceVisit]);
  useEffect(() => {
    const isOnResearchFeed = () =>
      sidebarModeRef.current === "research" &&
      activeSurfaceRef.current === "research" &&
      activeResearchTreeIdRef.current === null &&
      !journalOpenRef.current &&
      !newDocumentOpenRef.current;
    const hasOpenOverlay = () =>
      Boolean(
        document.querySelector(
          '[role="dialog"], [role="menu"], [role="listbox"], .modal-backdrop, .popover-surface',
        ),
      );
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || !isOnResearchFeed() || hasOpenOverlay()) {
        return;
      }
      const editable = isEditableTarget(event.target);
      const mod = IS_MAC ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
      const isBack =
        (mod && !event.altKey && !event.shiftKey && event.code === "BracketLeft") ||
        (!editable && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.altKey && event.key === "ArrowLeft");
      const isForward =
        (mod && !event.altKey && !event.shiftKey && event.code === "BracketRight") ||
        (!editable && !event.metaKey && !event.ctrlKey && !event.shiftKey && event.altKey && event.key === "ArrowRight");
      if (isBack) {
        event.preventDefault();
        goResearchWorkspaceBack();
      } else if (isForward) {
        event.preventDefault();
        goResearchWorkspaceForward();
      }
    };
    const handleMouseUp = (event: MouseEvent) => {
      if (!isOnResearchFeed() || hasOpenOverlay()) {
        return;
      }
      if (event.button === 3) {
        event.preventDefault();
        goResearchWorkspaceBack();
      } else if (event.button === 4) {
        event.preventDefault();
        goResearchWorkspaceForward();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("mouseup", handleMouseUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("mouseup", handleMouseUp);
    };
  }, [goResearchWorkspaceBack, goResearchWorkspaceForward]);

  return {
    researchWorkspaceHistory, recordResearchDocument, pruneResearchVisits, selectResearchTree,
    recordResearchWorkspaceVisit, navigateToResearchDocument, openRecentResearchQuery,
    retryActiveResearchDetail, focusResearchHome, openJournal, goResearchWorkspaceBack,
    goResearchWorkspaceForward,
  };
}
