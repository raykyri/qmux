import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { DirectoryHistoryPage, DirectoryHistoryRequest } from "../src/types";

const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: "http://localhost" });
Object.defineProperty(globalThis, "window", { value: dom.window, configurable: true });
Object.defineProperty(globalThis, "document", { value: dom.window.document, configurable: true });
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import("react-dom/client");
const { useDirectoryHistory, clearDirectoryHistoryCacheForCwd } = await import("../src/lib/directoryHistory");
let root = createRoot(document.getElementById("root")!);
let result: ReturnType<typeof useDirectoryHistory>;
let pending: { request: DirectoryHistoryRequest; resolve: (page: DirectoryHistoryPage) => void }[] = [];
function Harness({ query, enabled = true }: { query: string; enabled?: boolean }) {
  result = useDirectoryHistory({ cwd: "/review", adapter: "all", query, enabled });
  return null;
}
function setup() {
  mockIPC((command, args) => {
    assert.equal(command, "list_directory_history");
    return new Promise<DirectoryHistoryPage>((resolve) => {
      pending.push({ request: (args as { request: DirectoryHistoryRequest }).request, resolve });
    });
  });
}
const page = (adapter: string, hasMore = false): DirectoryHistoryPage => ({
  entries: [], availableAdapters: [adapter], hasMore,
  nextCursor: hasMore ? { id: "older", lastActiveAt: 1 } : null,
});
const render = (query: string, enabled = true) => act(async () => {
  root.render(h(Harness, { query, enabled }));
});
const resolve = (index: number, response: DirectoryHistoryPage) => act(async () => {
  pending[index].resolve(response);
});
afterEach(async () => {
  await act(() => root.unmount());
  root = createRoot(document.getElementById("root")!);
  clearMocks();
  clearDirectoryHistoryCacheForCwd();
  pending = [];
});
after(async () => { await act(() => root.unmount()); dom.window.close(); });

test("a pending search cannot overwrite a fresh cache hit", async () => {
  setup();
  await render("a");
  await resolve(0, page("claude"));
  await render("b");
  await render("a");
  assert.equal(pending.length, 2);
  await resolve(1, page("codex"));
  assert.deepEqual(result.availableAdapters, ["claude"]);
  assert.equal(result.loading, false);
});

test("changing queries resets pagination and ignores its late response", async () => {
  setup();
  await render("a");
  await resolve(0, page("claude", true));
  let older!: Promise<void>;
  await act(async () => { older = result.loadMore(); });
  assert.equal(result.loadingMore, true);
  await render("b");
  assert.equal(result.loadingMore, false);
  await resolve(2, page("codex", true));
  await resolve(1, page("claude"));
  await older;
  assert.deepEqual(result.availableAdapters, ["codex"]);
  assert.equal(result.hasMore, true);
  let next!: Promise<void>;
  await act(async () => { next = result.loadMore(); });
  assert.equal(pending.length, 4);
  await resolve(3, page("codex"));
  await next;
  assert.equal(result.loadingMore, false);
});

test("disabling history invalidates the pending first page", async () => {
  setup();
  await render("a");
  await render("a", false);
  await resolve(0, page("claude", true));
  assert.deepEqual(result.availableAdapters, []);
  assert.equal(result.hasMore, false);
  assert.equal(result.loading, false);
});
