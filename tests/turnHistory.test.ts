import test from "node:test";
import assert from "node:assert/strict";
import { TurnHistory } from "../src/domains/transcript/model/turnHistory";
import type { Turn } from "../src/types";

function turn(i: number, text = "a"): Turn {
  return {
    agentId: "a",
    id: String(i),
    role: "assistant",
    sourceIndex: i,
    blocks: [{ type: "text", text }],
  };
}

test("a live reset supersedes a snapshot even when the replacement is empty", () => {
  const h = new TurnHistory("a");
  const request = h.begin("session")!;
  h.reset([]);
  h.append(turn(2));
  h.hydrate(request, [turn(1)]);
  assert.deepEqual(h.turns, [turn(2)]);
  assert.equal(h.fail(request), false);
});

test("rebind, stale completion and overlapping live updates", () => {
  const h = new TurnHistory("a");
  h.append(turn(0));
  const first = h.begin("session")!;
  h.begin("other");
  const request = h.begin("session")!;
  h.hydrate(first, [turn(9)]);
  h.append(turn(1, "new"));
  h.append(turn(3));
  h.hydrate(request, [turn(1), turn(2)]);
  assert.deepEqual(h.turns, [turn(2), turn(1, "new"), turn(3)]);
});

test("snapshot plus burst stays capped and duplicate delivery preserves identity", () => {
  const h = new TurnHistory("a");
  const request = h.begin("session")!;
  for (let i = 0; i < 500; i++) h.append(turn(i));
  h.hydrate(request, [turn(-1)]);
  const before = h.turns;
  h.append(turn(499));
  assert.equal(h.turns, before);
  assert.equal(before.length, 200);
  assert.equal(before[0].id, "300");
});

test("failed rebind never displays the old session and retry keeps new arrivals", () => {
  const h = new TurnHistory("a");
  h.hydrate(h.begin("old")!, [turn(0)]);
  const request = h.begin("new")!;
  assert.deepEqual(h.turns, []);
  h.fail(request);
  h.append(turn(2));
  h.begin("new");
  assert.deepEqual(h.turns, [turn(2)]);
});
