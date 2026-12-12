import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

test("a late research detail cannot replace the newer selection or change its folder", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  });
  Object.defineProperty(globalThis, "localStorage", { value: dom.window.localStorage, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const { useResearchSelection } = await import("../src/domains/research/useResearchSelection");
  const { useResearchNavigation } = await import("../src/domains/research/useResearchNavigation");
  const root = createRoot(document.getElementById("root")!);
  let selection!: ReturnType<typeof useResearchSelection>;
  let navigation!: ReturnType<typeof useResearchNavigation>;
  const viewed: string[] = [];
  const folders: (string | null)[] = [];
  const detail = (id: string) => ({ tree: { id, workspaceId: id }, nodes: [] });
  let release!: (value: ReturnType<typeof detail>) => void;
  const delayed = new Promise<ReturnType<typeof detail>>((resolve) => { release = resolve; });
  mockIPC((command, args: any) => {
    assert.equal(command, "get_research_tree");
    return args.treeId === "first" ? delayed : detail(args.treeId);
  });
  function Harness() {
    selection = useResearchSelection();
    navigation = useResearchNavigation({
      researchSelection: selection, journalOpen: false, journalOpenRef: { current: false },
      archivedResearchTreesRef: { current: [] }, researchScopeRef: { current: null },
      sidebarModeRef: { current: "research" }, activeSurfaceRef: { current: "research" },
      newDocumentOpenRef: { current: false }, setJournalOpen: () => {},
      setSidebarMode: () => {}, setActiveSurface: () => {}, dismissPristineNewDocumentComposer: () => {},
      markVisibleResearchTreeViewed: async (id) => { viewed.push(id); },
      changeResearchFolderScope: (id) => { folders.push(id); },
    });
    return null;
  }
  try {
    await act(() => root.render(createElement(Harness)));
    await act(async () => {
      navigation.navigateToResearchDocument("first");
      navigation.navigateToResearchDocument("second");
    });
    await act(async () => release(detail("first")));
    assert.equal(selection.activeResearchDetail?.tree.id, "second");
    assert.deepEqual(viewed, ["second"]);
    assert.deepEqual(folders, ["second"]);
    await act(() => navigation.pruneResearchVisits(["first", "second"], true));
    assert.deepEqual(navigation.researchWorkspaceHistory.entries, [{ kind: "feed" }]);
  } finally {
    await act(() => root.unmount());
    clearMocks();
    dom.window.close();
  }
});
