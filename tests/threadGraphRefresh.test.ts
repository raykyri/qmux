import assert from "node:assert/strict";
import test from "node:test";
import { ThreadGraphRefresh, extendGraph, type GraphUpdate } from "../src/lib/threadGraphRefresh";
import { buildSingleAgentThreadGraph } from "../src/lib/threadGraph";
import type { AgentInfo, TurnNode } from "../src/types";
import { TranscriptStore } from "../src/domains/transcript/model/transcriptStore";
import { projectAgent } from "../src/domains/transcript/AgentTranscript";

const agent = { id: "a", adapter: "claude", createdAt: 1 } as AgentInfo;
const turns = [0, 1, 2].map((i) => ({
  agentId: "a",
  id: String(i),
  sourceIndex: i,
  role: "user",
  blocks: [],
  timestamp: 1000 + i,
}));
const graph = buildSingleAgentThreadGraph(agent, turns.slice(0, 1));
const complete = buildSingleAgentThreadGraph(agent, turns);
const additions = Object.values(complete.nodes).slice(1) as TurnNode[];
const initial: GraphUpdate = { kind: "snapshot", revision: 0, graph };

test("appended graph equals reconstruction without mutating the previous snapshot", () => {
  const next = extendGraph(graph, additions);
  assert.deepEqual(next, complete);
  assert.equal(next.nodes["0"], graph.nodes["0"]);
  assert.equal(Object.keys(graph.nodes).length, 1);
  assert.throws(() => extendGraph(next, additions));
});

test("a reset can correct an uncommitted suffix while retaining the published graph", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const store = new TranscriptStore();
  const view = store.observe(agent.id);
  const visible = () => projectAgent(agent, view.getSnapshot()).turns[1].blocks;
  const requests: (number | null)[] = [];
  const responses: ((value: GraphUpdate) => void)[] = [];
  const refresh = new ThreadGraphRefresh(
    (_, since) => {
      requests.push(since);
      return new Promise((resolve) => responses.push(resolve));
    },
    (_, next, nodes) => store.installGraph(agent, next, nodes),
    assert.fail,
  );
  refresh.load("a");
  responses[0](initial);
  await store.hydrate("a", "session", async () => [turns[0]]);
  const prefix = view.getSnapshot().branch;
  store.append(turns[1]);
  refresh.schedule("a");
  t.mock.timers.tick(300);
  const corrected = { ...turns[1], blocks: [{ type: "text" as const, text: "corrected" }] };
  const reset = [turns[0], corrected];
  refresh.invalidate("a", store.reset("a", reset));
  assert.deepEqual(visible(), corrected.blocks);
  responses[1]({ kind: "append", revision: 1, nodes: [additions[0]] });
  await Promise.resolve();
  assert.equal(view.getSnapshot().branch, prefix);
  assert.deepEqual(visible(), corrected.blocks);
  t.mock.timers.tick(0);
  assert.deepEqual(requests, [null, 0, 0]);
  responses[2]({ kind: "snapshot", graph: buildSingleAgentThreadGraph(agent, reset), revision: 2 });
  await Promise.resolve();
  assert.deepEqual(visible(), corrected.blocks);
});

test("coalesces concurrent reads, requests a delta, and ignores unchanged responses", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: (number | null)[] = [];
  const responses: ((value: GraphUpdate) => void)[] = [];
  const published: unknown[] = [];
  const refresh = new ThreadGraphRefresh(
    (_, since) => {
      requests.push(since);
      return new Promise((resolve) => responses.push(resolve));
    },
    (_, next) => published.push(next),
    assert.fail,
  );
  refresh.load("a");
  refresh.schedule("a");
  refresh.schedule("a");
  assert.deepEqual(requests, [null]);
  responses[0](initial);
  await Promise.resolve();
  t.mock.timers.tick(300);
  assert.deepEqual(requests, [null, 0]);
  responses[1]({ kind: "append", revision: 4, nodes: additions });
  await Promise.resolve();
  refresh.schedule("a");
  t.mock.timers.tick(300);
  responses[2]({ kind: "unchanged" });
  await Promise.resolve();
  assert.deepEqual(requests, [null, 0, 4]);
  assert.deepEqual(published, [graph, complete]);
});

test("invalidate during hydration forces a fresh request and retires the first response", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const responses: ((value: GraphUpdate) => void)[] = [];
  const published: unknown[] = [];
  const refresh = new ThreadGraphRefresh(
    () => new Promise((resolve) => responses.push(resolve)),
    (_, value) => published.push(value),
    assert.fail,
  );
  refresh.load("a");
  refresh.invalidate("a");
  responses[0](initial);
  await Promise.resolve();
  t.mock.timers.tick(0);
  assert.deepEqual(published, [undefined]);
  assert.equal(responses.length, 2);
  refresh.retain(new Set());
  refresh.load("a");
  assert.equal(responses.length, 2);
  responses[1](initial);
  await Promise.resolve();
  responses[2]({ kind: "snapshot", graph: complete, revision: 5 });
  await Promise.resolve();
  assert.deepEqual(published, [undefined, complete]);
});

test("recovers from a malformed append with an unconditional snapshot even if the stream stops", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const requests: (number | null)[] = [];
  const published: unknown[] = [];
  const refresh = new ThreadGraphRefresh(
    async (_, revision) => {
      requests.push(revision);
      if (requests.length === 1) return initial;
      if (requests.length === 2) return { kind: "append", revision: 5, nodes: [additions[1]] };
      return { kind: "snapshot", revision: 6, graph: complete };
    },
    (_, value) => published.push(value),
    assert.fail,
  );
  refresh.load("a");
  await Promise.resolve();
  refresh.schedule("a");
  t.mock.timers.tick(300);
  await Promise.resolve();
  t.mock.timers.tick(600);
  await Promise.resolve();
  assert.deepEqual(requests, [null, 0, null]);
  assert.deepEqual(published, [graph, complete]);
});
