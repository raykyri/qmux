import assert from "node:assert/strict";
import { after, afterEach, test } from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement as h } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

const dom = new JSDOM('<!doctype html><div id="root"></div>', {
  url: "http://localhost",
  pretendToBeVisual: true,
});
for (const key of [
  "window",
  "document",
  "HTMLElement",
  "Element",
  "Node",
  "DOMRect",
  "CustomEvent",
  "Event",
  "MouseEvent",
  "KeyboardEvent",
]) {
  Object.defineProperty(globalThis, key, { value: (dom.window as any)[key], configurable: true });
}
Object.assign(globalThis, {
  IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: (fn: () => void) => setTimeout(fn, 0),
});
dom.window.HTMLElement.prototype.scrollIntoView = () => {};
const { createRoot } = await import("react-dom/client");
const { default: Select } = await import("../src/components/ui/Select");
const { default: ResearchFolderSwitcher } = await import(
  "../src/components/research/ResearchFolderSwitcher"
);
const { default: TranscriptPickerLink } = await import("../src/components/TranscriptPickerLink");
const { default: LinkContextMenu } = await import("../src/components/LinkContextMenu");
const { default: ImageLightbox } = await import("../src/components/ImageLightbox");
const { default: DiagramLightbox } = await import("../src/components/DiagramLightbox");
const { openImageLightbox, closeImageLightbox } = await import("../src/lib/imageLightbox");
const { openDiagramLightbox, closeDiagramLightbox } = await import("../src/lib/diagramLightbox");
const { requestResearchFolderMenuToggle } = await import("../src/lib/researchShortcuts");
const { default: EmptyPromptCards } = await import("../src/components/EmptyPromptCards");
const { default: PromptLibraryMenu } = await import("../src/components/PromptLibraryMenu");
const { listenToComposerInsert } = await import("../src/lib/promptLibrary");
const container = document.getElementById("root")!;
let root = createRoot(container);
const click = async (el: Element) =>
  act(() => {
    el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
async function key(value: string, shiftKey = false) {
  await act(async () => {
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: value, shiftKey, bubbles: true, cancelable: true }),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
  });
}
afterEach(async () => {
  await act(() => {
    closeImageLightbox();
    closeDiagramLightbox();
    root.unmount();
  });
  clearMocks();
  document.body.innerHTML = "";
  document.body.appendChild(container);
  root = createRoot(container);
});
after(async () => {
  await act(() => root.unmount());
  dom.window.close();
});

test("an open Select closes and rejects choices when disabled, including re-enabling", async () => {
  const choices: string[] = [];
  const props = {
    value: "one",
    options: [
      { value: "one", label: "One" },
      { value: "two", label: "Two" },
    ],
    onChange: (v: string) => choices.push(v),
  };
  await act(() => root.render(h(Select, props)));
  await click(document.querySelector("[role=combobox]")!);
  const staleOption = document.querySelectorAll("[role=option]")[1];
  await act(() => root.render(h(Select, { ...props, disabled: true })));
  assert.equal(document.querySelector("[role=listbox]"), null);
  await click(staleOption);
  assert.deepEqual(choices, []);
  await act(() => root.render(h(Select, props)));
  assert.equal(document.querySelector("[role=listbox]"), null);
  await click(document.querySelector("[role=combobox]")!);
  await click(document.querySelectorAll("[role=option]")[1]);
  assert.deepEqual(choices, ["two"]);
});

test("an anchored select closes when its view is hidden instead of moving to the origin", async () => {
  await act(() => root.render(h("div", { id: "picker-view" }, h(Select, {
    value: "one",
    options: [{ value: "one", label: "One" }],
    onChange: () => {},
  }))));
  await click(document.querySelector("[role=combobox]")!);
  assert.ok(document.querySelector("[role=listbox]"));
  await act(() => {
    document.getElementById("picker-view")!.hidden = true;
    window.dispatchEvent(new Event("resize"));
  });
  assert.equal(document.querySelector("[role=listbox]"), null);
});

test("folder shortcut opens focused menu with arrows, typeahead, Escape and Tab dismissal", async () => {
  await act(() =>
    root.render(
      h(ResearchFolderSwitcher, {
        folders: [
          { id: "a", name: "Alpha", dir: "/a" },
          { id: "b", name: "Beta", dir: "/b" },
        ] as any,
        scope: "a",
        treeCounts: new Map(),
        folderPickerBusy: true,
        shortcutHintsShown: false,
        onSelectScope: () => {},
        onNewFolder: async () => null,
        onOpenFolder: async () => {},
        onRenameFolder: () => {},
        onMoveFolder: async () => {},
        onRemoveFolder: () => {},
      }),
    ),
  );
  const trigger = document.querySelector<HTMLButtonElement>(".research-folder-trigger")!;
  await act(() => requestResearchFolderMenuToggle());
  assert.match(document.activeElement!.textContent!, /Alpha/);
  await key("ArrowDown");
  assert.match(document.activeElement!.textContent!, /Beta/);
  await key("a");
  assert.match(document.activeElement!.textContent!, /Alpha/);
  await key("Escape");
  assert.equal(document.querySelector("[role=menu]"), null);
  assert.equal(document.activeElement, trigger);
  await act(() => requestResearchFolderMenuToggle());
  await key("Tab");
  assert.equal(document.querySelector("[role=menu]"), null);
  assert.equal(document.activeElement, trigger); // browser subsequently performs the normal Tab step
});

test("transcript listbox navigates, selects and allows deselecting the active session", async () => {
  const selected: Array<string | null> = [];
  await act(() =>
    root.render(
      h(TranscriptPickerLink, {
        options: [
          { path: "/a", modifiedMs: 2, title: "Alpha" },
          { path: "/b", modifiedMs: 1, title: "Beta" },
        ] as any,
        activePath: "/a",
        onSelect: (path) => selected.push(path),
      }),
    ),
  );
  const trigger = document.querySelector<HTMLButtonElement>("[role=combobox]")!;
  trigger.focus();
  await key("ArrowDown");
  await key("ArrowDown");
  await key("Enter");
  assert.deepEqual(selected, ["/b"]);
  await click(trigger);
  await click(document.querySelectorAll("[role=option]")[0]);
  assert.deepEqual(selected, ["/b", null]);
  await click(trigger);
  await key("Escape");
  assert.equal(document.activeElement, trigger);
});

test("link context menu focuses actions and restores focus on Escape", async () => {
  const trigger = document.createElement("button");
  document.body.appendChild(trigger);
  trigger.focus();
  let closed = false;
  await act(() =>
    root.render(
      h(LinkContextMenu, {
        x: 20,
        y: 30,
        canOpenInternal: true,
        onOpenInternal: () => {},
        onOpenExternal: () => {},
        onClose: () => {
          closed = true;
        },
      }),
    ),
  );
  assert.equal(document.activeElement!.textContent, "Open");
  await key("ArrowDown");
  assert.equal(document.activeElement!.textContent, "Open in browser");
  await key("Escape");
  assert.ok(closed);
  assert.equal(document.activeElement, trigger);
});

test("local file menu dispatches reveal, default app, and copies the full CSR path", async () => {
  const { transcriptFileTarget, safeTranscriptHref } = await import("../src/lib/links");
  const { writeClipboardText } = await import("../src/lib/clipboard");
  const path = "/Users/raymond/Downloads/AKA-Development-CI.Ro4SYd/AKA_Development_CI.csr";
  const target = transcriptFileTarget(safeTranscriptHref(path)!)!.path;
  let copied: unknown;
  mockIPC((command, args) => {
    if (command === "plugin:clipboard-manager|write_text") copied = args.text;
  });
  const actions: string[] = [];
  await act(() => root.render(h(LinkContextMenu, {
    x: 20, y: 30, canOpenInternal: false,
    externalLabel: "Reveal in Finder", externalKind: "reveal",
    onOpenInternal: () => { throw Error("CSR cannot be previewed"); },
    onOpenExternal: () => { actions.push("reveal"); },
    onOpenWithDefaultApp: () => { actions.push("default"); },
    onCopy: () => { void writeClipboardText(target); },
    onClose: () => { actions.push("close"); },
  })));
  const items = document.querySelectorAll("[role=menuitem]");
  assert.equal(items.length, 3);
  for (const item of items) await click(item);
  assert.deepEqual(actions, ["close", "reveal", "close", "default", "close"]);
  assert.equal(copied, path);
});

test("research links retain the originating node for clicks and context menus", async () => {
  const { default: TranscriptMarkdown, TranscriptLinkActionsProvider } = await import("../src/components/TranscriptMarkdown");
  const origins: Array<string | undefined> = [];
  const record = (_url: string, trigger?: HTMLElement) => {
    origins.push(trigger?.closest<HTMLElement>("[data-node-id]")?.dataset.nodeId);
  };
  await act(() => root.render(h(TranscriptLinkActionsProvider, {
    actions: { fileLinks: true, openLink: record, openLinkMenu: (url, _x, _y, trigger) => record(url, trigger) },
  }, h("div", { "data-node-id": "root-node" },
    h("div", { "data-node-id": "child-node" },
      h(TranscriptMarkdown, { text: "[Result](reports/result.html#summary)", artifactLinks: false }),
    ),
  ))));
  const link = document.querySelector("a")!;
  await click(link);
  await act(() => { link.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
  assert.deepEqual(origins, ["child-node", "child-node"]);
});

for (const kind of ["image", "diagram"] as const) {
  test(`${kind} lightbox traps focus, inerts the app, and restores focus on close`, async () => {
    await act(() => root.render(h(kind === "image" ? ImageLightbox : DiagramLightbox)));
    const trigger = document.createElement("button");
    container.appendChild(trigger);
    trigger.focus();
    await act(() =>
      kind === "image"
        ? openImageLightbox({ src: "data:image/png;base64,", alt: "Preview" })
        : openDiagramLightbox({ lang: "dot", label: "Graph", svg: "<svg></svg>" }),
    );
    const close = document.querySelector<HTMLButtonElement>(".image-lightbox-close")!;
    assert.equal(document.activeElement, close);
    assert.equal(container.inert, true);
    await key("Tab");
    assert.equal(document.activeElement, close);
    await key("Tab", true);
    assert.equal(document.activeElement, close);
    await key("Escape");
    assert.equal(document.querySelector("[role=dialog]"), null);
    assert.equal(document.activeElement, trigger);
    assert.equal(container.inert, undefined);
  });
}

test("app-level Escape dispatch keeps priority over the media dialog listener", async () => {
  await act(() => root.render(h(ImageLightbox)));
  let appHandled = false;
  const dispatch = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      appHandled = true;
      event.stopImmediatePropagation();
      event.stopPropagation();
      closeImageLightbox();
    }
  };
  window.addEventListener("keydown", dispatch, true);
  try {
    await act(() => openImageLightbox({ src: "data:image/png;base64,", alt: "Preview" }));
    await key("Escape");
    assert.equal(appHandled, true);
    assert.equal(document.querySelector("[role=dialog]"), null);
  } finally {
    window.removeEventListener("keydown", dispatch, true);
  }
});

test("remote link menu skips unavailable cache, copies, and restores focus on Tab", async () => {
  const trigger = document.createElement("button");
  document.body.appendChild(trigger);
  trigger.focus();
  let copied = false;
  let closed = false;
  await act(() => root.render(h(LinkContextMenu, {
    x: 10, y: 10, canOpenInternal: true,
    onOpenInternal: () => undefined, onOpenExternal: () => { throw Error("local action must be hidden"); },
    onClose: () => { closed = true; },
    remoteActions: { cachedAvailable: false, onCached: () => { throw Error("cache unavailable"); }, onCopy: () => { copied = true; } },
  })));
  assert.equal(document.activeElement!.textContent, "Open preview");
  assert.ok((document.querySelectorAll("[role=menuitem]")[1] as HTMLButtonElement).disabled);
  assert.doesNotMatch(document.body.textContent!, /Open in browser|Reveal in Finder|default app/u);
  await key("ArrowDown");
  assert.equal(document.activeElement!.textContent, "Copy remote path");
  await click(document.activeElement!);
  assert.ok(copied); assert.ok(closed); assert.equal(document.activeElement, trigger);
  closed = false;
  (document.querySelector("[role=menuitem]") as HTMLElement).focus();
  await key("Tab");
  assert.ok(closed); assert.equal(document.activeElement, trigger);
});


for (const headerless of [false, true]) {
  test(`prompt cards open their Edit/Delete menu and restore focus (${headerless ? "headerless" : "header"})`, async () => {
    const prompt = { name: "review", content: "Review changes", modifiedMs: 7 };
    let prompts = [prompt];
    const inserted: string[] = [];
    let deletion: unknown;
    mockIPC((command, args) => {
      if (command === "prompt_library_list") return { prompts };
      if (command === "prompt_library_delete") {
        deletion = args;
        prompts = [];
      }
    });
    await act(() => root.render(h("div", { className: "turn-pane" },
      !headerless ? h(PromptLibraryMenu, { agentId: "agent" }) : null,
      h("div", { className: "turn-timeline", tabIndex: 0 },
        h(EmptyPromptCards, {
          promptLibraryAgentId: headerless ? null : "agent",
          onInsert: (text: string) => inserted.push(text),
        }),
      ),
    )));
    const card = document.querySelector<HTMLButtonElement>(".turn-empty-prompt-card")!;
    await click(card);
    assert.deepEqual(inserted, [prompt.content]);
    const openContext = async () => act(() => {
      card.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 90, clientY: 100 }));
    });
    await openContext();
    assert.equal(document.activeElement?.textContent, "Edit");
    await key("ArrowDown");
    assert.equal(document.activeElement?.textContent, "Delete");
    await key("Escape");
    assert.equal(document.querySelector('[aria-label="Prompt options"][role="menu"]'), null);
    assert.equal(document.activeElement, card);

    await openContext();
    await click(document.activeElement!);
    assert.equal(document.querySelector('[role="dialog"]')?.getAttribute("aria-label"), "Edit prompt");
    assert.equal(document.querySelector<HTMLInputElement>(".prompt-library-name-input")?.value, "review");
    await key("Escape");
    assert.equal(document.activeElement, card);

    await key("F10", true);
    assert.equal(document.activeElement?.textContent, "Edit");
    await key("Tab");
    assert.equal(document.querySelector('[aria-label="Prompt options"][role="menu"]'), null);

    await openContext();
    await key("ArrowDown");
    await click(document.activeElement!);
    assert.equal(document.querySelector('[role="dialog"]')?.getAttribute("aria-label"), "Delete prompt");
    await click(document.querySelector(".confirm-dialog-actions button:last-child")!);
    assert.deepEqual(deletion, {
      name: "review", expectedModifiedMs: 7,
    });
    assert.equal(document.querySelector(".turn-empty-prompt-card"), null);
    assert.equal(document.querySelector('[role="dialog"]'), null);
    assert.equal(document.activeElement, document.querySelector(headerless ? ".turn-timeline" : ".turn-pane-header-button"));
    assert.deepEqual(inserted, [prompt.content], "context-menu actions never insert the prompt");
  });
}


test("reselecting a placeholder prompt already in the composer skips the fill form", async () => {
  const prompt = { name: "review", content: "Review {target}", modifiedMs: 1 };
  mockIPC((command) => command === "prompt_library_list" ? { prompts: [prompt] } : undefined);
  const selections: string[] = [];
  const stop = listenToComposerInsert("agent", (text, onlyIfPresent) => {
    assert.equal(onlyIfPresent, true);
    selections.push(text);
    return true;
  });
  try {
    await act(() => root.render(h("div", { className: "turn-pane" },
      h(PromptLibraryMenu, { agentId: "agent", onInsert: () => assert.fail("must only refocus") }),
    )));
    await click(document.querySelector(".turn-pane-header-button")!);
    await click(document.querySelector(".prompt-library-item-main")!);
    assert.deepEqual(selections, [prompt.content]);
    assert.equal(document.querySelector(".prompt-library-menu"), null);
    assert.equal(document.querySelector(".prompt-library-fill-snippet"), null);
  } finally {
    stop();
  }
});

test("assistant Markdown shares pasted-image reads and lightbox, preserving linked images", async () => {
  const { default: TranscriptMarkdown, TranscriptLinkActionsProvider } = await import("../src/components/TranscriptMarkdown");
  const { default: TranscriptImage } = await import("../src/components/TranscriptImage");
  const { getImageLightbox } = await import("../src/lib/imageLightbox");
  const paths: string[] = [];
  const opened: string[] = [];
  const src = "data:image/png;base64,iVBORw0KGgo=";
  mockIPC((command, args) => {
    assert.equal(command, "read_transcript_image");
    paths.push(args.path);
    return src;
  });
  const text = [
    "![Research harness](/tmp/qmux-fx/harness.png)",
    "![FX session](file:///tmp/qmux-fx/session%20%23.png)",
    "[![Linked](/tmp/qmux-fx/session%20%23.png)](https://example.com/view)",
    "[Report](file:///tmp/report.md)",
  ].join("\n\n");
  await act(async () => root.render(h(TranscriptLinkActionsProvider, {
    actions: { openLink: (url) => opened.push(url), openLinkMenu: () => {} },
  }, h(TranscriptMarkdown, { text, imageBehavior: "transcript", artifactLinks: true }),
  h(TranscriptImage, { marker: "[Image: /tmp/qmux-fx/harness.png]" }))));
  assert.deepEqual(paths, ["/tmp/qmux-fx/harness.png", "/tmp/qmux-fx/session #.png"]);
  const images = [...container.querySelectorAll("img")];
  assert.deepEqual(images.map((img) => img.alt), ["Research harness", "FX session", "Linked", "Pasted image"]);
  assert.ok(images.every((img) => img.src === src));
  assert.equal(container.querySelector("a button"), null);
  await click(images[2]);
  await click(container.querySelectorAll("a")[1]);
  assert.deepEqual(opened, ["https://example.com/view", "qmux-file:/tmp/report.md"]);
  assert.equal(getImageLightbox(), null);
  await click(images[1]);
  assert.deepEqual(getImageLightbox(), { src, alt: "FX session" });
  await act(() => { images[0].dispatchEvent(new Event("error")); });
  assert.equal(container.querySelector(".turn-image-chip")?.textContent, "Research harness");
});

test("local image failures retain alt text and remote and research images bypass IPC", async () => {
  const { default: TranscriptMarkdown } = await import("../src/components/TranscriptMarkdown");
  const paths: string[] = [];
  mockIPC(async (_command, args) => {
    paths.push(args.path);
    throw new Error("unreadable");
  });
  const text = [
    "![Missing](file://localhost/tmp/missing.png)",
    "![Unsupported](/tmp/file.svg)",
    "![Host](file://server/tmp/share.png)",
    "![Invalid](/tmp/%FF.png)",
    "![Remote](https://example.com/image.png)",
    "![Network](//example.com/image.png)",
  ].join("\n\n");
  await act(async () => root.render(h(TranscriptMarkdown, { text, imageBehavior: "transcript" })));
  assert.deepEqual(paths, ["/tmp/missing.png"]);
  assert.deepEqual([...container.querySelectorAll(".turn-image-chip")].map((el) => el.textContent),
    ["Missing", "Unsupported", "Host", "Invalid"]);
  assert.deepEqual([...container.querySelectorAll("img")].map((img) => img.getAttribute("src")),
    ["https://example.com/image.png", "//example.com/image.png"]);
  await act(async () => root.render(h(TranscriptMarkdown, {
    text: text + "\n\n![Local](/tmp/research.png)", imageBehavior: "open",
  })));
  assert.equal(container.querySelector("img"), null);
  assert.ok(container.querySelector(".research-blocked-image"));
  assert.deepEqual(paths, ["/tmp/missing.png"]);
});

test("Command-click retries a sibling HTML link in the default app without a stale preview warning", async () => {
  const { useState } = await import("react");
  const { useLocalLinkAction } = await import("../src/domains/browser/hooks/useLocalLinkAction");
  const { transcriptFileTarget } = await import("../src/lib/links");
  const { default: TranscriptMarkdown, TranscriptLinkActionsProvider } = await import("../src/components/TranscriptMarkdown");
  const path = "../qmux-research-redesign/index.html";
  const warning = "outside this pane's preview folders";
  const calls: string[] = [];
  let rejectPreview: ((reason: string) => void) | undefined;
  mockIPC(async (command, args) => {
    assert.equal(args.path, path);
    calls.push(command);
    if (command === "browser_open_local_path") {
      if (calls.length === 1) throw warning;
      return new Promise((_, reject) => { rejectPreview = reject; });
    }
  });
  function Transcript() {
    const [error, setError] = useState<string | null>(null);
    const { runLocalLinkAction: run } = useLocalLinkAction(setError);
    return h(TranscriptLinkActionsProvider, {
      actions: {
        openLink: (url, _trigger, external) => {
          void run("pane", transcriptFileTarget(url)!.path, external ? "defaultApp" : "preview");
        },
        openLinkMenu: () => {},
      },
    }, h(TranscriptMarkdown, { text: "[Design](" + path + ") `" + path + "`", artifactLinks: true }),
    h("output", {}, error));
  }
  await act(async () => root.render(h(Transcript)));
  async function activate(selector: string, down: boolean, up: boolean) {
    const target = container.querySelector(selector)!;
    await act(async () => {
      for (const type of ["mousedown", "mouseup", "click"]) {
        target.dispatchEvent(new MouseEvent(type, {
          bubbles: true, cancelable: true, detail: 1, metaKey: type === "mousedown" ? down : up,
        }));
      }
    });
  }
  const banner = container.querySelector("output")!;
  await activate("a", false, false);
  assert.equal(banner.textContent, warning);
  await activate("a", true, false);
  assert.equal(banner.textContent, "");
  await activate("a", false, false);
  await activate("a:last-child", true, true);
  assert.ok(rejectPreview);
  await act(async () => rejectPreview!(warning));
  assert.equal(banner.textContent, "");
  assert.deepEqual(calls, [
    "browser_open_local_path", "browser_open_local_path_external",
    "browser_open_local_path", "browser_open_local_path_external",
  ]);
});

test("outside links offer a single preview or optional pane-specific folder approval", async () => {
  const { useState } = await import("react");
  const { useLocalLinkAction } = await import("../src/domains/browser/hooks/useLocalLinkAction");
  const { default: OutsidePreviewDialog } = await import("../src/components/OutsidePreviewDialog");
  const { IS_MAC } = await import("../src/lib/appHelpers");
  const path = "/other folder/Session-index-plan.md";
  const folder = "/other folder";
  const actions: string[] = [];
  const approvals: unknown[] = [];
  mockIPC(async (command, args) => {
    assert.equal(args.paneId, "pane");
    if (command === "browser_open_local_path" || command === "browser_open_terminal_path") {
      assert.equal(args.messageCwd, command === "browser_open_local_path" ? "/other folder/docs" : undefined);
      return { disposition: "outsidePreviewFolders", path, folder };
    }
    assert.equal(args.path, path);
    actions.push(command);
    if (command === "browser_confirm_local_preview") {
      approvals.push(args.folder);
      return { disposition: "preview", sandbox: true, url: "http://preview.localhost/" };
    }
  });
  function Viewer() {
    const [error, setError] = useState<string | null>(null);
    const { runLocalLinkAction, outsidePreviewDialog } = useLocalLinkAction(setError);
    return h("div", {},
      ...(["preview", "terminal"] as const).map((action) => h("button", {
        key: action,
        onClick: () => void runLocalLinkAction("pane", "../Session-index-plan.md", action, "/other folder/docs"),
      }, action)),
      h("output", {}, error),
      outsidePreviewDialog && h(OutsidePreviewDialog, outsidePreviewDialog),
    );
  }
  await act(async () => root.render(h(Viewer)));
  const [preview, terminal] = container.querySelectorAll("button");
  preview.focus();
  await click(preview);
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.ok(dialog.textContent?.includes(path));
  assert.equal(container.querySelector("output")!.textContent, "");
  const buttons = Array.from(dialog.querySelectorAll("button"));
  assert.deepEqual(buttons.map((button) => button.textContent), [
    "Cancel", "Open in default app", IS_MAC ? "Reveal in Finder" : "Reveal in file manager", "Preview",
  ]);
  assert.equal(document.activeElement, buttons[3]);
  const checkbox = dialog.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  assert.equal(checkbox.checked, false);
  assert.ok(checkbox.labels![0].textContent?.includes(folder));
  await key("Tab");
  assert.equal(document.activeElement, checkbox);
  await click(checkbox);
  await key("Escape");
  assert.equal(document.activeElement, preview);
  assert.deepEqual(actions, []);
  await click(terminal);
  await click(document.querySelectorAll('[role="dialog"] button')[2]);
  assert.deepEqual(actions, ["browser_reveal_local_path"]);
  await click(preview);
  await click(document.querySelectorAll('[role="dialog"] button')[1]);
  assert.deepEqual(actions, ["browser_reveal_local_path", "browser_open_local_path_external"]);
  await click(preview);
  await click(document.activeElement!);
  assert.deepEqual(approvals, [undefined]);
  await click(terminal);
  await click(document.querySelector('[role="dialog"] input')!);
  await click(document.querySelectorAll('[role="dialog"] button')[3]);
  assert.deepEqual(approvals, [undefined, folder]);
  assert.equal(document.querySelector('[role="dialog"]'), null);
});

test("fork recovery preserves the original request through picker cancellation and empty folder creation", async () => {
  const { useForkRecovery } = await import("../src/components/ForkDirectoryDialog");
  const { forkAgent } = await import("../src/lib/api");
  const path = "/project/.qmux/worktrees/deleted";
  const attempts: unknown[] = [];
  const results: unknown[] = [];
  mockIPC((command, args) => {
    assert.equal(command, "agent_fork");
    assert.equal(args.paneId, "pane");
    assert.equal(args.prompt, "Keep this prompt");
    assert.deepEqual(args.anchor, { sourceIndex: 7 });
    attempts.push(args.recovery);
    if (attempts.length < 3) {
      throw { missingForkDirectory: path, sourceId: "agent", canCreate: true, worktree: false };
    }
    return { id: "child" };
  });
  function Viewer() {
    const { runWithForkRecovery, forkDirectoryDialog } = useForkRecovery();
    return h("div", {}, h("button", { onClick: () => {
      void runWithForkRecovery((recovery) => forkAgent("pane", {
        prompt: "Keep this prompt", anchor: { sourceIndex: 7 },
      }, recovery)).then((result) => results.push(result));
    } }, "Fork"), forkDirectoryDialog);
  }
  await act(async () => root.render(h(Viewer)));
  await act(async () => { container.querySelector("button")!.click(); });
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.ok(dialog.textContent?.includes(path));
  assert.equal(document.activeElement?.textContent, "Choose folder…");
  await act(async () => { (document.activeElement as HTMLButtonElement).click(); });
  assert.equal(document.activeElement?.textContent, "Choose folder…");
  const create = dialog.querySelectorAll("button")[1];
  assert.equal(create.textContent, "Create empty folder");
  await act(async () => { create.click(); });
  assert.deepEqual(attempts, [
    undefined, { sourceId: "agent", path, action: "choose" }, { sourceId: "agent", path, action: "createEmpty" },
  ]);
  assert.deepEqual(results, [{ id: "child" }]);
  assert.equal(document.querySelector('[role="dialog"]'), null);
});

test("worktree recovery requires a repository and Escape cancels without launching", async () => {
  const { useForkRecovery } = await import("../src/components/ForkDirectoryDialog");
  let result: unknown;
  function Viewer() {
    const { runWithForkRecovery, forkDirectoryDialog } = useForkRecovery();
    return h("div", {}, h("button", { onClick: () => {
      void runWithForkRecovery(async () => {
        throw { missingForkDirectory: "/gone", sourceId: "session", canCreate: false, worktree: true };
      }).then((pane) => { result = pane; });
    } }, "Fork"), forkDirectoryDialog);
  }
  await act(async () => root.render(h(Viewer)));
  const trigger = container.querySelector("button")!;
  trigger.focus();
  await act(async () => { trigger.click(); });
  const dialog = document.querySelector('[role="dialog"]')!;
  assert.match(dialog.textContent!, /Git repository/);
  assert.doesNotMatch(dialog.textContent!, /Create empty folder/);
  await key("Escape");
  assert.equal(result, null);
  assert.equal(document.activeElement, trigger);
});
