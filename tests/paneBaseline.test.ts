import assert from "node:assert/strict";
import test from "node:test";
import { reconcileReplacedTurns } from "../src/lib/appHelpers";
import type { Turn } from "../src/types";

test("a reset reuses unchanged turns but replaces reused positional IDs", () => {
  const before: Turn[] = [0, 1].map((sourceIndex) => ({
    sourceIndex,
    id: String(sourceIndex),
    agentId: "a",
    blocks: [],
    role: "assistant",
  }));
  const replacement = structuredClone(before);
  assert.equal(reconcileReplacedTurns(before, "a", replacement), before);
  replacement[1].blocks.push({ type: "text", text: "rewritten" });
  const after = reconcileReplacedTurns(before, "a", replacement);
  assert.equal(after[0], before[0]);
  assert.equal(after[1], replacement[1]);
});
