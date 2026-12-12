import assert from "node:assert/strict";
import test from "node:test";
import { buildTimelineItems } from "../src/lib/turnTimeline";
import {
  TimelineLayout,
  mergeIntervals,
  timelineRows,
  type TimelineRow,
} from "../src/domains/transcript/model/timelineWindow";

function items(n: number) {
  return buildTimelineItems(
    Array.from({ length: n }, (_, i) => ({
      id: String(i),
      agentId: "agent",
      sourceIndex: i,
      role: i % 2 ? "assistant" : "user",
      blocks: [{ type: "text" as const, text: String(i) }],
    })),
  );
}

function geometry(rows: TimelineRow[], sizes: number[]) {
  return new TimelineLayout(
    rows,
    new Map(rows.map(({ key, item }, index) => [key, { item, height: sizes[index], cardTop: 7 }])),
  );
}

test("binary row lookup agrees with a linear scan across hidden and oversized rows", () => {
  let seed = 71;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const rows = timelineRows([], items(1000));
  const sizes = rows.map((_, i) => (i % 9 === 0 ? 0 : i % 71 === 0 ? 12000 : random() * 160));
  const layout = geometry(rows, sizes);
  for (let i = 0; i < 500; i++) {
    const y = i % 2 ? random() * layout.height : layout.offsets[i];
    const expected = sizes.findIndex((_, j) => layout.offsets[j + 1] > y);
    assert.equal(layout.indexAt(y), expected);
    const { start, end } = layout.range(y, 740);
    assert.ok(start <= expected && expected < end);
    assert.ok(layout.offsets[end] >= Math.min(y + 740, layout.height));
    assert.ok(Math.abs(layout.resolve(layout.anchor(y)!) - y) < 1e-8);
  }
  assert.equal(layout.indexAt(layout.height), rows.length);
  assert.deepEqual(geometry([], []).range(0, 500), { start: 0, end: 0 });
});

test("scoped anchors survive duplicate history keys, prepend, growth above, and simultaneous append", () => {
  const list = items(5);
  const rows = timelineRows([], list);
  const anchor = geometry(rows, [60, 80, 30, 90, 60]).anchor(154)!;
  const combined = timelineRows([{ snapshotId: "old", items: list }], [...list, items(6)[5]]);
  const next = geometry(combined, [10, 20, 30, 40, 50, 90, 80, 30, 90, 60, 700]);
  assert.equal(next.resolve(anchor), 150 + 90 + 80 + 14);
  assert.equal(next.byKey.size, 11);
  assert.equal(next.resolve({ ...anchor, key: "merged" }), next.resolve(anchor));
  assert.equal(
    next.resolve({ ...anchor, key: "missing", source: "gone", index: 200 }),
    next.offsets[10] + 14,
  );
});

test("only unchanged items inherit heights, including a late tool update at a reused ID", () => {
  const rows = timelineRows([], items(3));
  const heights = new Map(rows.map(({ key, item }) => [key, { item, height: 100, cardTop: 7 }]));
  const updated = rows.slice();
  updated[1] = { ...rows[1], item: { ...rows[1].item, blocks: [] } };
  const next = new TimelineLayout(updated, heights);
  assert.equal(next.height, 200 + rows[1].estimate);
  assert.deepEqual(next.userTops, [7, 107 + rows[1].estimate]);
  heights.clear();
  assert.equal(
    new TimelineLayout(rows, heights).height,
    rows.reduce((s, r) => s + r.estimate, 0),
  );
});

test("a sticky row and a selection never duplicate visible items or fill unrelated gaps", () => {
  assert.deepEqual(
    mergeIntervals([
      { start: 99, end: 100 },
      { start: 30, end: 50 },
      { start: 44, end: 51 },
      { start: 31, end: 32 },
      { start: 12, end: 14 },
    ]),
    [
      { start: 12, end: 14 },
      { start: 30, end: 51 },
      { start: 99, end: 100 },
    ],
  );
  for (const n of [1000, 10000]) {
    const layout = new TimelineLayout(timelineRows([], items(n)), new Map());
    const { start, end } = layout.range(layout.height - 740, 740);
    assert.equal(end, n);
    assert.ok(end - start < 30);
  }
});
