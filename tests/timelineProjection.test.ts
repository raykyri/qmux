import test from "node:test";
import assert from "node:assert/strict";
import { buildTimelineItems, createTimelineProjection } from "../src/lib/turnTimeline";
import type { Turn, TurnBlock } from "../src/types";

function make(i: number, block: TurnBlock, role = "assistant"): Turn {
  return { agentId: "a", id: String(i), role, blocks: [block], sourceIndex: i };
}

test("late results update only their owner without mutating prior snapshots", () => {
  const project = createTimelineProjection();
  const turns = [
    make(0, { type: "toolUse", id: "a", name: "Read", input: {} }),
    make(1, { type: "text", text: "next" }, "user"),
  ];
  const before = project(turns);
  const after = project([
    ...turns,
    make(2, { type: "toolResult", toolUseId: "a", content: 42, isError: false }),
  ]);
  assert.deepEqual(before, buildTimelineItems(turns));
  assert.notEqual(after[0], before[0]);
  assert.equal(after[1], before[1]);
});

for (const detail of [false, true]) {
  test(
    "stream projection matches reconstruction across rewrites and truncation, detail=" + detail,
    () => {
      const project = createTimelineProjection(detail);
      let turns: Turn[] = [];
      for (let i = 0; i < 240; i++) {
        const blocks: TurnBlock[] = [
          { type: "toolUse", id: String(i % 5), name: "Read", input: {} },
          { type: "raw", value: i },
          { type: "text", text: "message " + i },
          {
            type: "toolResult",
            toolUseId: i % 3 ? String((i + 2) % 5) : null,
            content: i,
            isError: false,
          },
          { type: "raw", value: i },
          { type: "text", text: "followup" },
        ];
        if (i % 37 === 0) turns = turns.slice(-12);
        if (i % 53 === 0 && turns.length)
          turns = [{ ...turns[0], nativeId: "rewrite" + i }, ...turns.slice(1)];
        const prior = project(turns);
        const before = buildTimelineItems(turns, detail);
        turns = [
          ...turns,
          {
            ...make(i, blocks[i % blocks.length], i % 11 ? "assistant" : "user"),
            contextStatus: i % 9 === 0 ? "rolledBack" : null,
          },
        ];
        assert.deepEqual(project(turns), buildTimelineItems(turns, detail));
        assert.deepEqual(prior, before);
      }
      assert.deepEqual(project([]), []);
    },
  );
}

test("serialized graph refresh retains rows and detects changed nested input", () => {
  const project = createTimelineProjection();
  const turns = [make(0, { type: "toolUse", name: "read", id: "x", input: { paths: ["a"] } })];
  const first = project(turns);
  assert.equal(project(structuredClone(turns)), first);
  const next = [make(0, { type: "toolUse", name: "read", id: "x", input: { paths: ["b"] } })];
  assert.deepEqual(project(next), buildTimelineItems(next));
});
