import assert from "node:assert/strict";
import { after, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import type { Turn } from "../src/types";
import { buildTimelineItems } from "../src/lib/turnTimeline";

const dom = new JSDOM("<!doctype html><div id=\"root\"></div>", {
  url: "http://localhost",
  pretendToBeVisual: true,
});
for (const key of [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
]) {
  Object.defineProperty(globalThis, key, {
    value: (dom.window as unknown as Record<string, unknown>)[key],
    configurable: true,
  });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
  cancelAnimationFrame: (timer: ReturnType<typeof setTimeout>) => clearTimeout(timer),
  ResizeObserver: class {
    observe() {}
    disconnect() {}
    unobserve() {}
  },
});
dom.window.HTMLElement.prototype.scrollTo = () => {};
dom.window.HTMLElement.prototype.scrollIntoView = () => {};

const { createRoot } = await import("react-dom/client");
const { default: TurnOverlay } = await import("../src/components/TurnOverlay");

const container = document.getElementById("root")!;
const root = createRoot(container);

const turns: Turn[] = [
  {
    id: "user-1",
    agentId: "agent-1",
    role: "user",
    blocks: [{ type: "text", text: "Question" }],
    sourceIndex: 0,
  },
  {
    id: "assistant-1",
    agentId: "agent-1",
    role: "assistant",
    blocks: [{ type: "text", text: "The answer sits in the reader." }],
    sourceIndex: 1,
  },
];
const assistantKey = buildTimelineItems(turns).find((item) => item.role === "assistant")!.key;

// jsdom has no PointerEvent. The reader listens for the real pointer events
// WKWebView dispatches; a MouseEvent of that type carries the same button and
// target fields the handler reads.
function pointer(type: string, target: Element, button = 0) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button,
    buttons: type === "pointerdown" ? 1 : 0,
  });
  Object.defineProperty(event, "isPrimary", { value: true });
  target.dispatchEvent(event);
}

function gesture(target: Element, button = 0) {
  pointer("pointerdown", target, button);
  pointer("pointerup", target, button);
}

after(async () => {
  await act(() => root.unmount());
  dom.window.close();
});

test("switching agents updates composer clearance without waiting for a resize event", async () => {
  const renderAgent = (agentId: string, height: number) => act(() => root.render(
    h(TurnOverlay, {
      agentId,
      turns,
      assistantLabel: "Codex",
      input: h("div", {
        className: "native-input-composer",
        ref: (element: HTMLDivElement | null) => {
          if (!element) return;
          Object.defineProperty(element, "offsetHeight", { configurable: true, value: height });
          Object.defineProperty(element.closest(".turn-sidebar-input"), "offsetHeight", { configurable: true, value: height });
        },
      }),
      linkActions: { openLink: () => undefined, openLinkMenu: () => undefined },
    }),
  ));
  const reserve = () => document.querySelector<HTMLElement>(".turn-timeline")!
    .style.getPropertyValue("--turn-empty-composer-reserve");
  await renderAgent("short-draft", 80);
  assert.equal(reserve(), "96px");
  await renderAgent("long-draft", 180);
  assert.equal(reserve(), "196px");
  await renderAgent("short-draft", 80);
  assert.equal(reserve(), "96px");
  await act(() => root.render(null));
});

test("clicking the reader scrim closes the assistant response and inside clicks do not", async () => {
  const closed: Array<string | null> = [];
  await act(() =>
    root.render(
      h(
        "div",
        null,
        h("button", { type: "button", className: "outside-chrome" }, "Sidebar"),
        h(
          "aside",
          { className: "turn-pane is-expanded is-reader-mode" },
          h(
            "div",
            { className: "turn-pane-expanded-split-cell" },
            h(TurnOverlay, {
              turns,
              assistantLabel: "Codex",
              assistantTurnFocusEnabled: true,
              focusedAssistantTurnKey: assistantKey,
              onFocusAssistantTurn: (itemKey: string | null) => {
                closed.push(itemKey);
              },
              linkActions: {
                openLink: () => undefined,
                openLinkMenu: () => undefined,
              },
            }),
          ),
        ),
      ),
    ),
  );

  const scrim = document.querySelector<HTMLElement>(".turn-pane.is-reader-mode")!;
  const dialog = document.querySelector<HTMLElement>("[role=dialog]")!;
  const margin = document.querySelector<HTMLElement>(".turn-pane-expanded-split-cell")!;
  const outside = document.querySelector<HTMLElement>(".outside-chrome")!;
  assert.equal(dialog.getAttribute("aria-label"), "Focused assistant turn");
  assert.ok(dialog.textContent?.includes("The answer sits in the reader."));
  assert.equal(dialog.querySelector(".turn-reader-header"), null);
  assert.equal(dialog.textContent?.includes("Assistant response"), false);
  assert.ok(dialog.querySelector(".turn-reader-close-button"));

  gesture(dialog.querySelector(".turn-card")!);
  gesture(dialog);
  assert.deepEqual(closed, []);

  const menu = document.createElement("div");
  menu.className = "popover-surface";
  menu.textContent = "Fork from here";
  document.body.appendChild(menu);
  gesture(menu);
  assert.deepEqual(closed, []);

  gesture(outside);
  assert.deepEqual(closed, []);

  gesture(scrim, 2);
  assert.deepEqual(closed, []);

  pointer("pointerdown", margin);
  pointer("pointerup", dialog);
  assert.deepEqual(closed, []);

  pointer("pointerdown", dialog);
  pointer("pointerup", margin);
  assert.deepEqual(closed, []);

  pointer("pointerdown", margin);
  pointer("pointercancel", margin);
  pointer("pointerup", margin);
  assert.deepEqual(closed, []);

  gesture(margin);
  assert.deepEqual(closed, [null]);

  closed.length = 0;
  gesture(scrim);
  assert.deepEqual(closed, [null]);

  closed.length = 0;
  await act(() => {
    dialog.querySelector<HTMLButtonElement>(".turn-reader-close-button")!.click();
  });
  assert.deepEqual(closed, [null]);

  closed.length = 0;
  await act(() => {
    dialog.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }),
    );
  });
  assert.deepEqual(closed, [null]);
});

function menuItem(label: string) {
  return [...document.querySelectorAll<HTMLButtonElement>("[role=menuitem]")].find(
    (item) => item.textContent === label,
  );
}

test("right-panel assistant answers offer read this turn from the header menu", async () => {
  const focused: Array<string | null> = [];
  const linkActions = {
    openLink: () => undefined,
    openLinkMenu: () => undefined,
  };
  // Same ids as the shared fixture, plus a clock so the footer arrow renders.
  const focusTurns: Turn[] = [
    turns[0],
    { ...turns[1], timestamp: Date.now() - 11 * 60_000 },
  ];
  const onFocus = (itemKey: string | null) => {
    focused.push(itemKey);
  };

  await act(() =>
    root.render(
      h(TurnOverlay, {
        turns: focusTurns,
        assistantLabel: "Codex",
        assistantTurnFocusEnabled: true,
        showAssistantTimestamps: true,
        onRegenerateTitleFromUserMessage: () => undefined,
        onFocusAssistantTurn: onFocus,
        linkActions,
      }),
    ),
  );

  const arrow = document.querySelector<HTMLButtonElement>(".turn-assistant-focus-button");
  assert.equal(arrow?.getAttribute("aria-label"), "Open this assistant turn in a window");
  const assistantMenu = document.querySelector<HTMLButtonElement>(
    ".role-assistant .turn-message-menu-trigger",
  );
  assert.ok(assistantMenu);
  await act(() => {
    assistantMenu.click();
  });
  const read = menuItem("Open turn in new window");
  assert.ok(read);
  await act(() => {
    read.click();
  });
  assert.deepEqual(focused, [assistantKey]);

  focused.length = 0;
  await act(() => {
    arrow!.click();
  });
  assert.deepEqual(focused, [assistantKey]);

  await act(() => {
    document.querySelector<HTMLButtonElement>(".role-user .turn-message-menu-trigger")!.click();
  });
  assert.equal(menuItem("Open turn in new window"), undefined);
  assert.ok(menuItem("Regenerate title"));

  await act(() =>
    root.render(
      h(TurnOverlay, {
        turns: focusTurns,
        assistantLabel: "Codex",
        assistantTurnFocusEnabled: true,
        focusedAssistantTurnKey: assistantKey,
        showAssistantTimestamps: true,
        onFocusAssistantTurn: onFocus,
        linkActions,
      }),
    ),
  );
  await act(() => {
    document.querySelector<HTMLButtonElement>(".role-assistant .turn-message-menu-trigger")!.click();
  });
  assert.equal(menuItem("Open turn in new window"), undefined);
  assert.equal(document.querySelector(".turn-assistant-focus-button"), null);

  await act(() =>
    root.render(
      h(TurnOverlay, {
        turns: focusTurns,
        assistantLabel: "Codex",
        showAssistantTimestamps: true,
        linkActions,
      }),
    ),
  );
  await act(() => {
    document.querySelector<HTMLButtonElement>(".role-assistant .turn-message-menu-trigger")!.click();
  });
  assert.equal(menuItem("Open turn in new window"), undefined);
  assert.equal(document.querySelector(".turn-assistant-focus-button"), null);
});

test("appending a prompt does not revisit the prior answer with fresh branch handlers", async () => {
  let reads = 0;
  const answer: Turn = {
    ...turns[1],
    blocks: [{
      type: "text",
      get text() {
        reads++;
        return "Stable assistant answer";
      },
    }],
  };
  const linkActions = { openLink: () => undefined, openLinkMenu: () => undefined };
  const render = (items: Turn[]) => act(async () => {
    root.render(h(TurnOverlay, {
      agentId: "streaming",
      turns: items,
      assistantLabel: "Codex",
      linkActions,
      onOpenSideBranchQuickAsk: () => {},
      onOpenSideBranch: () => {},
      onForkFromMessage: () => {},
    }));
  });
  await render([turns[0], answer]);
  assert.ok(reads > 0);
  reads = 0;
  await render([turns[0], answer, { ...turns[0], id: "followup", sourceIndex: 2 }]);
  assert.equal(reads, 0);
});

test("an agent stream updates its own surface without rendering the workspace or sibling", async () => {
  const { AgentTranscript } = await import("../src/domains/transcript/AgentTranscript");
  const { TranscriptStore } = await import("../src/domains/transcript/model/transcriptStore");
  const store = new TranscriptStore();
  const commits = [0, 0];
  let workspace = 0;
  function Workspace() {
    workspace++;
    return ["a", "b"].map((id, index) => h(AgentTranscript, {
      key: id, store, agent: {id, adapter: "claude", createdAt: 1} as import("../src/types").AgentInfo,
      children: info => {
        commits[index]++;
        return h("div", {"data-surface":id}, info.getPlainTextTranscript());
      },
    }));
  }
  await act(() => root.render(h(Workspace)));
  await act(() => store.batch(() => {
    for (const turn of turns) store.append({...turn, agentId:"a"});
  }));
  assert.deepEqual(commits, [2,1]);
  assert.equal(workspace, 1);
  assert.match(container.querySelector('[data-surface="a"]')!.textContent!, /The answer/);
  await act(() => root.render(null));
});
