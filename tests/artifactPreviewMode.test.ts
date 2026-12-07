import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h, useState } from "react";
import ArtifactPreviewMode from "../src/components/ArtifactPreviewMode";
import type { ArtifactPreviewInfo, ArtifactPreviewSettings } from "../src/lib/artifactPreview";

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
for (const key of ["window", "document", "HTMLElement", "HTMLInputElement", "Element", "Node", "DOMRect"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: clearTimeout,
  ResizeObserver: class { observe() {} disconnect() {} },
});
const { createRoot } = await import("react-dom/client");
const container = document.getElementById("root")!;
let root = createRoot(container);
const info: ArtifactPreviewInfo = { source: "/project/site/index.html", folder: "/project/site",
  settings: { staticSite: false, allowJson: false, allowNetwork: false }, remembered: false, blockedAssets: 6 };
let applied: { settings: ArtifactPreviewSettings; remember: boolean } | null = null;
function Harness({ busy = false, suggest = false }) {
  const [open, setOpen] = useState(suggest);
  return h(ArtifactPreviewMode, { info, open, onOpenChange: setOpen, busy, error: null, suggestStaticSite: suggest,
    onApply: (settings, remember) => { applied = { settings, remember }; }, });
}
const click = async (element: Element) => { await act(() => element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }))); };
afterEach(async () => { await act(() => root.unmount()); root = createRoot(container); applied = null; });
after(async () => { await act(() => root.unmount()); dom.window.close(); });

test("preview controls stage settings until Apply and disable JSON in single-file mode", async () => {
  await act(() => root.render(h(Harness)));
  await click(container.querySelector("button")!);
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.equal(document.activeElement, dialog.querySelector('input:checked'));
  const switches = dialog.querySelectorAll<HTMLButtonElement>('[role="switch"]');
  assert.equal(switches[0].disabled, true);
  await click(dialog.querySelector('input[value="site"]')!);
  assert.equal(switches[0].disabled, false);
  await click(switches[0]);
  await click(switches[2]);
  assert.equal(applied, null);
  await click([...dialog.querySelectorAll("button")].find(button => button.textContent === "Apply & reload")!);
  assert.deepEqual(applied, { settings: { staticSite: true, allowJson: true, allowNetwork: false }, remember: true });
});

test("Escape dismisses and restores focus; blocked-asset entry preselects Static site", async () => {
  await act(() => root.render(h(Harness, { suggest: true })));
  assert.equal(document.querySelector<HTMLInputElement>('input[value="site"]')!.checked, true);
  await act(async () => {
    window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 10));
  });
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, container.querySelector("button"));
});

test("applying disables all permission changes and submission", async () => {
  await act(() => root.render(h(Harness, { busy: true, suggest: true })));
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.ok([...dialog.querySelectorAll<HTMLButtonElement | HTMLInputElement>('button, input')].every(control => control.disabled));
});

test("app-level Escape dismisses only the mode popover and unregisters its handler", async () => {
  let handler: (() => boolean) | null = null;
  const register = (next: (() => boolean) | null) => { handler = next; };
  function Parent() {
    const [open, setOpen] = useState(true);
    return h(ArtifactPreviewMode, { info, open, onOpenChange: setOpen, onApply: () => {}, busy: false, error: null,
      onEscapeHandlerChange: register });
  }
  await act(() => root.render(h(Parent)));
  assert.ok(handler);
  await act(() => { assert.equal(handler!(), true); });
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(handler, null);
  assert.equal(document.activeElement, container.querySelector("button"));
});

test("Tab at the end dismisses the popover and restores the trigger", async () => {
  await act(() => root.render(h(Harness, { suggest: true })));
  const apply = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === "Apply & reload")!;
  await act(() => {
    apply.focus();
    apply.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  });
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, container.querySelector("button"));
});
