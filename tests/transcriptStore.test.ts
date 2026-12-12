import test from "node:test";
import assert from "node:assert/strict";
import { TranscriptStore } from "../src/domains/transcript/model/transcriptStore";

const turn = (agentId: string, n: number) => ({
  agentId,
  id: String(n),
  sourceIndex: n,
  role: "user",
  blocks: [],
});

test("a burst wakes each affected surface once, preserving other snapshots", () => {
  const store = new TranscriptStore();
  const a = store.select(new Set(["a", "c"]));
  const b = store.select(new Set(["b"]));
  let calls = 0;
  const unsubscribe = a.subscribe(() => calls++);
  b.subscribe(() => assert.fail("unrelated subscription"));
  const before = b.getSnapshot();
  store.batch(() => {
    for (let i = 0; i < 1000; i++) store.append(turn("a", i));
    store.append(turn("c", 0));
  });
  assert.equal(a.getSnapshot().get("a")?.length, 200);
  assert.equal(b.getSnapshot(), before);
  store.append(turn("a", 999));
  unsubscribe();
  store.reset("a", []);
  assert.equal(calls, 1);
});

test("reopening a released agent rejects the previous read even with the same key", async () => {
  const store = new TranscriptStore();
  const view = store.select(new Set(["a"]));
  const stale = store.hydrate("a", "s", async () => [turn("a", 1)]);
  store.retain(new Set());
  store.append(turn("a", 2));
  await stale;
  assert.deepEqual(view.getSnapshot().get("a"), [turn("a", 2)]);
});

test("destructive resets retire the graph while a pure append retains it", () => {
  const store = new TranscriptStore();
  store.append(turn("a", 0));
  assert.equal(store.reset("a", [turn("a", 0), turn("a", 1)]), false);
  assert.equal(store.reset("a", [turn("a", 0)]), true);
  assert.equal(store.reset("a", []), true);
});

test("a trimmed prefix or same-ID rewrite invalidates a stale graph", () => {
  const store = new TranscriptStore();
  store.append(turn("a", 0));
  store.append(turn("a", 1));
  assert.equal(store.reset("a", [turn("a", 1)]), true);
  assert.equal(store.append(turn("a", 1)), false);
  assert.equal(store.append({ ...turn("a", 1), role: "assistant" }), true);
});

test("a full reset to the cached suffix retires the longer graph", () => {
  const store = new TranscriptStore();
  const history = Array.from({ length: 300 }, (_, i) => turn("a", i));
  store.reset("a", history);
  const view = store.select(new Set(["a"]));
  const before = view.getSnapshot();
  assert.equal(store.reset("a", history.slice(-200)), true);
  assert.equal(view.getSnapshot(), before, "the bounded rows themselves did not change");
});

test("a shorter reset can hide deletions entirely before the retained window", () => {
  const store = new TranscriptStore();
  const history = Array.from({ length: 300 }, (_, i) => turn("a", i));
  store.reset("a", history);
  assert.equal(store.reset("a", history), false);
  assert.equal(store.reset("a", history.slice(-250)), true);
  assert.equal(store.reset("a", history.slice(-250)), false);
});
