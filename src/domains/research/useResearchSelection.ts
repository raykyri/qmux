import { useCallback, useRef, useState } from "react";
import type { ResearchVisibilityFilter } from "../../components/research/ResearchSidebarSection";
import type { ResearchTreeDetail } from "../../types";

const RESEARCH_VISIBILITY_FILTER_KEY = "qmux.research-visibility-filter.v1";
const LEGACY_SHOW_ARCHIVED_RESEARCH_KEY = "qmux.show-archived-research.v1";
export const ACTIVE_RESEARCH_PANE_KEY = "qmux.active-research-pane.v1";
export const ACTIVE_RESEARCH_TREE_KEY = "qmux.active-research-tree.v1";

export function useResearchSelection() {
  const [activeResearchTreeId, setActiveResearchTreeId] = useState<string | null>(null);
  const activeResearchTreeIdRef = useRef(activeResearchTreeId);
  const researchDetailRequestSeqRef = useRef(0);

  activeResearchTreeIdRef.current = activeResearchTreeId;
  const [activeResearchPaneId, setActiveResearchPaneId] = useState<string | null>(() =>
    localStorage.getItem(ACTIVE_RESEARCH_PANE_KEY),
  );
  const activeResearchPaneIdRef = useRef(activeResearchPaneId);
  activeResearchPaneIdRef.current = activeResearchPaneId;

  // Sidebar multi-selection (shift/meta click). Pruned against the scoped
  // active list where it is consumed, so stale ids drop out on their own.
  const [researchMultiSelectIds, setResearchMultiSelectIds] = useState<string[]>([]);

  const [researchVisibilityFilter, setResearchVisibilityFilter] =
    useState<ResearchVisibilityFilter>(() => {
      const stored = localStorage.getItem(RESEARCH_VISIBILITY_FILTER_KEY);
      if (stored === "active" || stored === "archived" || stored === "all") {
        return stored;
      }
      return localStorage.getItem(LEGACY_SHOW_ARCHIVED_RESEARCH_KEY) === "true"
        ? "all"
        : "active";
    });
  const changeResearchVisibilityFilter = useCallback((filter: ResearchVisibilityFilter) => {
    setResearchVisibilityFilter(filter);
    localStorage.setItem(RESEARCH_VISIBILITY_FILTER_KEY, filter);
  }, []);

  const [activeResearchDetail, setActiveResearchDetail] = useState<ResearchTreeDetail | null>(null);
  const activeResearchDetailRef = useRef(activeResearchDetail);
  activeResearchDetailRef.current = activeResearchDetail;

  // Why activeResearchDetail is null after a failed tree fetch. Without it the
  // document shows an unexplained spinner forever: the content effect can't
  // run (no detail-derived node id), so no in-document retry can recover.
  const [activeResearchDetailError, setActiveResearchDetailError] = useState<string | null>(null);

  return {
    activeResearchTreeId, setActiveResearchTreeId, activeResearchTreeIdRef,
    researchDetailRequestSeqRef, activeResearchPaneId, setActiveResearchPaneId,
    activeResearchPaneIdRef, researchMultiSelectIds, setResearchMultiSelectIds,
    researchVisibilityFilter, changeResearchVisibilityFilter, activeResearchDetail,
    setActiveResearchDetail, activeResearchDetailRef, activeResearchDetailError,
    setActiveResearchDetailError,
  };
}
