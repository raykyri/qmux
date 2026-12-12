import {
  collectSearchRanges,
  MAX_SEARCH_MATCHES,
  type TranscriptSearchOptions,
} from "../../lib/transcriptSearch";
import type { Interval, TimelineLayout } from "./model/timelineWindow";

// Scan with the actual row renderer. Raw Markdown, closed details and rendered
// text have different match semantics. Keep only matching rows mounted when
// the scan finishes so DomSearchBar can own ordinary, live DOM ranges.
export class WindowSearch {
  private frame = 0;
  private cursor = 0;
  private matches = new Map<string, number>();
  private count = 0;
  private complete = false;
  private published: Interval[] = [];

  constructor(
    private term: string,
    private options: TranscriptSearchOptions,
    private layout: () => TimelineLayout,
    private render: (ranges: Interval[]) => HTMLElement | null,
    private ready: () => void,
  ) {
    this.schedule();
  }

  private schedule() {
    this.frame = requestAnimationFrame(() => this.scan());
  }

  cancel() {
    cancelAnimationFrame(this.frame);
  }

  // A late tool result may change an earlier row. Retire only the part
  // of the scan at and after the first changed message.
  changed(previous: TimelineLayout, next: TimelineLayout) {
    let i = 0;
    while (
      i < this.cursor &&
      next.rows[i]?.item === previous.rows[i]?.item &&
      next.rows[i]?.key === previous.rows[i]?.key
    )
      i++;
    const invalidated = i < this.cursor;
    if (invalidated) {
      this.published = this.published.filter((range) => range.end <= i);
      this.cursor = i;
      for (const [key, count] of this.matches) {
        if ((previous.byKey.get(key) ?? Infinity) >= i) {
          this.matches.delete(key);
          this.count -= count;
        }
      }
    }
    if (
      this.complete &&
      (invalidated || (this.cursor < next.rows.length && this.count < MAX_SEARCH_MATCHES))
    ) {
      this.complete = false;
      this.schedule();
    }
  }

  private scan() {
    const layout = this.layout();
    const end = Math.min(this.cursor + 128, layout.rows.length);
    // Preserve already published matches while scanning an appended suffix.
    const root = this.render([...this.published, { start: this.cursor, end }]);
    if (!root) return;
    for (const element of root.querySelectorAll<HTMLElement>("[data-window-index]")) {
      const index = Number(element.dataset.windowIndex);
      if (index < this.cursor || index >= end) continue;
      const hits = collectSearchRanges(element, this.term, this.options).length;
      if (hits) {
        this.matches.set(layout.rows[index].key, hits);
        this.count += hits;
        if (this.count >= MAX_SEARCH_MATCHES) break;
      }
    }
    this.cursor = end;
    if (end < layout.rows.length && this.count < MAX_SEARCH_MATCHES) {
      this.schedule();
      return;
    }
    const ranges: Interval[] = [];
    for (const key of this.matches.keys()) {
      const index = layout.byKey.get(key);
      if (index !== undefined) ranges.push({ start: index, end: index + 1 });
    }
    this.published = ranges;
    this.render(ranges);
    this.complete = true;
    this.ready();
  }
}
