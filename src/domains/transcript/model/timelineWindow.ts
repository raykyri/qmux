import type { MessageItem } from "../../../lib/turnTimeline";

// Heights include the following flex gap. A spacer occupies one flex slot,
// so its own trailing gap is supplied by the browser.
export const ROW_GAP = 5;

export interface RowAnchor {
  key: string;
  section: string | null;
  source?: string;
  index: number;
  offset: number;
}

export interface TimelineRow {
  key: string;
  section: string | null;
  item: MessageItem;
  estimate: number;
}

export interface RowMeasurement {
  item: MessageItem;
  height: number;
  cardTop: number;
}

export function timelineRows(
  history: { snapshotId: string; items: MessageItem[] }[],
  items: MessageItem[],
) {
  const rows: TimelineRow[] = [];
  function add(section: string | null, messages: MessageItem[]) {
    messages.forEach((item, i) => {
      const divider = !i && history.length ? 33 : 0;
      const card = !item.blocks.length ? 0 : item.role === "user" ? 58 : 73;
      rows.push({
        key: JSON.stringify([section, item.key]),
        section,
        item,
        estimate: divider + Math.max(ROW_GAP, card + item.activities.length * 35),
      });
    });
  }
  for (const { snapshotId, items } of history) add(snapshotId, items);
  add(null, items);
  return rows;
}

export interface Interval {
  start: number;
  end: number;
}

export function mergeIntervals(intervals: Interval[]): Interval[] {
  const result: Interval[] = [];
  for (const interval of intervals.slice().sort((a, b) => a.start - b.start)) {
    const last = result[result.length - 1];
    if (last && last.end >= interval.start) last.end = Math.max(last.end, interval.end);
    else result.push({ ...interval });
  }
  return result;
}

// Rebuild cumulative heights once per batch of measurements. Scrolls only
// perform binary lookups. No DOM access, including for offscreen navigation.
export class TimelineLayout {
  readonly offsets: Float64Array;
  readonly measured: Uint8Array;
  readonly byKey = new Map<string, number>();
  readonly users: number[] = [];
  readonly userTops: number[] = [];

  constructor(
    readonly rows: TimelineRow[],
    heights: ReadonlyMap<string, RowMeasurement>,
  ) {
    this.measured = new Uint8Array(rows.length);
    this.offsets = new Float64Array(rows.length + 1);
    rows.forEach(({ key, item, estimate }, i) => {
      const cached = heights.get(key);
      const known = cached?.item === item;
      this.measured[i] = known ? 1 : 0;
      const height = known ? cached.height : estimate;
      this.offsets[i + 1] = this.offsets[i] + height;
      this.byKey.set(key, i);
      if (height > 0 && item.role === "user" && item.blocks.length) {
        this.users.push(i);
        this.userTops.push(this.offsets[i] + (known ? cached.cardTop : 7));
      }
    });
  }

  get height() {
    return this.offsets[this.rows.length];
  }

  indexAt(y: number) {
    let lo = 0;
    let hi = this.rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.offsets[mid + 1] <= y) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  range(top: number, height: number): Interval {
    const overscan = Math.max(height, 600);
    return {
      start: Math.min(this.indexAt(Math.max(0, top - overscan)), Math.max(0, this.rows.length - 1)),
      end: Math.min(this.rows.length, this.indexAt(top + height + overscan) + 1),
    };
  }

  anchor(top: number): RowAnchor | undefined {
    const index = Math.min(this.indexAt(top), this.rows.length - 1);
    const row = this.rows[index];
    if (!row) return;
    return {
      key: row.key,
      section: row.section,
      source: row.item.sourceTurnIds[0],
      index,
      offset: top - this.offsets[index],
    };
  }

  resolve(anchor: RowAnchor) {
    let index = this.byKey.get(anchor.key);
    if (index === undefined) {
      // A changed activity filter can merge a row into its neighbor.
      const { section, source } = anchor;
      const found =
        source &&
        this.rows.findIndex(
          (row) => row.section === section && row.item.sourceTurnIds.includes(source),
        );
      index =
        typeof found === "number" && found >= 0
          ? found
          : Math.max(0, Math.min(anchor.index, this.rows.length - 1));
    }
    return this.offsets[index] + anchor.offset;
  }
}
