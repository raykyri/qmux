import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

const dom = new JSDOM('<!doctype html><div id="root"></div>', { pretendToBeVisual: true });
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "Event", "KeyboardEvent", "DOMRect"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
});
const { createRoot } = await import("react-dom/client");
const { default: FileMatchMenu } = await import("../src/components/FileMatchMenu");
after(() => { clearMocks(); dom.window.close(); });

test("a miss expands on request, labels branches and selects an absolute path", async () => {
  const trigger = document.body.appendChild(document.createElement("button"));
  let selected = "";
  let dismissed = false;
  let searches = 0;
  mockIPC((command, args) => {
    assert.equal(command, "browser_open_local_path");
    assert.equal((args as Record<string, unknown>).allWorktrees, true);
    searches++;
    return {
      disposition: "choices",
      choices: {
        groups: [
          { root: "/project/current", branch: "feature", current: true, paths: ["/project/current/dev/a.html"] },
          { root: "/project/other", branch: "other", current: false, paths: ["/project/other/dev/a.html"] },
        ],
        canExpand: false,
        incomplete: false,
      },
    };
  });
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(() => root.render(h(FileMatchMenu, {
      match: {
        trigger, paneId: "pane", name: "a.html",
        choices: { groups: [], canExpand: true, incomplete: false },
      },
      onSelect: (path: string) => { selected = path; },
      onClose: () => { dismissed = true; },
    })));
    assert.equal(searches, 0);
    assert.match(document.body.textContent!, /File not found/);
    assert.equal(document.activeElement?.textContent, "Search all worktrees");
    await act(async () => (document.activeElement as HTMLElement).click());
    assert.equal(searches, 1);
    assert.equal(document.activeElement?.textContent, "dev/a.html");
    assert.equal(document.activeElement?.parentElement?.getAttribute("aria-label"), "feature, current");
    const key = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    key("ArrowDown");
    (document.activeElement as HTMLElement).click();
    assert.equal(selected, "/project/other/dev/a.html");
    key("Tab");
    assert.ok(dismissed);
    assert.equal(document.activeElement, trigger);
  } finally {
    await act(() => root.unmount());
    trigger.remove();
  }
});
