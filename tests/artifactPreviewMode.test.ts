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
const info: ArtifactPreviewInfo = { source: "/project/site/index.html", folder: "~/project/site",
  settings: { staticSite: false, allowJson: false, allowNetwork: false }, remembered: false, blockedAssets: 6, networkBlocked: false };
let applied: { settings: ArtifactPreviewSettings; remember: boolean } | null = null;
function Harness({ busy = false, suggest = false }) {
  const [open, setOpen] = useState(suggest);
  return h(ArtifactPreviewMode, { info, open, onOpenChange: setOpen, busy, error: null, suggestStaticSite: suggest,
    onApply: (settings, remember) => { applied = { settings, remember }; }, });
}
const click = async (element: Element) => { await act(() => element.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }))); };
afterEach(async () => { await act(() => root.unmount()); root = createRoot(container); applied = null; });
after(async () => { await act(() => root.unmount()); dom.window.close(); });

test("static site always allows JSON and network; remember defaults on", async () => {
  await act(() => root.render(h(Harness)));
  assert.equal(container.querySelector("button")!.textContent, "View as file");
  await click(container.querySelector("button")!);
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.equal(document.activeElement, dialog.querySelector('input:checked'));
  assert.deepEqual([...dialog.querySelectorAll(".segmented-control-option")].map((option) => option.textContent),
    ["View as file", "View as site"]);
  const switchLabels = () => [...dialog.querySelectorAll<HTMLLabelElement>(".artifact-preview-mode-option")]
    .map((label) => label.textContent);
  // View as file offers only the network choice; JSON can never be read.
  assert.deepEqual(switchLabels(), ["Allow network requests", "Remember for this folder"]);
  assert.equal(dialog.querySelector<HTMLButtonElement>(`[id$="-remember"]`)!.getAttribute("aria-checked"), "true");
  await click(dialog.querySelector('input[value="site"]')!);
  assert.deepEqual(switchLabels(), ["Always use for pages in “site”"]);
  assert.equal(dialog.querySelector("select"), null);
  assert.equal(dialog.querySelector(".artifact-preview-mode-folder")!.textContent, info.folder);
  assert.equal(applied, null);
  await click([...dialog.querySelectorAll("button")].find(button => button.textContent === "Reload")!);
  assert.deepEqual(applied, { settings: { staticSite: true, allowJson: true, allowNetwork: true }, remember: true });
});

test("outside previews can explicitly load a site without saving a folder preference", async () => {
  await act(() => root.render(h(ArtifactPreviewMode, {
    info: { ...info, sessionOnly: true }, open: true, onOpenChange: () => {}, busy: false, error: null,
    onApply: (settings, remember) => { applied = { settings, remember }; },
  })));
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.equal(dialog.querySelector('[id$="-remember"]'), null);
  await click(dialog.querySelector('input[value="site"]')!);
  await click([...dialog.querySelectorAll("button")].find(button => button.textContent === "Reload")!);
  assert.deepEqual(applied, { settings: { staticSite: true, allowJson: true, allowNetwork: true }, remember: false });
});

test("single file can opt out of remembering and keeps its network choice", async () => {
  await act(() => root.render(h(Harness)));
  await click(container.querySelector("button")!);
  const dialog = document.querySelector('[role="dialog"]')!;
  await click(dialog.querySelector(`[id$="-network"]`)!);
  await click(dialog.querySelector(`[id$="-remember"]`)!);
  await click([...dialog.querySelectorAll("button")].find(button => button.textContent === "Apply & reload")!);
  assert.deepEqual(applied, { settings: { staticSite: false, allowJson: false, allowNetwork: true }, remember: false });
});

test("the banner opens a site-only modal that traps Tab and dismisses on Escape", async () => {
  await act(() => root.render(h(Harness, { suggest: true })));
  const dialog = document.querySelector('[role="dialog"][aria-modal="true"]')!;
  assert.equal(dialog.querySelector("h2")?.textContent, "View as site");
  assert.equal(dialog.querySelector("input[type=radio]"), null);
  assert.equal(dialog.querySelector('[id$="-network"]'), null);
  assert.equal(container.querySelector("button")!.getAttribute("aria-expanded"), "false");
  const remember = dialog.querySelector('[id$="-remember"]')!;
  assert.equal(document.activeElement, remember);
  const apply = [...dialog.querySelectorAll("button")].at(-1)!;
  await act(() => {
    apply.focus();
    apply.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  });
  assert.equal(document.activeElement, remember);
  await act(() => {
    remember.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(applied, null);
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
  await act(() => root.render(h(Harness)));
  await click(container.querySelector("button")!);
  const apply = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === "Apply & reload")!;
  await act(() => {
    apply.focus();
    apply.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  });
  assert.equal(document.querySelector('[role="dialog"]'), null);
  assert.equal(document.activeElement, container.querySelector("button"));
});

test("site previews can narrow a suggested project folder to the page folder", async () => {
  const settings = { staticSite: true, allowJson: true, allowNetwork: true };
  await act(() => root.render(h(ArtifactPreviewMode, {
    info: { ...info, settings, suggestedRoot: "/project" },
    open: true, suggestStaticSite: true, busy: false, error: null, onOpenChange: () => {},
    onApply: (settings, remember) => { applied = { settings, remember }; },
  })));
  const dialog = document.querySelector('[role="dialog"]')!;
  const select = dialog.querySelector("select")!;
  assert.equal(select.value, "/project");
  await act(() => {
    select.value = "";
    select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
  });
  assert.equal(select.title, info.folder);
  assert.equal(select.selectedOptions[0].textContent, info.folder);
  await click([...dialog.querySelectorAll("button")].find(button => button.textContent === "Reload")!);
  assert.deepEqual(applied, { settings, remember: true });
});

test("short site paths keep the asset root separate from the remembered page folder", async () => {
  const suggestedRoot = "/Users/dev/Code/project/worktrees/forge/forge";
  const folder = "~/Code/project/worktrees/forge/forge/mockups/onboarding";
  await act(() => root.render(h(ArtifactPreviewMode, {
    info: { ...info, folder, suggestedRoot },
    open: true, suggestStaticSite: true, busy: false, error: null, onOpenChange: () => {},
    onApply: (settings, remember) => { applied = { settings, remember }; },
  })));
  const dialog = document.querySelector('[role="dialog"]')!;
  const select = dialog.querySelector("select")!;
  assert.equal(select.selectedOptions[0].textContent, "…/forge/forge");
  assert.equal(select.title, suggestedRoot);
  assert.equal(select.options[0].textContent, "…/mockups/onboarding");
  assert.equal(dialog.querySelector(".artifact-preview-mode-option")!.textContent, "Always use for pages in “onboarding”");
  await click(dialog.querySelector('[role="switch"]')!);
  await click([...dialog.querySelectorAll("button")].find(button => button.textContent === "Reload")!);
  assert.deepEqual(applied, { settings: { staticSite: true, siteRoot: suggestedRoot, allowJson: true, allowNetwork: true }, remember: false });
});
