import assert from "node:assert/strict";
import test from "node:test";
import {
  createLayoutPublisher,
  terminalInputPolicy,
  observeTerminal,
} from "../src/domains/terminal/terminalGeometry";
import { TerminalAttachments } from "../src/domains/terminal/terminalAttachment";

const layout = {
  paneId: "a",
  x: 0,
  y: 0,
  width: 10,
  height: 20,
  visible: true,
  acceptsPointerInput: true,
  acceptsKeyboardClaim: true,
  deferGeometry: false,
};

test("deduplication preserves completion order and retries rejected submissions", async () => {
  let count = 0;
  const publish = createLayoutPublisher(async () => {
    count++;
    if (count === 1 || count === 4) throw Error("rejected");
  });
  const stale = publish(layout);
  assert.equal(stale, publish({ ...layout }));
  await publish({ ...layout, deferGeometry: true });
  const latest = publish(layout);
  await assert.rejects(stale);
  assert.equal(publish(layout), latest);
  const blocked = { ...layout, acceptsPointerInput: false };
  await assert.rejects(publish(blocked));
  await publish(blocked);
  await publish(blocked);
  assert.equal(count, 5);
});

test("web focus permits click to reclaim, read-only denies input, search blocks pointers", () => {
  const state = {
    active: true,
    readOnly: false,
    terminalInputBlocked: false,
    searchOpen: false,
    confirmOpen: false,
    webEditableFocused: false,
  };
  assert.equal(terminalInputPolicy(state, true).ownsKeyboard, true);
  assert.equal(terminalInputPolicy(state, false).ownsKeyboard, false);
  assert.deepEqual(terminalInputPolicy({ ...state, webEditableFocused: true }, true), {
    ownsKeyboard: false,
    acceptsKeyboardClaim: true,
    acceptsPointerInput: true,
  });
  assert.equal(terminalInputPolicy({ ...state, readOnly: true }, true).acceptsKeyboardClaim, false);
  assert.equal(
    terminalInputPolicy({ ...state, searchOpen: true }, true).acceptsPointerInput,
    false,
  );
});

test("attachment waits for listener, coalesces requests and cancels closed panes", async () => {
  const calls: string[] = [];
  const controller = new TerminalAttachments(
    async (id) => {
      calls.push(id);
      throw Error("closed");
    },
    () => assert.fail(),
  );
  controller.request("closed");
  controller.request("a");
  controller.retain(new Set(["a"]));
  assert.deepEqual(calls, []);
  controller.ready();
  controller.request("a");
  controller.retain(new Set());
  await Promise.resolve();
  assert.deepEqual(calls, ["a"]);
});

test("all resize reads precede publications with one shared frame and observer", () => {
  const events: string[] = [];
  let resize: () => void;
  let frame: () => void;
  const env = {
    window: {
      addEventListener(_: string, fn: () => void) {
        resize = fn;
      },
      removeEventListener() {
        events.push("cleanup");
      },
    },
    ResizeObserver: class {
      constructor() {
        events.push("observe");
      }
      observe() {}
      unobserve() {}
      disconnect() {}
    },
    requestAnimationFrame(fn: () => void) {
      frame = fn;
      events.push("frame");
      return 1;
    },
  };
  const old = Object.getOwnPropertyDescriptors(globalThis);
  try {
    Object.assign(globalThis, env);
    const stop = ["a", "b"].map((id) =>
      observeTerminal(
        {
          getBoundingClientRect() {
            events.push("read " + id);
            return {};
          },
        } as Element,
        () => events.push("publish " + id),
      ),
    );
    resize!();
    resize!();
    frame!();
    stop.forEach((fn) => fn());
    assert.deepEqual(events, [
      "observe",
      "frame",
      "read a",
      "read b",
      "publish a",
      "publish b",
      "cleanup",
    ]);
  } finally {
    for (const key of Object.keys(env)) {
      if (old[key]) Object.defineProperty(globalThis, key, old[key]);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
