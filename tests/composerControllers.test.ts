import assert from "node:assert/strict";
import test from "node:test";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";

async function withController<T>(useController: () => T, run: (read: () => T) => Promise<void>) {
  const dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  let current!: T;
  function Harness() {
    current = useController();
    return null;
  }
  try {
    await act(() => root.render(createElement(Harness)));
    await run(() => current);
  } finally {
    await act(() => root.unmount());
    clearMocks();
    dom.window.close();
  }
}

test("pending composer edits beat both startup and a late restore, then flush on close", async () => {
  const { useComposerDrafts } = await import("../src/domains/composer/useComposerDrafts");
  await withController(useComposerDrafts, async (read) => {
    const writes: string[] = [];
    let resolveDraft!: (draft: string) => void;
    const delayed = new Promise<string>((resolve) => { resolveDraft = resolve; });
    mockIPC((command, args: any) => {
      if (command === "agent_get_draft") return delayed;
      if (command === "agent_set_draft") writes.push(args.draft);
    });
    const unregister = read().registerComposerDraftFlusher(() => read().setAgentDraft("a", "typed"));
    await act(() => read().hydrateDrafts({ a: "old", b: "saved" }));
    unregister();
    assert.deepEqual(read().draftsByAgent, { a: "typed", b: "saved" });
    read().restoreAgentDraft("a");
    await act(async () => {
      read().setAgentDraft("a", "edited");
      resolveDraft("stale");
    });
    assert.equal(read().draftsByAgent.a, "edited");
    read().flushPendingDrafts();
    assert.deepEqual(writes, ["edited"]);
  });
});
