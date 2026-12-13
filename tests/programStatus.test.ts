import assert from "node:assert/strict";
import test from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { JSDOM } from "jsdom";
import { act, createElement } from "react";
import { useProgramStatus } from "../src/hooks/useProgramStatus";
import {
  programActivity,
  programStatusDetail,
  programStatusPill,
  tabProgramStatus,
  updateProgramStatus,
} from "../src/lib/programStatus";
import type { ProgramStatusRecord, ProgramStatusSnapshot } from "../src/types";

const request: ProgramStatusRecord = { id: "", state: "blocked", kind: "permission", msg: "Read" };
const dismissed = { records: [request], rootRevision: 1, dismissed: true };

test("idle and dismissed reports show queue counts without an idle badge", () => {
  const idle = { id: "", state: "idle" } as const;
  for (const status of [idle, tabProgramStatus(dismissed)!]) {
    assert.equal(programStatusPill(status), null);
    assert.equal(programStatusPill(status, 2), "2 queued");
    assert.equal(programStatusPill(status, 2, true), "2 waiting");
  }
  assert.equal(programStatusDetail(idle), "Idle");
  assert.equal(programStatusPill(request, 2), "Awaiting permission");
});

test("dismissal survives child updates but not a new identical permission request", () => {
  const refreshed = updateProgramStatus(dismissed, {
    rootRevision: 1, records: [{ ...request }, { id: "child", state: "done" }],
  });
  assert.equal(programStatusPill(tabProgramStatus(refreshed)!), null);
  assert.equal(programActivity(tabProgramStatus(refreshed)!), "idle");
  assert.equal(programStatusDetail(refreshed.records[0]), "Awaiting permission · Read");

  const next = updateProgramStatus(refreshed, { rootRevision: 3, records: [{ ...request }] });
  assert.equal(programStatusPill(tabProgramStatus(next)!), "Awaiting permission");
  const working = updateProgramStatus(refreshed, {
    rootRevision: 2, records: [{ id: "", state: "working", progress: 50 }],
  });
  assert.equal(programStatusPill(tabProgramStatus(working)!), "Working 50%");
  const cleared = updateProgramStatus(refreshed, {
    rootRevision: 1, records: [{ id: "child", state: "done" }],
  });
  assert.equal(tabProgramStatus(cleared), undefined);
});

test("a failed read preserves a queued refresh and retries a lone transient failure", async () => {
  const dom = new JSDOM("<main></main>", { url: "http://localhost" });
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.querySelector("main")!);
  let current!: ReturnType<typeof useProgramStatus>;
  function Harness() {
    current = useProgramStatus([], false);
    return null;
  }
  let rejectSlow!: (error: Error) => void;
  const slow = new Promise<ProgramStatusSnapshot>((_, reject) => { rejectSlow = reject; });
  let calls = 0;
  mockIPC((command) => {
    assert.equal(command, "pane_program_status");
    switch (++calls) {
      case 1: return { records: [request], rootRevision: 1 };
      case 2: return slow;
      case 3: return { records: [], rootRevision: 1 };
      case 4: throw new Error("transient failure");
      default: return { records: [request], rootRevision: 3 };
    }
  });
  try {
    await act(() => root.render(createElement(Harness)));
    await act(() => current.onProgramStatus("p"));
    assert.equal(tabProgramStatus(current.recordsByPane.p)?.state, "blocked");
    await act(async () => {
      current.onProgramStatus("p");
      current.onProgramStatus("p");
      rejectSlow(new Error("superseded read failed"));
    });
    assert.equal(calls, 3);
    assert.equal(current.recordsByPane.p, undefined);
    await act(async () => {
      current.onProgramStatus("p");
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    assert.equal(calls, 5);
    assert.equal(current.recordsByPane.p?.rootRevision, 3);
  } finally {
    await act(() => root.unmount());
    clearMocks();
    dom.window.close();
  }
});
