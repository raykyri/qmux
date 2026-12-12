import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

test("browser controller retains archived research owners and restores terminal focus on close", async () => {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    requestAnimationFrame: (callback: FrameRequestCallback) => callback(0),
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const { useBrowserController } = await import("../src/domains/browser/hooks/useBrowserController");
  const { researchBrowserOwnerId } = await import("../src/domains/browser/browserState");
  const retired: string[] = [];
  const focused: (string | null)[] = [];
  const openAtHide: boolean[] = [];
  mockIPC((command, args: any) => {
    if (command === "human_browser_generation") return 1;
    if (command === "human_browser_hide_all") openAtHide.push(browser.hasOpenBrowser());
    if (command === "human_browser_destroy") retired.push(args.request.ownerId);
    return true;
  });
  const tree = researchBrowserOwnerId("tree");
  const root = createRoot(document.getElementById("root")!);
  let browser!: ReturnType<typeof useBrowserController>;
  function Harness({ owner, removed }: { owner: string; removed: boolean }) {
    browser = useBrowserController({
      activeBrowserOwnerId: owner,
      panes: [{ id: "pane" } as import("../src/types").PaneInfo],
      agents: [], researchTrees: [],
      archivedResearchTrees: removed ? [] : [{ id: "tree" } as import("../src/types").ResearchTreeSummary],
      configRef: { current: null },
      setError: (message) => assert.fail(message),
      terminalPaneIds: () => ["pane"],
      focusTerminalPaneAfterChromeChange: (id) => focused.push(id),
      activeTerminalId: () => "pane",
    });
    return null;
  }
  const render = (owner: string, removed = false) =>
    act(async () => root.render(createElement(Harness, { owner, removed })));
  try {
    await render(tree);
    await act(async () => browser.openBrowserOverlay(tree, "https://example.org/"));
    const navigation = browser.activeBrowserProps!.navigationState;
    await render("pane");
    await act(async () => browser.openBrowserOverlay("pane", "https://example.com/"));
    assert.deepEqual(retired, []);
    await act(async () => browser.closeBrowserOverlayForPane("pane"));
    assert.deepEqual(focused, ["pane"]);
    assert.deepEqual(retired, ["pane"]);
    await render(tree);
    assert.equal(browser.activeBrowserProps!.navigationState, navigation);
    await render("pane", true);
    assert.deepEqual(retired, ["pane", tree]);
    assert.equal(browser.getBrowser(tree), undefined);
    await act(async () => browser.openBrowserOverlay("pane", "https://example.com/", true));
    await act(async () => {
      browser.closeActiveBrowserOverlay();
      assert.equal(browser.activeBrowserProps, null);
    });
    assert.deepEqual(openAtHide, [false]);
    assert.deepEqual(focused, ["pane", "pane"]);
  } finally {
    await act(async () => root.unmount());
    clearMocks();
    dom.window.close();
  }
});
