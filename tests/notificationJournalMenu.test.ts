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
  ResizeObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
  cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
});
const { createRoot } = await import("react-dom/client");
const { default: NotificationJournalMenu } = await import("../src/components/NotificationJournalMenu");
after(() => { clearMocks(); dom.window.close(); });

test("clear all confirms, supports cancellation, and is disabled for an empty journal", async () => {
  mockIPC(() => undefined);
  const root = createRoot(document.getElementById("root")!);
  let clears = 0;
  const props = {
    entries: [{ id: "one", title: "Finished", body: "Done", tone: "info" as const, paneId: null, createdAt: 1, read: false }],
    showNotifications: true, onShowNotificationsChange: () => {}, onMarkRead: () => {},
    onMarkAllRead: () => {}, onClear: () => {}, onClearAll: () => { clears++; }, onOpenPane: () => {},
  };
  const button = (label: string, scope: ParentNode = document) =>
    Array.from(scope.querySelectorAll<HTMLButtonElement>("button")).find(b => b.textContent?.trim() === label)!;
  try {
    await act(async () => root.render(h(NotificationJournalMenu, props)));
    await act(async () => document.querySelector<HTMLButtonElement>('[aria-label="Journal"]')!.click());
    const actions = document.querySelector(".notification-journal-toolbar-actions")!;
    assert.deepEqual(Array.from(actions.querySelectorAll("button")).map(b => b.textContent?.trim()), ["Mark all read", "Clear all"]);
    await act(async () => button("Clear all", actions).click());
    assert.equal(clears, 0);
    await act(async () => button("Cancel").click());
    assert.equal(clears, 0);
    await act(async () => button("Clear all", actions).click());
    await act(async () => button("Clear all", document.querySelector(".confirm-dialog-backdrop") ?? document.querySelector('[aria-label="Clear all notifications? This cannot be undone."]')!).click());
    assert.equal(clears, 1);
    assert.equal(document.activeElement, document.querySelector('[aria-label="Journal"]'));
    await act(async () => root.render(h(NotificationJournalMenu, { ...props, entries: [] })));
    assert.equal(button("Clear all", actions).disabled, true);
  } finally {
    await act(async () => root.unmount());
  }
});
