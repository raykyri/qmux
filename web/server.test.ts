import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { JSDOM } from "jsdom";
import {
  createResearchPublicationDraft,
  createTranscriptPublicationDraft,
} from "../src/lib/publicationDrafts";
import type {
  AgentInfo,
  PaneInfo,
  ResearchNode,
  ResearchTreeDetail,
  Turn,
} from "../src/types";
import { createQmuxWebServer } from "./server";
import { getAgentUiAdapter } from "../src/adapters";
import { renderLandingPage } from "./landing/LandingPage";

function landingDemo() {
  const html = renderLandingPage("https://qmux.app")
    .replace(/<style>[\s\S]*?<\/style>/g, "")
    .replace(/data-mock-features="[^"]*"/g, 'data-mock-features="sessions panels disclosures"');
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  Object.defineProperty(dom.window, "matchMedia", { value: () => ({ matches: true }) });
  dom.window.eval(readFileSync(new URL("../site/mockup.js", import.meta.url), "utf8"));
  const mockup = dom.window.document.querySelector<HTMLElement>(".app-mockup")!;
  return { dom, mockup };
}

test("landing mock matches titlebar controls and keeps transcript pinning per panel", (t) => {
  const html = renderLandingPage("https://qmux.app")
    .replace(/<style>[\s\S]*?<\/style>/g, "")
    .replace(/data-mock-features="[^"]*"/g, 'data-mock-features="sessions panes menus panels"');
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  Object.defineProperty(dom.window, "matchMedia", { value: () => ({ matches: true }) });
  dom.window.eval(readFileSync(new URL("../site/mockup.js", import.meta.url), "utf8"));
  const mock = dom.window.document.querySelector<HTMLElement>(".app-mockup")!;
  const shell = mock.querySelector(".app-shell")!;
  const click = (selector: string) => mock.querySelector<HTMLButtonElement>(selector)!.click();
  assert.ok(mock.querySelector('.app-titlebar [data-mock-action="expand-transcript"]'));
  assert.equal(mock.querySelector('.turn-sidebar > .turn-pane-header'), null);
  assert.equal(mock.querySelector('.app-titlebar [data-mock-action="hide-right"]'), null);
  assert.equal(mock.querySelector('.app-titlebar [aria-label*="Unpin user"]'), null);
  click('.terminal-pane-toolbar [data-mock-action="hide-right"]');
  assert.equal(shell.classList.contains("is-right-collapsed"), true);
  click('.terminal-pane-toolbar [data-mock-action="show-right"]');
  assert.equal(shell.classList.contains("is-right-collapsed"), false);
  click('.terminal-pane-toolbar [data-mock-action="hide-right"]');
  click('.app-titlebar [data-mock-action="prompt-library"]');
  assert.equal(shell.classList.contains("is-right-collapsed"), false);
  assert.equal(mock.querySelector<HTMLElement>('[data-mock-panel="prompt-library"]')!.hidden, false);
  click('.app-titlebar [data-mock-action="prompt-library"]');
  click('[data-mock-action="expand-terminal"]');
  assert.equal(shell.classList.contains("is-terminal-expanded"), true);
  click('[data-mock-action="expand-terminal"]');
  assert.equal(shell.classList.contains("is-terminal-expanded"), false);
  const activeTranscript = () => mock.querySelector<HTMLElement>('.turn-timeline:not([hidden])')!;
  const first = activeTranscript();
  click('.composer-menu [data-mock-menu-trigger]');
  const pin = mock.querySelector<HTMLButtonElement>('[data-mock-menu-action="pin-user-message"]')!;
  assert.equal(pin.getAttribute("aria-checked"), "true");
  assert.equal(mock.querySelector('.app-titlebar [data-mock-action="queue-split"]'), null);
  const split = mock.querySelector<HTMLButtonElement>('[data-mock-menu-action="queue-split"]')!;
  assert.equal(split.nextElementSibling?.getAttribute("role"), "separator");
  split.click();
  assert.equal(split.getAttribute("aria-checked"), "true");
  assert.equal(mock.querySelector('.turn-sidebar-input')?.classList.contains("is-split"), true);
  click('.composer-menu [data-mock-menu-trigger]');
  pin.click();
  assert.equal(first.dataset.mockPinnedUser, "false");
  const other = [...mock.querySelectorAll<HTMLElement>("[data-mock-session-tab]")]
    .find((row) => !row.classList.contains("is-selected"))!;
  other.querySelector<HTMLButtonElement>(".pane-tab")!.click();
  assert.notEqual(activeTranscript(), first);
  click('.composer-menu [data-mock-menu-trigger]');
  assert.equal(pin.getAttribute("aria-checked"), "true");
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  assert.equal(mock.querySelector<HTMLElement>('[data-mock-menu="composer"]')!.hidden, true);
  click('[data-mock-action="expand-transcript"]');
  assert.equal(shell.classList.contains("is-transcript-expanded"), true);
  assert.equal(mock.querySelector('.dir-history-split'), null);
});

test("landing session history selects demo sessions and supports keyboard dismissal", (t) => {
  const html = renderLandingPage("https://qmux.app")
    .replace(/<style>[\s\S]*?<\/style>/g, "")
    .replace(/data-mock-features="[^"]*"/g, 'data-mock-features="sessions menus panels"');
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  Object.defineProperty(dom.window, "matchMedia", { value: () => ({ matches: true }) });
  dom.window.eval(readFileSync(new URL("../site/mockup.js", import.meta.url), "utf8"));
  const mock = dom.window.document.querySelector<HTMLElement>(".app-mockup")!;
  const trigger = mock.querySelector<HTMLButtonElement>('.turn-pane-session-control button')!;
  const menu = mock.querySelector<HTMLElement>('[data-mock-menu="session"]')!;
  trigger.click();
  assert.equal(menu.hidden, false);
  assert.equal(trigger.getAttribute("aria-expanded"), "true");
  const rows = [...menu.querySelectorAll<HTMLButtonElement>('[data-mock-history-session]')];
  assert.ok(rows.length > 1);
  assert.equal(rows[0].getAttribute("aria-checked"), "true");
  rows[1].click();
  const selectedId = rows[1].dataset.mockHistorySession;
  assert.equal(mock.querySelector<HTMLElement>('.turn-timeline:not([hidden])')!.dataset.mockSessionView, selectedId);
  assert.equal(menu.hidden, true);
  assert.equal(dom.window.document.activeElement, trigger);
  trigger.click();
  assert.equal(rows[1].getAttribute("aria-checked"), "true");
  assert.equal(rows[0].getAttribute("aria-checked"), "false");
  menu.querySelector<HTMLButtonElement>('[data-mock-menu-action="refresh-sessions"]')!.click();
  assert.equal(menu.hidden, false);
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true }));
  assert.equal(dom.window.document.activeElement, rows.at(-1));
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  assert.equal(menu.hidden, true);
  assert.equal(dom.window.document.activeElement, trigger);
  trigger.click();
  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
  assert.equal(menu.hidden, true);
});

test("landing demo preserves browsers per tab and gives Restored badge precedence", (t) => {
  const { dom, mockup } = landingDemo();
  t.after(() => dom.window.close());
  const rows = mockup.querySelectorAll<HTMLElement>("[data-mock-session-tab]");
  const first = rows[0];
  const second = rows[1];
  const overlay = mockup.querySelector<HTMLElement>('[data-mock-panel="browser"]')!;
  const toggle = mockup.querySelector<HTMLButtonElement>('.app-titlebar-right-controls [data-mock-action="browser"]')!;
  const firstBadge = first.querySelector<HTMLElement>("[data-mock-browser-badge]")!;
  const secondBadge = second.querySelector<HTMLElement>("[data-mock-browser-badge]")!;
  const restored = dom.window.document.createElement("small");
  restored.dataset.mockRestoredBadge = "";
  restored.textContent = "Restored";
  first.querySelector(".pane-tab-meta")!.append(restored);

  toggle.click();
  assert.equal(overlay.hidden, false);
  assert.equal(firstBadge.hidden, true, "Restored wins while it is visible");
  mockup.querySelector<HTMLButtonElement>("[data-mock-visualization]")!.click();
  const address = mockup.querySelector<HTMLInputElement>("[data-mock-browser-url]")!;
  const firstAddress = address.value;
  second.querySelector<HTMLButtonElement>(".pane-tab")!.click();
  assert.equal(overlay.hidden, true, "a different tab has no open browser");
  toggle.click();
  assert.equal(secondBadge.hidden, false);
  assert.notEqual(address.value, firstAddress, "a new browser starts with its own page");
  first.querySelector<HTMLButtonElement>(".pane-tab")!.click();
  assert.equal(overlay.hidden, false, "returning to a tab restores its open browser");
  assert.equal(address.value, firstAddress);
  assert.equal(mockup.querySelector<HTMLElement>(".browser-overlay-page")!.dataset.mockBrowserKind, "visualization");
  assert.equal(restored.hidden, true, "visiting clears the one-time Restored hint");
  assert.equal(firstBadge.hidden, false);
  assert.equal(secondBadge.hidden, false, "inactive tab retains its browser badge");
  assert.equal(firstBadge.querySelector("svg")?.getAttribute("width"), "14");
  toggle.click();
  assert.equal(firstBadge.hidden, true, "closing clears only this tab's badge");
  assert.equal(secondBadge.hidden, false);
});

test("landing demo collapses task, environment, and skill messages independently", (t) => {
  const { dom, mockup } = landingDemo();
  t.after(() => dom.window.close());
  const timeline = mockup.querySelector('.turn-timeline[data-mock-session-view="qmux-landing-transcript"]')!;
  const buttons = [...timeline.querySelectorAll<HTMLButtonElement>("[data-mock-disclosure]")];
  for (const label of ["Background task completed", "Environment update", "Skill: docs"]) {
    const button = buttons.find((button) => button.textContent === label)!;
    assert.ok(button, label);
    const body = dom.window.document.getElementById(button.getAttribute("aria-controls")!)!;
    assert.equal(body.hidden, true);
    assert.equal(button.getAttribute("aria-expanded"), "false");
    button.focus();
    button.click();
    assert.equal(body.hidden, false);
    assert.equal(button.getAttribute("aria-expanded"), "true");
    button.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    assert.equal(body.hidden, true);
    assert.equal(dom.window.document.activeElement, button);
  }
  assert.match(timeline.querySelector(".turn-card.role-user:not(.is-tagged-instruction-message)")!.textContent!, /add a qmux group/);
  const ids = [...dom.window.document.querySelectorAll<HTMLElement>("[data-mock-disclosure-body]")].map((body) => body.id);
  assert.equal(new Set(ids).size, ids.length, "disclosure controls have distinct targets across replicas");
});

test("landing demo unified titlebar, appearance toggle, and research editorial stream", (t) => {
  const html = renderLandingPage("https://qmux.app").replace(/<style>[\s\S]*?<\/style>/g, "");
  const dom = new JSDOM(html, { runScripts: "outside-only", pretendToBeVisual: true });
  t.after(() => dom.window.close());
  Object.defineProperty(dom.window, "matchMedia", { value: () => ({ matches: true }) });
  dom.window.eval(readFileSync(new URL("../site/mockup.js", import.meta.url), "utf8"));

  const mockups = [...dom.window.document.querySelectorAll<HTMLElement>(".app-mockup")];
  assert.equal(mockups.length, 2);

  for (const mockup of mockups) {
    const titlebar = mockup.querySelector(".app-titlebar")!;
    assert.ok(titlebar.querySelector('.app-titlebar-actions [aria-label="Settings"]'));
    for (const action of ["prompt-library", "journal", "browser", "artifacts", "expand-transcript"]) {
      const control = mockup.querySelector(`[data-mock-action="${action}"]`)!;
      assert.ok(titlebar.contains(control), `${action} belongs in the top header`);
    }
    assert.equal(mockup.querySelector(".turn-sidebar .turn-pane-header"), null);
  }

  // Hero terminal replica: top-left sidebar toggle + light/dark appearance toggle.
  const hero = mockups[0];
  const heroShell = hero.querySelector<HTMLElement>(".app-shell")!;
  const sidebarToggle = hero.querySelector<HTMLButtonElement>('[data-mock-action="toggle-sidebar"]')!;
  const appearanceToggle = hero.querySelector<HTMLButtonElement>('[data-mock-action="toggle-appearance"]')!;
  assert.equal(heroShell.classList.contains("is-sidebar-collapsed"), false);
  sidebarToggle.click();
  assert.equal(heroShell.classList.contains("is-sidebar-collapsed"), true);
  assert.equal(sidebarToggle.getAttribute("aria-pressed"), "true");
  sidebarToggle.click();
  assert.equal(heroShell.classList.contains("is-sidebar-collapsed"), false);

  assert.equal(hero.dataset.appearance, undefined);
  appearanceToggle.click();
  assert.equal(hero.dataset.appearance, "light");
  appearanceToggle.click();
  assert.equal(hero.dataset.appearance, undefined);

  // Research replica: the feed and its pages share one spine, and the feed's
  // rail lists pinned questions.
  const research = mockups[1];
  const researchShell = research.querySelector<HTMLElement>(".app-shell")!;
  const feed = research.querySelector<HTMLElement>("[data-mock-research-feed]")!;
  const pins = research.querySelector<HTMLElement>("[data-mock-research-pins]")!;
  const reader = research.querySelector<HTMLElement>("[data-mock-research-reader]")!;
  const pinEntries = () =>
    [...research.querySelectorAll<HTMLElement>("[data-mock-research-pin-entry]")].map(
      (entry) => entry.dataset.mockResearchPinEntry,
    );
  const pageSlots = [
    ...research.querySelectorAll<HTMLElement>('[data-mock-titlebar-for="research-page"]'),
  ];
  const pagePin = research.querySelector<HTMLButtonElement>("[data-mock-research-doc-pin]")!;
  const backToFeed = research.querySelector<HTMLButtonElement>("[data-mock-research-back-feed]")!;
  assert.equal(researchShell.classList.contains("is-research-mode"), true);
  assert.equal(feed.hidden, false);
  assert.equal(reader.hidden, true);
  assert.equal(pins.hidden, false);
  assert.deepEqual(pinEntries(), ["scrollback-reflow", "landing-replica-notes"]);
  assert.equal(pageSlots.length, 2);
  assert.ok(pageSlots.every((slot) => slot.hidden), "page navigation stays out of the feed's titlebar");

  // Unpinning both questions from their pages shows page navigation in the
  // titlebar, then empties and hides the rail's Pinned list.
  for (const id of ["scrollback-reflow", "landing-replica-notes"]) {
    research.querySelector<HTMLElement>(`[data-mock-research-item="${id}"]`)!.click();
    assert.ok(pageSlots.every((slot) => !slot.hidden));
    assert.equal(pagePin.getAttribute("aria-pressed"), "true");
    pagePin.click();
    assert.equal(pagePin.getAttribute("aria-pressed"), "false");
    backToFeed.click();
  }
  assert.equal(pins.hidden, true);
  assert.deepEqual(pinEntries(), []);
  assert.equal(research.querySelector('[data-mock-filter-count="pinned"]')?.textContent, "0");

  // Re-pinning from the page restores the rail entry; clicking the entry
  // opens the page.
  research.querySelector<HTMLElement>('[data-mock-research-item="scrollback-reflow"]')!.click();
  pagePin.click();
  backToFeed.click();
  assert.equal(pins.hidden, false);
  assert.deepEqual(pinEntries(), ["scrollback-reflow"]);
  research.querySelector<HTMLButtonElement>('[data-mock-research-pin-entry="scrollback-reflow"]')!.click();
  assert.equal(
    research.querySelector<HTMLElement>('[data-mock-research-doc="scrollback-reflow"]')!.hidden,
    false,
  );
  backToFeed.click();

  // Filter pills + titlebar search.
  const archivedPill = research.querySelector<HTMLButtonElement>('[data-mock-research-filter="archived"]')!;
  archivedPill.click();
  assert.equal(
    research.querySelector<HTMLElement>('[data-mock-research-item="mockup-fonts"]')?.hidden,
    false,
  );
  research.querySelector<HTMLButtonElement>('[data-mock-research-filter="all"]')!.click();
  const searchInput = research.querySelector<HTMLInputElement>(".app-titlebar-search-input")!;
  searchInput.value = "libghostty";
  searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
  const visibleMatches = [...research.querySelectorAll<HTMLElement>("[data-mock-research-item]")].filter(
    (item) => !item.hidden,
  );
  assert.equal(visibleMatches.length, 1);
  assert.equal(visibleMatches[0].dataset.mockResearchItem, "scrollback-reflow");
  research.querySelector<HTMLButtonElement>(".app-titlebar-search-clear")!.click();
  assert.equal(searchInput.value, "");

  // Open a question -> reader opens, search hides, Research breadcrumb & Back return to feed.
  research.querySelector<HTMLElement>('[data-mock-research-item="scrollback-reflow"]')!.click();
  assert.equal(feed.hidden, true);
  assert.equal(reader.hidden, false);
  assert.equal(research.querySelector<HTMLElement>("[data-mock-research-search-wrap]")!.hidden, true);
  assert.equal(
    research.querySelector<HTMLElement>('[data-mock-research-doc="scrollback-reflow"]')!.hidden,
    false,
  );
  const backBtn = research.querySelector<HTMLButtonElement>("[data-mock-research-back]")!;
  assert.equal(backBtn.disabled, false);
  backBtn.click();
  assert.equal(feed.hidden, false);
  assert.equal(reader.hidden, true);

  assert.equal(feed.querySelector("[data-mock-day-group], .research-feed-day-label"), null);

  // Inline feed composer prepends a live question to the continuous list.
  const composer = research.querySelector<HTMLTextAreaElement>(".mock-feed-composer-input")!;
  composer.value = "How does cache prefix sharing work across side branches?";
  research.querySelector<HTMLButtonElement>("[data-mock-feed-composer-submit]")!.click();
  assert.equal(composer.value, "");
  assert.match(
    research.querySelector('[data-mock-research-list] .research-feed-question')?.textContent ?? "",
    /cache prefix sharing/,
  );

  // Centered top pill switches between Terminal and Research modes.
  research.querySelector<HTMLButtonElement>('[data-mock-mode="terminal"]')!.click();
  assert.equal(researchShell.classList.contains("is-research-mode"), false);
  research.querySelector<HTMLButtonElement>('[data-mock-mode="research"]')!.click();
  assert.equal(researchShell.classList.contains("is-research-mode"), true);
});

const pane: PaneInfo = {
  id: "pane-1",
  title: "Test transcript",
  kind: "agent",
  agentId: "agent-1",
  groupId: "group-1",
  cwd: "/tmp/project",
  cols: 80,
  rows: 24,
  status: "running",
};

const agent: AgentInfo = {
  id: "agent-1",
  groupId: "group-1",
  adapter: "codex",
  worktreeDir: "/tmp/project",
  paneId: pane.id,
  status: "idle",
  createdAt: 1,
};

function turn(id: string, role: string, text: string): Turn {
  return {
    id,
    agentId: agent.id,
    role,
    blocks: [{ type: "text", text }],
    sourceIndex: Number(id.split("-").at(-1) ?? 0),
  };
}

test("the public server renders a valid transcript without executing raw HTML", async (t) => {
  const draft = await createTranscriptPublicationDraft({
    title: "Server render",
    pane,
    agent,
    assistantLabel: "Codex",
    publicationId: "pub_abcdefgh",
    createdAt: "2026-07-16T12:00:00.000Z",
    turns: [
      turn("turn-1", "user", "Question"),
      turn("turn-2", "assistant", "Answer <script>alert('no')</script>"),
    ],
  });
  const index = draft.files["publication.json"];
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        id: "abcde12345",
        html_url: "https://gist.github.com/octocat/abcde12345",
        public: false,
        created_at: "2026-07-16T12:00:00Z",
        updated_at: "2026-07-16T12:00:00Z",
        files: {
          "publication.json": {
            filename: "publication.json",
            size: Buffer.byteLength(index),
            content: index,
            truncated: false,
          },
        },
        owner: {
          login: "octocat",
          html_url: "https://github.com/octocat",
        },
      }),
      { status: 200, headers: { ETag: '"v1"' } },
    );
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/p/abcde12345`);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /Server render/);
  assert.match(body, /octocat/);
  assert.equal(body.includes("<script>alert"), false);
  const client = readFileSync(new URL("./client/publication.js", import.meta.url), "utf8");
  assert.ok(body.includes(`<script>${client}</script>`));
  const clientHash = createHash("sha256").update(client).digest("base64");
  assert.ok(response.headers.get("content-security-policy")?.includes(`'sha256-${clientHash}'`));

  assert.equal(body.includes("Answer"), true);
  assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
});

test("the public server renders transcript TeX math as MathJax SVG", async (t) => {
  const draft = await createTranscriptPublicationDraft({
    title: "Math render",
    pane,
    agent,
    assistantLabel: "Codex",
    publicationId: "pub_mathmath",
    createdAt: "2026-07-16T12:00:00.000Z",
    turns: [
      turn("turn-1", "user", "What is Euler's identity?"),
      turn(
        "turn-2",
        "assistant",
        "It is $e^{i\\pi}+1=0$, and it costs $5 and $10 more.\n\n\\[\na^2+b^2=c^2\n\\]",
      ),
    ],
  });
  const index = draft.files["publication.json"];
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        id: "fghij67890",
        html_url: "https://gist.github.com/octocat/fghij67890",
        public: false,
        created_at: "2026-07-16T12:00:00Z",
        updated_at: "2026-07-16T12:00:00Z",
        files: {
          "publication.json": {
            filename: "publication.json",
            size: Buffer.byteLength(index),
            content: index,
            truncated: false,
          },
        },
        owner: {
          login: "octocat",
          html_url: "https://github.com/octocat",
        },
      }),
      { status: 200, headers: { ETag: '"v1"' } },
    );
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/p/fghij67890`);
  const body = await response.text();
  assert.equal(response.status, 200);
  // The TeX renders to a self-contained MathJax SVG (CSP allows no external
  // fetches). The plain-text meta description keeps the raw source, so the
  // leak check scopes to the rendered document body.
  const rendered = body.slice(body.indexOf("<body"));
  assert.match(rendered, /<mjx-container class="MathJax" jax="SVG">/);
  assert.match(rendered, /<mjx-container class="MathJax" jax="SVG" display="true">/);
  assert.equal(rendered.includes("e^{i\\pi}"), false);
  // Dollar amounts survive as prose instead of being mathified.
  assert.equal(rendered.includes("costs $5 and $10 more."), true);
});

test("the public server renders deep-linked research nodes and verifies their files", async (t) => {
  const root: ResearchNode = {
    id: "private-root",
    treeId: "private-tree",
    prompt: "Root question",
    title: "Root result",
    adapter: "codex",
    groupId: "private-group",
    worktreeDir: "/private/research",
    status: "complete",
    createdAt: 1,
    highlights: [],
  };
  const child: ResearchNode = {
    ...root,
    id: "private-child",
    parentNodeId: root.id,
    prompt: "Child question",
    title: "Child result",
    createdAt: 2,
  };
  const detail: ResearchTreeDetail = {
    tree: {
      id: "private-tree",
      title: "Research render",
      rootNodeId: root.id,
      workspaceId: "private-workspace",
      createdAt: 1,
      updatedAt: 2,
    },
    nodes: [root, child],
  };
  const content = (node: ResearchNode, answer: string, revision: string) => ({
    node,
    turns: [
      {
        id: `${node.id}-turn`,
        agentId: "private-agent",
        role: "assistant",
        blocks: [{ type: "text" as const, text: answer }],
        sourceIndex: 1,
      },
    ],
    children: [],
    responseRevision: revision,
  });
  const draft = await createResearchPublicationDraft({
    title: detail.tree.title,
    detail,
    selectedNodeId: child.id,
    mode: "tree",
    publicationId: "pub_render1234",
    createdAt: "2026-07-16T12:00:00.000Z",
    contents: [
      content(root, "Root **answer**.", "a".repeat(64)),
      content(child, "Child answer <script>alert('no')</script>", "b".repeat(64)),
    ],
  });
  assert.equal(draft.publication.kind, "research-tree");
  if (draft.publication.kind !== "research-tree") {
    assert.fail("expected research tree");
  }
  const selectedNodeId = draft.publication.research.selectedNodeId!;
  const gistFiles = Object.fromEntries(
    Object.entries(draft.files).map(([filename, fileContent]) => [
      filename,
      {
        filename,
        size: Buffer.byteLength(fileContent),
        content: fileContent,
        truncated: false,
      },
    ]),
  );
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        id: "research12345",
        html_url: "https://gist.github.com/octocat/research12345",
        public: true,
        created_at: "2026-07-16T12:00:00Z",
        updated_at: "2026-07-16T12:00:00Z",
        files: gistFiles,
        owner: {
          login: "octocat",
          html_url: "https://github.com/octocat",
        },
      }),
      { status: 200, headers: { ETag: '"research-v1"' } },
    );
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(
    `http://127.0.0.1:${address.port}/p/research12345/n/${selectedNodeId}`,
  );
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /Research render/);
  assert.match(body, /Child result/);
  assert.match(body, /Child answer/);
  // The prompt card links back to the parent result, app-style.
  assert.match(body, /research-parent-link/);
  assert.match(body, /← Back/);
  assert.equal(body.includes("<script>alert"), false);
});

test("the public server renders a published conversation as labelled turn bubbles", async (t) => {
  const root: ResearchNode = {
    id: "private-conv-root",
    treeId: "private-tree",
    prompt: "Explain the build pipeline",
    title: "Build pipeline chat",
    adapter: "codex",
    kind: "conversation",
    origin: "terminalExport",
    groupId: "private-group",
    worktreeDir: "/private/research",
    status: "complete",
    createdAt: 1,
    highlights: [],
  };
  const detail: ResearchTreeDetail = {
    tree: {
      id: "private-tree",
      title: "Build pipeline chat",
      rootNodeId: root.id,
      workspaceId: "private-workspace",
      createdAt: 1,
      updatedAt: 2,
    },
    nodes: [root],
  };
  const conversationContent = {
    node: root,
    turns: [
      {
        id: `${root.id}-u1`,
        agentId: "private-agent",
        role: "user" as const,
        blocks: [{ type: "text" as const, text: "Explain the build pipeline" }],
        sourceIndex: 0,
      },
      {
        id: `${root.id}-a1`,
        agentId: "private-agent",
        role: "assistant" as const,
        blocks: [{ type: "text" as const, text: "The build runs scripts/build.sh." }],
        sourceIndex: 1,
      },
    ],
    children: [],
    responseRevision: "e".repeat(64),
  };
  const draft = await createResearchPublicationDraft({
    title: detail.tree.title,
    detail,
    selectedNodeId: root.id,
    mode: "tree",
    publicationId: "pub_convrender1",
    createdAt: "2026-07-19T12:00:00.000Z",
    contents: [conversationContent],
  });
  const gistFiles = Object.fromEntries(
    Object.entries(draft.files).map(([filename, fileContent]) => [
      filename,
      {
        filename,
        size: Buffer.byteLength(fileContent),
        content: fileContent,
        truncated: false,
      },
    ]),
  );
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        id: "convrender123",
        html_url: "https://gist.github.com/octocat/convrender123",
        public: true,
        created_at: "2026-07-19T12:00:00Z",
        updated_at: "2026-07-19T12:00:00Z",
        files: gistFiles,
        owner: { login: "octocat", html_url: "https://github.com/octocat" },
      }),
      { status: 200, headers: { ETag: '"conv-v1"' } },
    );
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/p/convrender123`);
  const body = await response.text();
  assert.equal(response.status, 200);
  // Rendered as per-turn bubbles inside the anchorable answer root, not a
  // single prompt card + answer.
  assert.match(body, /research-conversation/);
  assert.match(body, /conversation-turn is-user/);
  assert.match(body, /conversation-turn is-assistant/);
  // Assistant turns are labelled with the adapter's display name.
  assert.match(body, new RegExp(getAgentUiAdapter("codex").label));
  assert.match(body, /Explain the build pipeline/);
  assert.match(body, /scripts\/build\.sh/);
  // A conversation tree still exposes the reader comment composer.
  assert.match(body, /proposal-composer/);
  // Public targeted asks are confined to one label-free turn body, matching
  // the app's conversation-anchor projection and context clamp.
  assert.match(body, /closest\("\.conversation-turn-body"\)/);
  assert.match(body, /startTurn !== endTurn/);
  assert.match(body, /pendingSelection\.contextStart/);
});

test("the public server redirects pinned-revision URLs to the latest view", async (t) => {
  const fetchImpl: typeof fetch = async () => {
    throw new Error("pinned-revision redirects must not call GitHub");
  };
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const revision = "a".repeat(40);
  const nodeRedirect = await fetch(
    `http://127.0.0.1:${address.port}/p/abcde12345/r/${revision}/n/node_abcdefgh`,
    { redirect: "manual" },
  );
  assert.equal(nodeRedirect.status, 301);
  assert.equal(
    nodeRedirect.headers.get("location"),
    "/p/abcde12345/n/node_abcdefgh",
  );
  await nodeRedirect.arrayBuffer();
  const rootRedirect = await fetch(
    `http://127.0.0.1:${address.port}/p/abcde12345/r/${revision}`,
    { redirect: "manual" },
  );
  assert.equal(rootRedirect.status, 301);
  assert.equal(rootRedirect.headers.get("location"), "/p/abcde12345");
  await rootRedirect.arrayBuffer();
});

test("the public server rejects a research file that does not match publication.json", async (t) => {
  const answerFile = "node_abcdefgh.md";
  const index = JSON.stringify({
    schemaVersion: 1,
    publicationId: "pub_tamper1234",
    kind: "research-answer",
    title: "Tampered",
    createdAt: "2026-07-16T12:00:00.000Z",
    updatedAt: "2026-07-16T12:00:00.000Z",
    contentHash: "0".repeat(64),
    research: {
      rootNodeId: "node_abcdefgh",
      selectedNodeId: "node_abcdefgh",
      nodes: [
        {
          id: "node_abcdefgh",
          parentId: null,
          kind: "run",
          title: "Result",
          prompt: "Question",
          answerFile,
          contentHash: "f".repeat(64),
          responseRevision: "a".repeat(64),
          status: "complete",
          createdAt: 1,
        },
      ],
    },
  });
  const parsed = JSON.parse(index);
  const { canonicalJson } = await import("../src/lib/publication");
  const { createHash } = await import("node:crypto");
  const unhashed = { ...parsed };
  delete unhashed.contentHash;
  parsed.contentHash = createHash("sha256").update(canonicalJson(unhashed)).digest("hex");
  const validIndex = `${JSON.stringify(parsed)}\n`;
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        id: "tamper12345",
        html_url: "https://gist.github.com/octocat/tamper12345",
        public: true,
        created_at: "2026-07-16T12:00:00Z",
        updated_at: "2026-07-16T12:00:00Z",
        files: {
          "publication.json": {
            filename: "publication.json",
            size: Buffer.byteLength(validIndex),
            content: validIndex,
          },
          [answerFile]: {
            filename: answerFile,
            size: 8,
            content: "tampered",
          },
        },
      }),
      { status: 200 },
    );
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/p/tamper12345`);
  assert.equal(response.status, 422);
  assert.match(await response.text(), /invalid content hash/);
});

test("the public server reports malformed publication.json as unprocessable", async (t) => {
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        id: "malformed12",
        html_url: "https://gist.github.com/octocat/malformed12",
        public: true,
        created_at: "2026-07-16T12:00:00Z",
        updated_at: "2026-07-16T12:00:00Z",
        files: {
          "publication.json": {
            filename: "publication.json",
            size: 8,
            content: "not json",
          },
        },
      }),
      { status: 200 },
    );
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/p/malformed12`);
  assert.equal(response.status, 422);
  assert.match(await response.text(), /not valid JSON/);
});

test("the public server follows a trusted raw URL for truncated publication.json", async (t) => {
  const draft = await createTranscriptPublicationDraft({
    title: "Raw fallback",
    pane,
    agent,
    assistantLabel: "Codex",
    publicationId: "pub_rawfallback",
    createdAt: "2026-07-16T12:00:00.000Z",
    turns: [turn("turn-1", "assistant", "Loaded from the raw file.")],
  });
  const index = draft.files["publication.json"];
  let fetchCount = 0;
  const fetchImpl: typeof fetch = async (url) => {
    fetchCount += 1;
    if (String(url).startsWith("https://api.github.com/")) {
      return new Response(
        JSON.stringify({
          id: "rawfallback1",
          html_url: "https://gist.github.com/octocat/rawfallback1",
          public: true,
          created_at: "2026-07-16T12:00:00Z",
          updated_at: "2026-07-16T12:00:00Z",
          files: {
            "publication.json": {
              filename: "publication.json",
              size: Buffer.byteLength(index),
              truncated: true,
              raw_url:
                "https://gist.githubusercontent.com/octocat/rawfallback1/raw/publication.json",
            },
          },
        }),
        { status: 200 },
      );
    }
    return new Response(index, { status: 200 });
  };
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/p/rawfallback1`);
  assert.equal(response.status, 200);
  assert.match(await response.text(), /Loaded from the raw file/);
  assert.equal(fetchCount, 2);
});

test("the public server refuses truncated files from non-GitHub raw hosts", async (t) => {
  const fetchImpl: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        id: "rawuntrusted1",
        html_url: "https://gist.github.com/octocat/rawuntrusted1",
        public: true,
        created_at: "2026-07-16T12:00:00Z",
        updated_at: "2026-07-16T12:00:00Z",
        files: {
          "publication.json": {
            filename: "publication.json",
            size: 100,
            truncated: true,
            raw_url: "https://example.com/publication.json",
          },
        },
      }),
      { status: 200 },
    );
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/p/rawuntrusted1`);
  assert.equal(response.status, 422);
  assert.match(await response.text(), /untrusted raw URL/);
});

test("the public server rejects an oversized GitHub API response before reading it", async (t) => {
  const fetchImpl: typeof fetch = async () =>
    new Response("{}", {
      status: 200,
      headers: { "Content-Length": "20000001" },
    });
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/p/oversized1`);
  assert.equal(response.status, 413);
  assert.match(await response.text(), /too large/);
});

test("the public server evicts old publication cache entries", async (t) => {
  const draft = await createTranscriptPublicationDraft({
    title: "Cache entry",
    pane,
    agent,
    assistantLabel: "Codex",
    publicationId: "pub_cacheentry",
    createdAt: "2026-07-16T12:00:00.000Z",
    turns: [turn("turn-1", "assistant", "Cached answer")],
  });
  const index = draft.files["publication.json"];
  let fetchCount = 0;
  const fetchImpl: typeof fetch = async (url) => {
    fetchCount += 1;
    const gistId = String(url).split("/").at(-1)!;
    return new Response(
      JSON.stringify({
        id: gistId,
        html_url: `https://gist.github.com/octocat/${gistId}`,
        public: true,
        created_at: "2026-07-16T12:00:00Z",
        updated_at: "2026-07-16T12:00:00Z",
        files: {
          "publication.json": {
            filename: "publication.json",
            size: Buffer.byteLength(index),
            content: index,
          },
        },
      }),
      { status: 200 },
    );
  };
  // This test deliberately issues 130 requests from one address; the per-client
  // rate limit is exercised separately.
  const server = createQmuxWebServer({ fetchImpl, rateLimit: null });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  for (let index = 0; index < 129; index += 1) {
    const gistId = `cache${index.toString().padStart(4, "0")}`;
    const pageResponse: Response = await fetch(
      `http://127.0.0.1:${address.port}/p/${gistId}`,
    );
    assert.equal(pageResponse.status, 200);
    await pageResponse.arrayBuffer();
  }
  const repeated = await fetch(`http://127.0.0.1:${address.port}/p/cache0000`);
  assert.equal(repeated.status, 200);
  assert.equal(fetchCount, 130);
});

test("a 304 revalidation of an entry evicted mid-flight re-enters the cache through its bounds", async (t) => {
  const draft = await createTranscriptPublicationDraft({
    title: "Revalidated entry",
    pane,
    agent,
    assistantLabel: "Codex",
    publicationId: "pub_revalidate1",
    createdAt: "2026-07-16T12:00:00.000Z",
    turns: [turn("turn-1", "assistant", "Revalidated answer")],
  });
  const index = draft.files["publication.json"];
  let now = 0;
  const fetched: string[] = [];
  let holdRevalidation: Promise<void> | null = null;
  let revalidationStarted = false;
  const fetchImpl: typeof fetch = async (url, init) => {
    const gistId = String(url).split("/").at(-1)!;
    fetched.push(gistId);
    const etag = (init?.headers as Record<string, string> | undefined)?.["If-None-Match"];
    if (etag) {
      revalidationStarted = true;
      await holdRevalidation;
      return new Response(null, { status: 304 });
    }
    return new Response(
      JSON.stringify({
        id: gistId,
        html_url: `https://gist.github.com/octocat/${gistId}`,
        public: true,
        created_at: "2026-07-16T12:00:00Z",
        updated_at: "2026-07-16T12:00:00Z",
        files: {
          "publication.json": {
            filename: "publication.json",
            size: Buffer.byteLength(index),
            content: index,
          },
        },
      }),
      { status: 200, headers: { ETag: `"${gistId}"` } },
    );
  };
  const server = createQmuxWebServer({ fetchImpl, rateLimit: null, now: () => now });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const get = async (gistId: string) => {
    const response = await fetch(`http://127.0.0.1:${address.port}/p/${gistId}`);
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  };

  // The revalidated entry is the oldest; 127 fresher entries fill the cache.
  await get("stale0000");
  now = 50_000;
  for (let n = 1; n < 128; n += 1) await get(`fresh${n.toString().padStart(4, "0")}`);
  // Only stale0000 has expired. Hold its conditional request upstream while a
  // cold load for another gist evicts it from the full cache.
  now = 61_000;
  let release!: () => void;
  holdRevalidation = new Promise((resolve) => { release = resolve; });
  const revalidating = get("stale0000");
  while (!revalidationStarted) await new Promise((resolve) => setTimeout(resolve, 1));
  await get("coldload");
  release();
  await revalidating;

  // The cache holds at most 128 entries, so re-admitting stale0000 must evict
  // the oldest survivor; a raw re-insert leaves 129 entries (and the bytes of
  // the re-inserted entry uncounted).
  fetched.length = 0;
  await get("fresh0001");
  assert.deepEqual(fetched, ["fresh0001"]);
});

test("the public server caps concurrent publication loads", async (t) => {
  const draft = await createTranscriptPublicationDraft({
    title: "Concurrent load",
    pane,
    agent,
    assistantLabel: "Codex",
    publicationId: "pub_concurrent1",
    createdAt: "2026-07-16T12:00:00.000Z",
    turns: [turn("turn-1", "assistant", "Concurrent answer")],
  });
  const index = draft.files["publication.json"];
  let started = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchImpl: typeof fetch = async (url) => {
    started += 1;
    await gate;
    const gistId = String(url).split("/").at(-1)!;
    return new Response(
      JSON.stringify({
        id: gistId,
        html_url: `https://gist.github.com/octocat/${gistId}`,
        public: true,
        created_at: "2026-07-16T12:00:00Z",
        updated_at: "2026-07-16T12:00:00Z",
        files: {
          "publication.json": {
            filename: "publication.json",
            size: Buffer.byteLength(index),
            content: index,
          },
        },
      }),
      { status: 200 },
    );
  };
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const activeRequests = Array.from({ length: 8 }, (_, index) =>
    fetch(`http://127.0.0.1:${address.port}/p/concurrent${index}`),
  );
  while (started < 8) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  const busyResponse = await fetch(
    `http://127.0.0.1:${address.port}/p/concurrent8`,
  );
  assert.equal(busyResponse.status, 503);
  release();
  const responses = await Promise.all(activeRequests);
  for (const response of responses) {
    assert.equal(response.status, 200);
    await response.arrayBuffer();
  }
});

test("the public server negative-caches a missing Gist", async (t) => {
  let fetchCount = 0;
  const fetchImpl: typeof fetch = async () => {
    fetchCount += 1;
    return new Response("Not Found", { status: 404 });
  };
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const first = await fetch(`http://127.0.0.1:${address.port}/p/missing12345`);
  assert.equal(first.status, 404);
  await first.arrayBuffer();
  const second = await fetch(`http://127.0.0.1:${address.port}/p/missing12345`);
  assert.equal(second.status, 404);
  await second.arrayBuffer();
  // The second request for the same missing id is served from the negative
  // cache, so the shared GitHub token is only spent once.
  assert.equal(fetchCount, 1);
});

test("the public server rate-limits the publication route per client", async (t) => {
  let fetchCount = 0;
  const fetchImpl: typeof fetch = async () => {
    fetchCount += 1;
    return new Response("Not Found", { status: 404 });
  };
  const server = createQmuxWebServer({
    fetchImpl,
    rateLimit: { windowMs: 60_000, maxRequests: 3 },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  for (let index = 0; index < 3; index += 1) {
    const allowed: Response = await fetch(
      `http://127.0.0.1:${address.port}/p/ratelimit${index}`,
    );
    assert.equal(allowed.status, 404);
    await allowed.arrayBuffer();
  }
  const limited = await fetch(`http://127.0.0.1:${address.port}/p/ratelimit9`);
  assert.equal(limited.status, 429);
  assert.ok(limited.headers.get("retry-after"));
  await limited.arrayBuffer();
});

test("the public server uses Fly-Client-IP for rate limits on Fly", async (t) => {
  const fetchImpl: typeof fetch = async () =>
    new Response("Not Found", { status: 404 });
  const server = createQmuxWebServer({
    fetchImpl,
    rateLimit: { windowMs: 60_000, maxRequests: 1 },
    trustFlyClientIp: true,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const request = (gistId: string, clientIp: string) =>
    fetch(`http://127.0.0.1:${address.port}/p/${gistId}`, {
      headers: { "Fly-Client-IP": clientIp },
    });
  const firstClient = await request("flyclient001", "203.0.113.1");
  assert.equal(firstClient.status, 404);
  await firstClient.arrayBuffer();
  const secondClient = await request("flyclient002", "203.0.113.2");
  assert.equal(secondClient.status, 404);
  await secondClient.arrayBuffer();
  const limited = await request("flyclient003", "203.0.113.1");
  assert.equal(limited.status, 429);
  await limited.arrayBuffer();
  const invalidHeader = await request("flyclient004", "not-an-ip");
  assert.equal(invalidHeader.status, 404);
  await invalidHeader.arrayBuffer();
  const invalidHeaderLimited = await request("flyclient005", "still-not-an-ip");
  assert.equal(invalidHeaderLimited.status, 429);
  await invalidHeaderLimited.arrayBuffer();
});

test("the public server ignores Fly-Client-IP outside Fly", async (t) => {
  const fetchImpl: typeof fetch = async () =>
    new Response("Not Found", { status: 404 });
  const server = createQmuxWebServer({
    fetchImpl,
    rateLimit: { windowMs: 60_000, maxRequests: 1 },
    trustFlyClientIp: false,
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const first = await fetch(`http://127.0.0.1:${address.port}/p/socketclient01`, {
    headers: { "Fly-Client-IP": "203.0.113.1" },
  });
  assert.equal(first.status, 404);
  await first.arrayBuffer();
  const limited = await fetch(
    `http://127.0.0.1:${address.port}/p/socketclient02`,
    { headers: { "Fly-Client-IP": "203.0.113.2" } },
  );
  assert.equal(limited.status, 429);
  await limited.arrayBuffer();
});

test("the public server backs off all ids after an upstream rate limit", async (t) => {
  let fetchCount = 0;
  const fetchImpl: typeof fetch = async () => {
    fetchCount += 1;
    return new Response("rate limited", {
      status: 403,
      headers: { "x-ratelimit-remaining": "0" },
    });
  };
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const first = await fetch(`http://127.0.0.1:${address.port}/p/cooldown0001`);
  assert.equal(first.status, 503);
  await first.arrayBuffer();
  // A different id must not spend another upstream call while the shared token
  // is in its cooldown.
  const second = await fetch(`http://127.0.0.1:${address.port}/p/cooldown0002`);
  assert.equal(second.status, 503);
  await second.arrayBuffer();
  assert.equal(fetchCount, 1);
});

test("the landing page renders the app replica and its own image policy", async (t) => {
  const fetchImpl: typeof fetch = async () => {
    throw new Error("the landing page must not call upstream");
  };
  const server = createQmuxWebServer({
    fetchImpl,
    publicOrigin: "https://qmux.app",
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/`);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(body, /class="hero-title-prefix">All-in-one terminal for /);
  for (const phrase of [
    "long-running agents",
    "live artifacts",
    "vertical tabs",
    "worktrees",
    "reading the transcript",
    "architecture diagrams",
    "multiplexing work",
  ]) {
    assert.match(body, new RegExp(`class="hero-title-phrase">${phrase}<`));
  }
  assert.match(body, /class="visually-hidden">All-in-one terminal for long-running agents</);
  assert.match(
    body,
    /A multi-tab coding agent terminal that renders transcripts in full detail, so you can use CLIs like desktop agents\./,
  );
  assert.match(
    body,
    /class="hero-lead">\s*<h1[^>]*>[\s\S]*class="hero-title-rotator"[\s\S]*<\/h1>\s*<div class="intro-copy">/,
  );
  assert.match(body, /@keyframes hero-title-phrase-cycle/);
  assert.match(body, /prefers-reduced-motion: reduce[\s\S]*hero-title-phrase:first-child/);
  assert.match(body, /aria-label="Supported agents"/);
  assert.match(body, /class="hero-agents"/);
  for (const label of [
    "Claude Code",
    "Codex",
    "OpenCode",
    "Grok",
    "Muse",
    "Pi",
    "Cursor",
    "Devin",
    "Antigravity",
    "fx",
  ]) {
    assert.match(body, new RegExp(`class="visually-hidden">${label}<`));
    assert.match(body, new RegExp(`data-label="${label}"`));
  }
  assert.match(body, /class="page-stage"/);
  assert.match(body, /class="hero-stage"/);
  assert.match(body, /class="hero-actions"/);
  assert.match(body, /class="cta-pill" href="https:\/\/github\.com\/raykyri\/qmux\/releases"/);
  assert.match(body, /class="cta-ghost" href="https:\/\/github\.com\/raykyri\/qmux"/);
  const heroAgentMarkup = (label: string) => {
    const markup = body.match(new RegExp(`<li data-label="${label}">[\\s\\S]*?</li>`))?.[0];
    assert.ok(markup, `missing hero mark for ${label}`);
    return markup;
  };
  assert.match(heroAgentMarkup("Codex"), /<path d="M9\.205 8\.658/);
  assert.match(heroAgentMarkup("Devin"), /<path d="M2\.033 9\.867/);
  assert.match(heroAgentMarkup("Pi"), /width="16" height="16"/);
  assert.doesNotMatch(body, /class="visually-hidden">ACP</);
  assert.doesNotMatch(body, /href="#features"/);
  assert.doesNotMatch(body, /id="features"/);
  assert.match(body, /html \{\s*scroll-behavior: smooth;/);
  assert.match(body, /href="https:\/\/github\.com\/raykyri\/qmux\/releases"/);
  assert.doesNotMatch(body, /releases\/download|\.dmg|Download v\d/);
  // The hero ships the HTML replica of the app window, not a screenshot.
  assert.match(body, /class="app-mockup"/);
  assert.match(body, /class="app-shell has-turn-sidebar"/);
  const appMockup = body.indexOf('class="app-mockup"');
  const productThesis = body.indexOf('class="product-thesis"');
  const miniMockups = body.indexOf('class="mini-mockups"');
  const researchProductIntro = body.indexOf('class="research-product-intro"');
  const researchProductShot = body.indexOf('class="research-product-shot"');
  const secondAppMockup = body.indexOf('class="app-mockup"', appMockup + 1);
  assert.ok(
    appMockup >= 0 &&
      productThesis > appMockup &&
      miniMockups > productThesis &&
      researchProductIntro > miniMockups &&
      researchProductShot > researchProductIntro &&
      secondAppMockup > researchProductShot,
  );
  assert.doesNotMatch(body, /secondary-product-/);
  assert.doesNotMatch(body, /Choose your own adventure\./);
  assert.match(
    body,
    /Queue the next task, branch into a worktree, and preview what your agent builds\./,
  );
  assert.match(body, /Desktop conveniences for terminal agents\.<\/h2>/);
  assert.doesNotMatch(
    body,
    /Use your terminal agents like a desktop app, or switch modes when you need it\./,
  );
  assert.match(body, /What should we investigate next\?/);
  const slashQueueHead = body.indexOf(
    "/fork Review with a fanout of Claude and Codex subagents",
  );
  const slashQueueTail = body.indexOf(
    "Now write a plan for phase 3, key decisions at the end",
  );
  assert.ok(slashQueueHead >= 0 && slashQueueTail > slashQueueHead);
  assert.doesNotMatch(body, /qmux running a Codex agent over the Porffor JavaScript engine/);
  assert.doesNotMatch(body, /Play the session/);
  assert.doesNotMatch(body, /Type in the composer to queue a turn/);
  assert.doesNotMatch(body, /Dozens of hand-picked features/);
  assert.doesNotMatch(body, /feature-product-|feature-list/);
  assert.match(body, /Antigravity/);
  assert.doesNotMatch(body, /Lorem ipsum/);
  // The FAQ and footer brand mark have been removed completely.
  assert.doesNotMatch(body, /href="#faq-title"/);
  assert.doesNotMatch(body, /id="faq"/);
  assert.doesNotMatch(body, /What&#x27;s the business model\?/);
  assert.doesNotMatch(body, /class="footer-mark"/);
  // Absolute social/canonical URLs, which relative ones would not give scrapers.
  assert.match(body, /property="og:image" content="https:\/\/qmux\.app\/qmux\.png"/);
  assert.match(body, /rel="canonical" href="https:\/\/qmux\.app\/"/);

  // The replica is complete before any script runs, and it carries the shared
  // step timeline the enhancement replays from.
  assert.match(
    body,
    /data-mock-features="replay queue groups sessions panes panels menus sidebar-menus images disclosures"/,
  );
  // Every visible sidebar tab ships a complete terminal/transcript pair in
  // each replica. The defaults are visible without JavaScript and the
  // enhancement swaps the rest independently.
  // Two replicas list all fourteen tabs; the research replica ships only the
  // default session's terminal/transcript pair, because its mode toggle is what
  // it demonstrates rather than session switching.
  assert.equal((body.match(/data-mock-session-tab=/g) ?? []).length, 28);
  assert.equal((body.match(/data-mock-session-view=/g) ?? []).length, 30);
  assert.ok((body.match(/class="mock-terminal-block"/g) ?? []).length >= 130);
  assert.ok((body.match(/class="mock-terminal-line"/g) ?? []).length >= 500);
  assert.equal((body.match(/data-mock-session-status="active"/g) ?? []).length, 8);
  assert.equal((body.match(/class="turn-thinking"/g) ?? []).length, 5);
  assert.match(body, /data-mock-session-view="qmux-landing-transcript"/);
  assert.match(body, /data-mock-session-view="porffor-replace-all" hidden/);
  assert.match(body, /data-mock-session-view="nanochat-tokenizer" hidden/);
  assert.match(body, /\.app-mockup \.turn-timeline \{[^}]*overflow-y: auto;/s);
  assert.ok(
    body.indexOf('<span class="pane-group-name">qmux</span>') <
      body.indexOf('<span class="pane-group-name">porffor</span>'),
  );
  const porfforNameIndex = body.indexOf('<span class="pane-group-name">porffor</span>');
  const porfforSection = body.slice(body.lastIndexOf("<section", porfforNameIndex), porfforNameIndex);
  assert.match(porfforSection, /pane-group has-panes is-active-group/);
  assert.doesNotMatch(porfforSection, /is-collapsed/);
  assert.match(
    body,
    /title="autoresearch on gcp_box \(gcp-builder\.us-central1-a\.tdx-1-468104\)"/,
  );
  assert.match(body, /class="lucide pane-group-folder pane-group-remote-icon"/);
  assert.match(body, /data-mock-group="autoresearch"/);
  assert.match(body, /class="pane-group-name">autoresearch@gcp_box<\/span>/);
  assert.doesNotMatch(body, /pane-group-remote-label/);
  assert.match(body, /class="turn-image"/);
  assert.match(body, /src="\/qmux\.png"/);
  assert.match(body, /alt="The qmux desktop interface"/);
  assert.equal((body.match(/data-mock-image-src="\/qmux\.png"/g) ?? []).length, 2);
  assert.equal((body.match(/data-mock-image-lightbox="true"/g) ?? []).length, 1);
  assert.match(body, /class="mock-image-lightbox-img"[^>]*width="2704" height="1704"/);
  assert.doesNotMatch(body, /qmux desktop layout reference/);
  assert.match(body, /class="turn-card role-assistant turn-image-card" data-step="12"/);
  assert.equal(
    (body.match(/data-mock-visualization="recent-activity-design\.fragment\.html"/g) ?? [])
      .length,
    2,
  );
  assert.match(body, /class="turn-visualization-attachment"/);
  assert.match(body, />Recent activity design</);
  assert.match(body, />Interactive visualization</);
  assert.match(body, /data-mock-browser-page="visualization" hidden/);
  assert.match(body, /\.\/porf \/tmp\/replaceall-smoke\.js/);
  assert.match(body, /10 passed in 0\.42s/);
  assert.match(body, /All results match for block_size=512\./);
  assert.doesNotMatch(body, /runner\/index\.js/);
  assert.doesNotMatch(body, /out\.wasm/);
  // Header panels are rendered in the markup rather than being built at runtime;
  // the artifact tray is the initial view, while transient popovers start closed.
  assert.match(body, /data-mock-panel="prompt-library" hidden/);
  assert.match(body, /aria-label="Prompt library"/);
  assert.match(body, /class="prompt-library-section-label">Global</);
  assert.match(body, /class="prompt-library-section-label">Project</);
  assert.match(body, /class="prompt-library-section-path" title="~\/code\/qmux"/);
  assert.match(body, /aria-label="Collapse left sidebar"/);
  assert.match(body, /data-mock-menu-action="queue-split"/);
  assert.match(body, /data-mock-action="journal"/);
  assert.match(body, /data-mock-panel="journal" hidden/);
  assert.equal((body.match(/data-mock-panel="journal" hidden/g) ?? []).length, 1);
  assert.match(body, /Show notifications/);
  assert.match(body, /Mark all read/);
  assert.match(body, /CI finished on main/);
  assert.match(body, /data-mock-panel="artifacts"/);
  assert.doesNotMatch(body, /data-mock-panel="artifacts" hidden/);
  assert.match(body, /data-mock-panel="browser" hidden/);
  // Message and composer overflow menus also ship as closed, inert markup;
  // enhancement only gives their ellipsis triggers open/close behavior.
  assert.match(body, /data-mock-menu="message"[^>]*hidden/);
  assert.match(body, /data-mock-menu="composer"[^>]*hidden/);
  assert.match(body, /Copy transcript as JSON/);
  // Collapsing a pane needs a way back: the unified titlebar hosts the left
  // sidebar toggle and appearance switch, while the collapsed right pane floats
  // its restore control at top-right.
  assert.match(body, /class="app-titlebar is-mac"/);
  assert.match(body, /data-mock-action="toggle-sidebar"/);
  assert.match(body, /data-mock-action="toggle-appearance"/);
  assert.match(body, /data-mock-action="show-right"/);
  // The sidebar's right-click menus ship closed: one details menu per tab and
  // one group menu per group, mirroring the app's pairing.
  assert.equal((body.match(/data-mock-tab-menu=/g) ?? []).length, 14);
  assert.equal((body.match(/data-mock-group-menu=/g) ?? []).length, 7);
  assert.match(body, /class="pane-context-details"/);
  assert.match(body, /Export to Agents…/);
  assert.match(body, /data-mock-menu-collapse/);
  assert.match(body, /Close group/);
  assert.match(body, /<span>Add split below<\/span>/);
  assert.match(body, /<span>Add split to the right<\/span>/);
  assert.match(body, /<span>Split left and right<\/span>/);
  assert.match(body, /<span>Join with terminal below<\/span>/);
  assert.match(body, /<span>Detach from split<\/span>/);
  assert.match(body, /<span>Branches and worktrees…<\/span>/);
  assert.doesNotMatch(body, /<span>Split terminal<\/span>/);
  // The second replica opens in research mode on the feed: an inline
  // composer, the question stream, a rail with filters and pins, and hidden
  // page and Recent Activity views.
  assert.match(body, /data-mock-features="research journal research-menus disclosures"/);
  assert.match(body, /class="app-shell has-turn-sidebar is-research-mode"/);
  assert.match(body, /class="sidebar-mode-toggle is-titlebar"/);
  assert.match(body, /data-mock-mode="terminal"/);
  assert.match(body, /data-mock-mode="research"/);
  assert.match(body, /data-mock-research-feed/);
  assert.match(body, /class="research-feed-column"/);
  assert.match(body, /class="research-feed-rail"/);
  assert.equal((body.match(/data-mock-research-pin-entry=/g) ?? []).length, 2);
  assert.equal((body.match(/data-mock-research-item=/g) ?? []).length, 8);
  assert.equal((body.match(/data-mock-research-doc=/g) ?? []).length, 9);
  assert.match(body, /data-mock-research-open="journal" data-mock-research-title="Recent Activity"/);
  assert.match(body, /class="research-inline-spinner"/);
  assert.match(body, /class="research-feed-status-dot is-unseen"/);
  assert.match(body, /class="research-folder-switcher is-titlebar"/);
  assert.match(body, /aria-label="Switch to light mode"/);
  assert.match(body, /aria-label="Conversation history"/);
  assert.match(body, /aria-label="Clear artifacts"/);
  assert.match(body, /class="pane-tab-gitmeta"/);
  // The hidden reader ships every page, ready to open from the feed: a title,
  // marked passages, an anchored follow-up card, and the thread composer.
  assert.match(body, /data-mock-research-reader="true" hidden/);
  assert.match(body, /data-mock-research-doc="scrollback-reflow" hidden/);
  assert.match(body, /data-mock-research-doc="journal" hidden/);
  assert.match(body, /class="research-breadcrumb" aria-label="Agents path"/);
  assert.match(body, /data-mock-research-back-feed/);
  assert.match(body, /class="research-prompt is-title"/);
  assert.match(body, /class="research-model-label"/);
  assert.match(body, /class="mock-research-mark is-saved"/);
  assert.match(body, /class="mock-research-mark is-anchor"/);
  assert.match(body, /class="control-button research-followup-card is-anchored" style="top:96px"/);
  assert.match(body, /class="research-followup-unread"/);
  assert.doesNotMatch(body, /Continues the thread under this answer/);
  assert.match(body, /Type your query/);
  assert.match(body, /2 follow-ups/);
  assert.match(body, /aria-label="Copy answer as Markdown"/);
  // A run still streaming carries its segment's own terminal and cancel controls.
  assert.match(body, /class="control-button research-segment-action">Cancel</);
  // Recent Activity is reachable from the feed toolbar: a composer, an undo bar
  // that ships closed, a query card, and a feed holding a note, a link, and a tweet.
  assert.match(body, /data-mock-journal-input/);
  assert.match(body, /Add a note or paste a URL/);
  assert.match(body, /data-mock-journal-undo="true" hidden/);
  assert.match(body, /data-mock-recent-activity/);
  assert.match(body, /class="recent-activity-day-label">Today</);
  assert.match(body, /You asked Claude Opus/);
  assert.match(body, /You saved Note/);
  assert.match(body, /aria-label="Open agents"/);
  assert.match(body, /class="recent-query-card"/);
  assert.match(body, /2 min ago/);
  assert.match(body, /title="web\/landing\/mockupData.ts">mockupData.ts</);
  assert.doesNotMatch(body, /data-mock-journal-entry="[^"]*"[\s\S]{0,80}recent-query-card/);
  assert.equal((body.match(/data-mock-journal-entry=/g) ?? []).length, 3);
  assert.match(body, /class="journal-entry is-note"/);
  assert.match(body, /class="journal-entry is-link"/);
  assert.match(body, /class="journal-entry is-tweet"/);
  assert.match(body, /class="journal-tweet-handle">@terminalnotes</);
  assert.match(body, /class="journal-tweet-quote"/);
  assert.match(body, /class="journal-tweet-avatar journal-tweet-avatar-fallback"/);
  // The card is a timeline post, not an embed: avatar in its own column, a
  // one-line header ending in the age, and counts rendered as metadata.
  assert.match(body, /class="journal-tweet-avatar-link"/);
  assert.match(body, /class="journal-tweet-main"/);
  assert.match(body, /class="journal-tweet-age">Aug 24</);
  assert.match(body, /class="journal-tweet-stat"/);
  assert.match(body, /class="journal-tweet-verified"/);
  assert.doesNotMatch(body, /journal-tweet-foot/);
  // A resting sidebar shows no ⌘-number hints: those appear only while the
  // modifier is held, which a still frame cannot represent.
  assert.doesNotMatch(body, /pane-tab-shortcut-hint/);
  // The replica fetches nothing from anyone else's host, tweet media included.
  assert.equal((body.match(/src="https?:\/\//g) ?? []).length, 0);
  // Both menu families ship closed, carrying the app's own keycaps.
  assert.equal((body.match(/data-mock-research-menu=/g) ?? []).length, 8);
  assert.equal((body.match(/data-mock-journal-menu=/g) ?? []).length, 3);
  assert.match(body, /data-mock-research-menu="scrollback-reflow"[^>]*hidden/);
  assert.match(body, /data-mock-journal-menu="journal-embed-tweet"[^>]*hidden/);
  assert.match(body, /<kbd class="context-menu-shortcut is-keycap">A<\/kbd>/);
  assert.match(body, /<kbd class="context-menu-shortcut is-keycap">D<\/kbd>/);
  assert.match(body, /<span>Open on X<\/span>/);
  assert.match(body, /data-mock-journal-delete/);
  // Four miniature feature replicas sit below the window replica in the hero,
  // each an inert illustration captioned like a feature card.
  assert.equal((body.match(/class="mini-mockup"/g) ?? []).length, 4);
  assert.match(body, /Worktree management/);
  assert.match(body, /View and manage worktrees without CLI commands/);
  assert.match(body, /Artifact viewer/);
  assert.match(body, /choose View as site to simulate serving artifacts on a local server\./);
  assert.match(body, /Connect an SSH workspace for shells, Claude Code, or Codex/);
  assert.match(body, /class="composer-slash-token">\/copy</);
  assert.match(body, /Preview documents and mockups, with static sites scoped to a folder/);
  assert.match(body, /Interactive composer/);
  assert.match(body, /Queue prompts, fork sessions, and copy the last message/);
  assert.match(body, /Read earlier turns and jump back to the latest response/);
  assert.match(body, /class="composer-slash-token">\/fork</);
  assert.match(body, /Fork this session/);
  assert.match(body, /Fork into a new worktree/);
  assert.match(body, /data-step="5"/);
  // Replay staging is inert unless the pre-paint bootstrap activates it, so the
  // serialized default session remains complete when JavaScript is unavailable.
  assert.equal(/class="[^"]*is-pending/.test(body), false);
  assert.match(body, /data-replay-pending=""/);
  assert.match(body, /html\.mock-replay-boot \.app-mockup \[data-replay-pending\]/);
  // Enhancement is in separate files, never an inline script. The small
  // bootstrap blocks parsing so it can select the first replay frame before
  // the mockup paints; the full behavior remains deferred.
  assert.match(body, /<script src="\/mockup-boot\.js"><\/script>/);
  assert.match(body, /<script src="\/mockup\.js" defer/);
  assert.ok(body.indexOf('src="/mockup-boot.js"') < body.indexOf('class="app-mockup"'));

  const csp = response.headers.get("content-security-policy") ?? "";
  // The landing page serves its logo and enhancement script from disk, so it
  // relaxes img-src and script-src to 'self' — and nothing inline may execute.
  assert.match(csp, /img-src 'self'/);
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /default-src 'none'/);
});

test("the landing page's enhancement script is served as JavaScript", async (t) => {
  const fetchImpl: typeof fetch = async () => {
    throw new Error("static assets must not call upstream");
  };
  const server = createQmuxWebServer({ fetchImpl });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const response = await fetch(`http://127.0.0.1:${address.port}/mockup.js`);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") ?? "", /text\/javascript/);
  assert.equal(response.headers.get("x-content-type-options"), "nosniff");
  assert.match(body, /querySelectorAll\("\.app-mockup"\)/);
  assert.match(body, /for \(const mockup of mockups\)/);
  assert.match(body, /createImageLightbox/);
  assert.match(body, /createResearch/);
  assert.match(body, /createJournal/);
  assert.match(body, /createResearchMenus/);
  assert.match(body, /querySelectorAll\("\[data-mock-visualization\]"\)/);
  assert.match(body, /showBrowserPage\("visualization"\)/);

  const bootResponse = await fetch(`http://127.0.0.1:${address.port}/mockup-boot.js`);
  const bootBody = await bootResponse.text();
  assert.equal(bootResponse.status, 200);
  assert.match(bootResponse.headers.get("content-type") ?? "", /text\/javascript/);
  assert.equal(bootResponse.headers.get("x-content-type-options"), "nosniff");
  assert.match(bootBody, /mock-replay-boot/);
});
