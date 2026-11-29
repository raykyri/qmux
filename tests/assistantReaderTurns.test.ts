import assert from "node:assert/strict";
import { test } from "node:test";
import { applyAssistantReaderTurnEvent, MAX_ASSISTANT_READER_TURNS } from "../src/lib/assistantReaderTurns";
import type { QmuxEvent, Turn } from "../src/types";

function turn(id: string, agentId = "agent-1", text = id): Turn {
  return {
    id,
    agentId,
    role: "assistant",
    blocks: [{ type: "text", text }],
    sourceIndex: 0,
  };
}

function appended(agentId: string, value: Turn): QmuxEvent {
  return { type: "turn.appended", agentId, payload: { turn: value }, timestamp: 1 };
}

function reset(agentId: string, turns: Turn[]): QmuxEvent {
  return { type: "turn.updated", agentId, payload: { reset: true, turns }, timestamp: 1 };
}

test("append, replace, and cap stay on the requested agent", () => {
  const first = turn("a");
  const added = applyAssistantReaderTurnEvent([], appended("agent-1", first), "agent-1");
  assert.deepEqual(added.map((item) => item.id), ["a"]);

  const same = applyAssistantReaderTurnEvent(added, appended("agent-1", first), "agent-1");
  assert.equal(same, added);

  const rewritten = turn("a", "agent-1", "edited");
  const replaced = applyAssistantReaderTurnEvent(added, appended("agent-1", rewritten), "agent-1");
  assert.equal(replaced.at(-1)?.blocks[0].type === "text" && replaced.at(-1)?.blocks[0].text, "edited");

  const other = applyAssistantReaderTurnEvent(replaced, appended("agent-2", turn("b", "agent-2")), "agent-1");
  assert.equal(other, replaced);

  const existing = Array.from({ length: MAX_ASSISTANT_READER_TURNS }, (_, index) =>
    turn(`t-${index}`),
  );
  const capped = applyAssistantReaderTurnEvent(
    existing,
    appended("agent-1", turn("newest")),
    "agent-1",
  );
  assert.equal(capped.length, MAX_ASSISTANT_READER_TURNS);
  assert.equal(capped[0]?.id, "t-1");
  assert.equal(capped.at(-1)?.id, "newest");
});

test("a reset replaces the agent and keeps an unchanged buffer", () => {
  const current = [turn("a"), turn("b")];
  const unchanged = applyAssistantReaderTurnEvent(current, reset("agent-1", current), "agent-1");
  assert.equal(unchanged, current);

  const ignored = applyAssistantReaderTurnEvent(current, reset("agent-2", [turn("z", "agent-2")]), "agent-1");
  assert.equal(ignored, current);

  const replaced = applyAssistantReaderTurnEvent(
    current,
    reset("agent-1", [turn("b"), turn("c", "agent-1", "fresh")]),
    "agent-1",
  );
  assert.deepEqual(replaced.map((item) => item.id), ["b", "c"]);
  assert.equal(replaced[0], current[1]);

  const withoutReset = applyAssistantReaderTurnEvent(
    current,
    { type: "turn.updated", agentId: "agent-1", payload: { turns: [] }, timestamp: 1 },
    "agent-1",
  );
  assert.equal(withoutReset, current);

  const malformed = applyAssistantReaderTurnEvent(
    current,
    { type: "turn.appended", agentId: "agent-1", payload: { turn: { id: "nope" } }, timestamp: 1 },
    "agent-1",
  );
  assert.equal(malformed, current);
});
