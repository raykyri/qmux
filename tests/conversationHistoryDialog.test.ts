import { registerHooks } from "node:module";
import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import type { ConversationHistoryEntry } from "../src/types";

const dom = new JSDOM('<!doctype html><button id="trigger">History</button><div id="root"></div>', { url: "http://localhost", pretendToBeVisual: true });
for (const key of ["window", "document", "HTMLElement", "Element", "Node", "DOMRect", "KeyboardEvent", "MouseEvent"]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
  cancelAnimationFrame: clearTimeout,
});
const assetHooks = registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".svg")) return { format: "module", source: `export default ${JSON.stringify(url)}`, shortCircuit: true };
    return nextLoad(url, context);
  },
});
const { createRoot } = await import("react-dom/client");
const { default: ConversationHistoryDialog } = await import("../src/components/ConversationHistoryDialog");
const container = document.getElementById("root")!;
let root = createRoot(container);
const entry = (id: string, adapter = "codex"): ConversationHistoryEntry => ({
  id, adapter, title: id, sessionId: id, cwd: "/project", transcriptPath: `/${id}.jsonl`,
  lastActiveAt: 1, cwdExists: true, active: false,
});
let launches: string[] = [];
let closes = 0;
const render = (open: boolean) => act(async () => {
  root.render(h(ConversationHistoryDialog, {
    open, launching: false, onClose: () => { closes++; }, onFocusPane: () => {},
    onLaunch: async (selected, mode) => { launches.push(`${selected.id}:${mode}`); },
  }));
});
const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
afterEach(async () => {
  await act(() => root.unmount());
  root = createRoot(container);
  clearMocks(); launches = []; closes = 0;
});
after(async () => { await act(() => root.unmount()); dom.window.close(); assetHooks.deregister(); });

test("global history supports keyboard selection, resume, and focus restoration", async () => {
  mockIPC((command) => command === "list_conversation_history" ? [entry("first"), entry("second")] : null);
  document.getElementById("trigger")!.focus();
  await render(true);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  rows()[0].focus();
  await act(() => rows()[0].dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })));
  assert.equal(rows()[1].getAttribute("aria-selected"), "true");
  assert.equal(document.activeElement, rows()[1]);
  await act(() => rows()[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
  assert.deepEqual(launches, ["second:resume"]);
  await act(() => rows()[1].dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
  assert.equal(closes, 1);
  await render(false);
  assert.equal(document.activeElement?.id, "trigger");
});

test("closing and reopening ignores a stale global history response", async () => {
  const pending: ((entries: ConversationHistoryEntry[]) => void)[] = [];
  mockIPC((command) => command === "list_conversation_history"
    ? new Promise<ConversationHistoryEntry[]>((resolve) => pending.push(resolve)) : null);
  await render(true);
  await render(false);
  await render(true);
  await act(async () => pending[1]([entry("fresh")]));
  await act(async () => pending[0]([entry("stale")]));
  assert.deepEqual(rows().map((row) => row.querySelector(".history-row-title")?.textContent), ["fresh"]);
});

test("Antigravity remains resumable without offering unsupported forks", async () => {
  mockIPC((command) => command === "list_conversation_history" ? [entry("agy", "antigravity")] : null);
  await render(true);
  const buttons = [...document.querySelectorAll<HTMLButtonElement>(".history-actions button")];
  assert.equal(buttons.find((button) => button.textContent?.trim() === "Resume")?.disabled, false);
  assert.equal(buttons.filter((button) => button.textContent?.includes("Fork")).every((button) => button.disabled), true);
});

test("fx conversations support resume and fork in history dialog", async () => {
  mockIPC((command) => command === "list_conversation_history" ? [entry("fx-sess", "fx")] : null);
  await render(true);
  const filterLabels = [...document.querySelectorAll<HTMLButtonElement>(".history-filters button")].map((b) => b.textContent?.trim());
  assert.ok(filterLabels.includes("fx"));
  const buttons = [...document.querySelectorAll<HTMLButtonElement>(".history-actions button")];
  assert.equal(buttons.find((button) => button.textContent?.trim() === "Resume")?.disabled, false);
  assert.equal(buttons.filter((button) => button.textContent?.includes("Fork")).every((button) => !button.disabled), true);
});

test("session menu keeps session selection without embedding directory history", async () => {
  const { default: TurnPaneHeader } = await import("../src/components/TurnPaneHeader");
  const selected: (string | null)[] = [];
  mockIPC(() => null);
  await act(() => root.render(h(TurnPaneHeader, {
    sessionId: "session-one", transcriptPath: "/one", transcriptOptions: [
      { path: "/one", title: "First session", modifiedMs: 2 },
      { path: "/two", title: "Second session", modifiedMs: 1 },
    ],
    onSelectTranscript: (path: string | null) => selected.push(path),
    onRefreshSessions: async () => {},
    browserOpen: false, onToggleBrowser: () => {}, transcriptExpanded: false,
    transcriptShortcutLabel: "", onToggleTranscriptExpanded: () => {},
    notificationLog: [],
    onMarkNotificationRead: () => {}, onMarkAllNotificationsRead: () => {},
    onClearNotification: () => {}, onOpenNotificationPane: () => {},
  } as any)));
  assert.equal(document.querySelector('[aria-label="Collapse right bar"]'), null);
  assert.equal(document.querySelector('[aria-label*="Pin user message"]'), null);
  const expand = document.querySelector('[aria-label="Expand transcript"]');
  assert.ok(expand?.querySelector('.lucide-maximize-2'));
  const trigger = document.querySelector<HTMLButtonElement>('[aria-haspopup="menu"]')!;
  trigger.focus();
  await act(() => trigger.click());
  const menu = document.querySelector('[role="menu"]')!;
  assert.ok(menu);
  assert.equal(menu.querySelector('input'), null);
  assert.match(menu.textContent ?? "", /Copy Session ID/);
  assert.match(menu.textContent ?? "", /Refresh sessions/);
  const options = menu.querySelectorAll<HTMLButtonElement>('[role="menuitemcheckbox"]');
  assert.equal(options.length, 2);
  await act(() => options[1].click());
  assert.deepEqual(selected, ["/two"]);
  assert.equal(document.querySelector('[role="menu"]'), null);
});

test("a missing working directory disables only Resume and allows both fork modes", async () => {
  mockIPC(() => [{ ...entry("gone"), cwdExists: false }]);
  await render(true);
  const [resume, fork, worktree] = document.querySelectorAll<HTMLButtonElement>(".history-actions button");
  assert.equal(resume.disabled, true);
  await act(async () => { fork.click(); });
  await act(async () => { worktree.click(); });
  assert.deepEqual(launches, ["gone:fork", "gone:forkWorktree"]);
});
