import assert from "node:assert/strict";
import test from "node:test";
import {
  directoryHistoryAdapterLabel,
  formatCompactRelativeTime,
} from "../src/lib/directoryHistory";

test("formatCompactRelativeTime formats compact age tokens", () => {
  const now = 1_700_000_000_000;
  assert.equal(formatCompactRelativeTime(now - 5_000, now), "now");
  assert.equal(formatCompactRelativeTime(now - 12 * 60_000, now), "12m");
  assert.equal(formatCompactRelativeTime(now - 3 * 3_600_000, now), "3h");
  assert.equal(formatCompactRelativeTime(now - 4 * 86_400_000, now), "4d");
  assert.equal(formatCompactRelativeTime(now - 14 * 86_400_000, now), "2w");
  assert.equal(formatCompactRelativeTime(now - 65 * 86_400_000, now), "2mo");
  assert.equal(formatCompactRelativeTime(now - 400 * 86_400_000, now), "1y");
});

test("directoryHistoryAdapterLabel maps supported agent ids", () => {
  assert.equal(directoryHistoryAdapterLabel("claude"), "Claude");
  assert.equal(directoryHistoryAdapterLabel("codex"), "Codex");
  assert.equal(directoryHistoryAdapterLabel("antigravity"), "Antigravity");
  assert.equal(directoryHistoryAdapterLabel("grok"), "Grok");
  assert.equal(directoryHistoryAdapterLabel("fx"), "fx");
  assert.equal(directoryHistoryAdapterLabel("custom"), "custom");
});
