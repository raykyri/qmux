import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

const dom = new JSDOM('<!doctype html><div id="root"></div>', {
  url: "http://localhost",
  pretendToBeVisual: true,
});
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "DOMRect"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  ResizeObserver: class {
    observe() {}
    disconnect() {}
  },
});
dom.window.HTMLElement.prototype.getBoundingClientRect = () => new DOMRect(0, 0, 800, 600);
const { createRoot } = await import("react-dom/client");
const { default: BrowserSurface } = await import("../src/domains/browser/components/BrowserSurface");
const { hideAllHumanBrowsers } = await import("../src/lib/api");
const container = document.getElementById("root")!;
let root = createRoot(container);

const props = {
  paneId: "pane-a",
  url: "https://example.com/",
  reloadNonce: 0,
  navigationState: { settledRevision: null as number | null, acknowledgedRevision: 0 },
  sandbox: false,
  bodyFontId: "system",
  initialPreviewScroll: null,
  fullWidth: false,
  occluded: false,
  geometryRevision: 0,
  onNavigate: () => {},
  onLocationChange: () => {},
  onPreviewScroll: () => {},
  onRefresh: () => {},
  onOpenExternal: () => {},
  onClose: () => {},
  onResize: () => {},
  onFullWidthChange: () => {},
};

async function eventually(predicate: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) {
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 10)); });
  }
  assert.ok(predicate(), "browser operation did not complete");
}

afterEach(async () => {
  await act(() => root.unmount());
  await hideAllHumanBrowsers();
  clearMocks();
  props.navigationState.settledRevision = null;
  props.navigationState.acknowledgedRevision = 0;
  root = createRoot(container);
});
after(async () => {
  await act(() => root.unmount());
  dom.window.close();
});

function stalledCreation() {
  let release!: () => void;
  const creation = new Promise<void>(resolve => { release = resolve; });
  let creating = false;
  let first = true;
  let busyAttempts = 0;
  let visible = false;
  let shows = 0;
  let shownUrl: string | null = null;
  mockIPC(async (command, args) => {
    if (command === "human_browser_generation") return 1;
    if (command === "human_browser_hide_all") {
      visible = false;
      return true;
    }
    if (command === "human_browser_sync") {
      const request = (args as { request: { visible: boolean; url: string } }).request;
      if (!request.visible) {
        visible = false;
        return { applied: true, snapshot: null };
      }
      shows += 1;
      if (first) {
        first = false;
        creating = true;
        await creation;
        creating = false;
        return { applied: false, snapshot: null };
      }
      if (creating) {
        busyAttempts += 1;
        throw new Error("human browser lifecycle is busy; retry the request");
      }
      visible = true;
      shownUrl = request.url;
      return { applied: true, snapshot: null };
    }
    if (command === "human_browser_snapshot") return null;
    return undefined;
  });
  return {
    release,
    isCreating: () => creating,
    isVisible: () => visible,
    busyAttempts: () => busyAttempts,
    shows: () => shows,
    shownUrl: () => shownUrl,
  };
}

async function reopenDuringCreation(backend: ReturnType<typeof stalledCreation>) {
  await act(() => root.render(h(BrowserSurface, props)));
  await eventually(backend.isCreating);
  await act(async () => {
    await hideAllHumanBrowsers();
    root.render(null);
  });
  await act(() => root.render(h(BrowserSurface, props)));
  await eventually(() => backend.busyAttempts() >= 5);
}

test("reopening recovers when old native creation outlasts the short busy retry", async () => {
  const backend = stalledCreation();
  await reopenDuringCreation(backend);
  await act(async () => { backend.release(); });
  await eventually(backend.isVisible);
  assert.equal(container.querySelector(".browser-overlay-native-slot")?.textContent, "");
});

test("unmount cancels a deferred retry after reopening during native creation", async () => {
  const backend = stalledCreation();
  await reopenDuringCreation(backend);
  await act(() => root.render(null));
  const shows = backend.shows();
  await act(async () => {
    backend.release();
    await new Promise(resolve => setTimeout(resolve, 600));
  });
  assert.equal(backend.shows(), shows);
  assert.equal(backend.isVisible(), false);
});

test("a newer navigation can recover immediately and cancels the deferred retry", async () => {
  const backend = stalledCreation();
  await reopenDuringCreation(backend);
  await act(async () => { backend.release(); });
  const url = "https://example.com/new";
  await act(() => root.render(h(BrowserSurface, { ...props, url, reloadNonce: 1 })));
  await eventually(backend.isVisible);
  assert.equal(backend.shownUrl(), url);
  const shows = backend.shows();
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 600)); });
  assert.equal(backend.shows(), shows);
});


test("protected previews use an isolated native child and preserve preview font and scroll inputs", async () => {
  const requests: any[] = [];
  mockIPC((command, args: any) => {
    if (command === "human_browser_generation") return 1;
    if (command === "human_browser_sync") {
      requests.push(args.request);
      return { applied: true, snapshot: null };
    }
    if (command === "plugin:event|listen") return 1;
    if (command === "human_browser_hide_all") return true;
    return null;
  });
  const token = "a".repeat(64);
  const url = `http://${token.slice(0, 32)}.localhost:8123/${token}/tmp/report.html`;
  const scroll = { url, x: 0, y: 120 };
  await act(() => root.render(h(BrowserSurface, { ...props, url, sandbox: true, bodyFontId: "inter", initialPreviewScroll: scroll })));
  await eventually(() => requests.some(request => request.visible));
  assert.equal(container.querySelector("iframe"), null);
  assert.ok(container.querySelector(".browser-overlay-native-slot"));
  const request = requests.find(request => request.visible);
  assert.equal(new URL(request.url).searchParams.get("qmux-body-font"), "inter");
  assert.deepEqual(request.previewScroll, scroll);
});

test("opening and reopening the browser focuses and selects the address", async () => {
  mockIPC(() => undefined);
  for (const url of [null, "https://example.com/"]) {
    await act(() => root.render(h(BrowserSurface, { ...props, url })));
    const address = container.querySelector<HTMLInputElement>('[aria-label="Address"]')!;
    assert.equal(document.activeElement, address);
    assert.equal(address.selectionStart, 0);
    assert.equal(address.selectionEnd, address.value.length);
    await act(() => root.render(null));
  }
});

test("link menus beside the browser preserve its page; overlapping menus hide and restore it", async () => {
  const requests: { visible: boolean }[] = [];
  mockIPC((command, args: any) => {
    if (command === "human_browser_generation") return 1;
    if (command === "human_browser_sync") {
      requests.push(args.request);
      return { applied: true, snapshot: null };
    }
    if (command === "plugin:event|listen") return 1;
    if (command === "human_browser_hide_all") return true;
    return null;
  });
  await act(() => root.render(h(BrowserSurface, { ...props, occludingRect: new DOMRect(810, 50, 230, 200) })));
  await eventually(() => requests.some(request => request.visible));
  assert.ok(requests.every(request => request.visible), "a menu in the right pane must not hide the page");
  await act(() => root.render(h(BrowserSurface, { ...props, occludingRect: new DOMRect(750, 50, 230, 200) })));
  await eventually(() => requests.at(-1)?.visible === false);
  await act(() => root.render(h(BrowserSurface, { ...props, occludingRect: null })));
  await eventually(() => requests.at(-1)?.visible === true);
});

test("artifact policy toolbar hides capability URLs and ignores Apply after unmount", async () => {
  const token = "b".repeat(64);
  const url = `http://${token.slice(0, 32)}.localhost:8123/${token}/project/site/index.html`;
  let resolveApply!: (url: string) => void;
  const apply = new Promise<string>(resolve => { resolveApply = resolve; });
  let applying = false;
  const navigations: string[] = [];
  let appliedRoot: string | undefined;
  mockIPC((command, args) => {
    if (command === "artifact_preview_info") return { source: "/project/site/index.html", folder: "/project/site",
      suggestedRoot: "/project", blockedPaths: ["assets/", "site/", "ui/", "vendor/"], blockedStylesAndScripts: true,
      settings: { staticSite: false, allowJson: false, allowNetwork: false }, remembered: false, blockedAssets: 6, networkBlocked: false };
    if (command === "artifact_preview_configure") {
      appliedRoot = (args as { settings: { siteRoot: string } }).settings.siteRoot;
      applying = true;
      return apply;
    }
    if (command === "human_browser_generation") return 1;
    if (command === "human_browser_sync") return { applied: true, snapshot: null };
    if (command === "plugin:event|listen") return 1;
    if (command === "human_browser_hide_all") return true;
    return null;
  });
  await act(() => root.render(h(BrowserSurface, { ...props, url, sandbox: true, onNavigate: (next: string) => navigations.push(next) })));
  await eventually(() => Boolean(container.querySelector(".browser-preview-blocked")));
  assert.equal(container.querySelector<HTMLInputElement>('[aria-label="Address"]')!.value, "/project/site/index.html");
  const banner = container.querySelector(".browser-preview-blocked")!;
  const action = banner.querySelector("button")!;
  assert.equal(action.textContent, "View as site...");
  assert.equal(banner.querySelector("strong")?.textContent, "Some styles and scripts were blocked");
  assert.deepEqual([...banner.querySelectorAll(".browser-preview-path")].map(el => el.textContent),
    ["assets/", "site/", "ui/", "project"]);
  assert.equal(banner.querySelector("code"), null);
  await act(() => action.click());
  const modal = document.querySelector('[role="dialog"][aria-modal="true"]')!;
  assert.equal(modal.querySelector("input[type=radio]"), null);
  assert.equal(document.activeElement, modal.querySelector("select"));
  await act(() => [...modal.querySelectorAll("button")].find(button => button.textContent === "Cancel")!.click());
  assert.equal(document.activeElement, action);
  assert.equal(document.querySelector('[role="dialog"]'), null);
  await act(() => action.click());
  assert.equal(document.querySelector<HTMLSelectElement>('[role="dialog"] select')!.value, "/project");
  assert.equal(document.querySelector('[role="dialog"]')!.textContent!.includes("WebSockets"), false);
  assert.equal(applying, false);
  await act(() => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find(button => button.textContent === "Apply & reload")!.click());
  assert.equal(applying, true);
  assert.equal(appliedRoot, "/project");
  await act(() => root.render(null));
  await act(async () => { resolveApply(url + "?new-origin"); await apply; });
  assert.deepEqual(navigations, []);
});

test("artifact address bar stays editable and survives same-origin navigation", async () => {
  const token = "c".repeat(64);
  const origin = `http://${token.slice(0, 32)}.localhost:8123`;
  const url = `${origin}/${token}/project/site/index.html`;
  let networkBlocked = false;
  const infoRequests: string[] = [];
  const navigations: string[] = [];
  mockIPC((command, args) => {
    if (command === "artifact_preview_info") {
      const requested = (args as { url: string }).url;
      infoRequests.push(requested);
      return { source: requested.endsWith("#part") ? "/project/site/index.html#part" : "/project/site/index.html",
        folder: "~/project/site", settings: { staticSite: false, allowJson: false, allowNetwork: false },
        remembered: false, blockedAssets: 0, networkBlocked };
    }
    if (command === "human_browser_generation") return 1;
    if (command === "human_browser_sync") return { applied: true, snapshot: null };
    if (command === "plugin:event|listen") return 1;
    if (command === "human_browser_hide_all") return true;
    return null;
  });
  const render = (next: string) => root.render(h(BrowserSurface, { ...props, url: next, sandbox: true,
    onNavigate: (target: string) => navigations.push(target) }));
  await act(() => render(url));
  const address = () => container.querySelector<HTMLInputElement>('[aria-label="Address"]')!;
  await eventually(() => address().value === "/project/site/index.html");
  assert.equal(address().readOnly, false);
  assert.equal(container.querySelector(".browser-preview-blocked"), null);

  await act(() => { address().form!.requestSubmit(); });
  assert.deepEqual(navigations, []);

  networkBlocked = true;
  await act(() => render(`${url}#part`));
  assert.notEqual(address().value, `${url}#part`);
  await eventually(() => infoRequests.at(-1) === `${url}#part`);
  await eventually(() => address().value === "/project/site/index.html#part");
  assert.equal(container.querySelector(".browser-preview-blocked span")!.textContent, "Network requests blocked");

  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  await act(() => {
    setter.call(address(), "localhost:5173");
    address().dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  });
  assert.equal(address().value, "localhost:5173");
  await act(() => { address().form!.requestSubmit(); });
  assert.deepEqual(navigations, ["localhost:5173"]);
});

test("changing browser geometry keeps the toolbar and native page mounted", async () => {
  const requests: { visible: boolean; x: number; navigationRevision: number }[] = [];
  mockIPC((command, args: any) => {
    if (command === "human_browser_generation") return 1;
    if (command === "human_browser_sync") {
      requests.push(args.request);
      return { applied: true, snapshot: null };
    }
    if (command === "plugin:event|listen") return 1;
    if (command === "human_browser_hide_all") return true;
    return null;
  });
  await act(() => root.render(h(BrowserSurface, props)));
  await eventually(() => requests.length > 0);
  const address = container.querySelector('[aria-label="Address"]');
  const body = container.querySelector<HTMLElement>(".browser-overlay-body")!;
  body.getBoundingClientRect = () => new DOMRect(100, 0, 800, 600);
  await act(() => root.render(h(BrowserSurface, {
    ...props, fullWidth: true, geometryRevision: 1,
  })));
  await eventually(() => requests.at(-1)?.x === 100);
  assert.equal(container.querySelector('[aria-label="Address"]'), address);
  assert.equal(container.querySelector(".browser-overlay-body"), body);
  assert.equal(container.querySelector(".browser-overlay-resize-border"), null);
  assert.ok(requests.every(request =>
    request.visible && request.navigationRevision === requests[0].navigationRevision,
  ));
});
