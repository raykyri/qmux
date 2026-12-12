import { buildSingleAgentThreadGraph } from "../src/lib/threadGraph";
import type { AgentInfo } from "../src/types";
import test from "node:test";
import assert from "node:assert/strict";
import { TranscriptStore } from "../src/domains/transcript/model/transcriptStore";
import { projectAgent } from "../src/domains/transcript/AgentTranscript";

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

test("full graph establishes the first reset baseline and detects edits before the fallback window", async () => {
  const agent = { id: "a", adapter: "claude", createdAt: 1 } as AgentInfo;
  const history = Array.from({ length: 300 }, (_, i) => ({
    ...turn("a", i),
    blocks: [{ type: "text" as const, text: String(i) }],
    timestamp: i,
  }));
  const store = new TranscriptStore();
  await store.hydrate("a", "one", async () => history.slice(-200));
  store.installGraph(agent, buildSingleAgentThreadGraph(agent, history));
  const view = store.observe("a");
  const before = view.getSnapshot();
  assert.equal(before.branch?.turns[10].timestamp, 10);
  assert.equal(store.reset("a", structuredClone(history)), false);
  assert.equal(view.getSnapshot(), before);
  const edited = structuredClone(history);
  edited[10].blocks[0].text = "changed";
  assert.equal(store.reset("a", edited), true);
  assert.equal(view.getSnapshot().branch, undefined);
  assert.deepEqual(view.getSnapshot().replacement?.[10], edited[10]);
  assert.equal(view.getSnapshot().live?.length, 200);
  assert.equal(before.branch?.turns[10].blocks[0].type, "text");
});

test("matching graph response before event delivery preserves the long branch", async () => {
  const agent = { id: "a", adapter: "claude", createdAt: 1 } as AgentInfo;
  const store = new TranscriptStore();
  const history = Array.from({ length: 300 }, (_, i) => turn("a", i));
  await store.hydrate("a", "one", async () => history.slice(-200, -1));
  store.installGraph(agent, buildSingleAgentThreadGraph(agent, history));
  assert.equal(store.append(history[299]), false);
  assert.equal(store.observe("a").getSnapshot().branch?.turns.length, 300);
  assert.equal(store.append({ ...history[10], role: "assistant" }), true);
});

test("graphless research streams retain only their bounded window", () => {
  const store = new TranscriptStore();
  store.reset(
    "a",
    Array.from({ length: 300 }, (_, i) => turn("a", i)),
    false,
  );
  const snapshot = store.observe("a").getSnapshot();
  assert.equal(snapshot.live?.length, 200);
  assert.equal(snapshot.replacement, undefined);
});

test("a reset extending beyond the live window bridges the graph until refresh", async () => {
  const agent = { id: "a", adapter: "claude", createdAt: 1 } as AgentInfo;
  const store = new TranscriptStore();
  const view = store.observe(agent.id);
  const visible = () => projectAgent(agent, view.getSnapshot()).turns.map((row) => row.id);
  const history = Array.from({ length: 600 }, (_, i) => turn("a", i));
  const prefix = history.slice(0, 301);
  await store.hydrate(agent.id, "first", async () => prefix.slice(-200));
  store.installGraph(agent, buildSingleAgentThreadGraph(agent, prefix));
  const branch = view.getSnapshot().branch;
  assert.equal(store.reset(agent.id, history), false);
  assert.equal(view.getSnapshot().branch, branch);
  assert.equal(view.getSnapshot().live?.length, 200);
  assert.deepEqual(visible(), history.map((row) => row.id));
  store.append(turn("a", 600));
  const expected = [...history, turn("a", 600)].map((row) => row.id);
  assert.deepEqual(visible(), expected);
  const burst = Array.from({ length: 205 }, (_, i) => turn("a", 601 + i));
  store.batch(() => burst.forEach((row) => store.append(row)));
  expected.push(...burst.map((row) => row.id));
  assert.deepEqual(visible(), expected);
  assert.equal(view.getSnapshot().live?.length, 200);
  store.installGraph(agent, buildSingleAgentThreadGraph(agent, [...history, turn("a", 600), ...burst]));
  assert.equal(view.getSnapshot().replacement, undefined);
  assert.deepEqual(visible(), expected);
});

test("cold history waits for a graph or a completed graphless window in either order", async () => {
  const agent = { id: "a", adapter: "claude", createdAt: 1 } as AgentInfo;
  const store = new TranscriptStore();
  const view = store.observe(agent.id);
  const pending = () => view.getSnapshot().historyPending;
  assert.equal(pending(), true);
  await store.hydrate(agent.id, "first", async () => [turn("a", 1)]);
  assert.equal(pending(), true);
  store.installGraph(agent, buildSingleAgentThreadGraph(agent, [turn("a", 1)]));
  assert.equal(pending(), false);
  const empty = store.hydrate(agent.id, "second", async () => []);
  store.installGraph(agent, undefined);
  assert.equal(pending(), true);
  await empty;
  assert.equal(pending(), false);
  const loading = store.hydrate(agent.id, "third", async () => []);
  store.reset(agent.id, [turn("a", 2)]);
  assert.equal(pending(), false);
  await loading;
  assert.equal(pending(), false);
});
