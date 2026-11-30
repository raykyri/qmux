import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import AppTitlebar from "../src/components/AppTitlebar";

const dom = new JSDOM('<!doctype html><div id="root"></div>');
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "Event"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
after(() => dom.window.close());

test("Settings sits after appearance and opens directly in both workspace modes", async () => {
  const root = createRoot(document.getElementById("root")!);
  let opened = 0;
  const noop = () => {};
  try {
    for (const mode of ["terminal", "research"] as const) {
      await act(async () => root.render(h(AppTitlebar, {
        isMac: true, mode, appearance: "dark", leftSidebarCollapsed: false,
        leftSidebarToggleShortcutLabel: "⌘⇧G", shortcutHintsShown: false,
        runningResearchCount: 0, unseenResearchCount: 0, failedResearchCount: 0,
        newMenuOpen: false, newMenuTriggerRef: { current: null }, settingsOpen: false,
        onToggleNewMenu: noop, onToggleAppearance: noop, onToggleHistory: noop,
        onToggleLeftSidebar: noop, onChangeMode: noop,
        onOpenSettings: () => { opened++; },
      })));
      const theme = document.querySelector('[aria-label="Switch to light mode"]')!;
      const settings = theme.nextElementSibling as HTMLButtonElement;
      assert.equal(settings.getAttribute("aria-label"), "Settings");
      assert.equal(settings.hasAttribute("aria-haspopup"), false);
      assert.equal(document.querySelectorAll('[aria-label="Settings"]').length, 1);
      await act(async () => settings.click());
    }
    assert.equal(opened, 2);
  } finally {
    await act(async () => root.unmount());
  }
});
