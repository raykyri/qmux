import { WindowSearch } from "../windowSearch";
import type { TranscriptSearchOptions } from "../../../lib/transcriptSearch";
import { Component, createRef, useMemo, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { MessageItem } from "../../../lib/turnTimeline";
import type { TranscriptScrollPosition } from "../../../lib/transcriptScroll";
import type { DisclosureStore } from "../model/disclosures";
import {
  ROW_GAP,
  TimelineLayout,
  mergeIntervals,
  timelineRows,
  type Interval,
  type RowAnchor,
  type RowMeasurement,
} from "../model/timelineWindow";

export interface WindowGeometry {
  layout: TimelineLayout;
  origin: number;
  prepareSearch: (term: string, options: TranscriptSearchOptions, ready: () => void) => () => void;
}

export interface WindowController {
  geometry: RefObject<WindowGeometry | null>;
  correct: (timeline: HTMLElement, top: number, atEnd: boolean) => void;
}

export interface RenderWindow {
  layout: TimelineLayout;
  intervals: Interval[];
  disclosures: DisclosureStore;
}

interface WindowProps {
  history: { snapshotId: string; items: MessageItem[] }[];
  items: MessageItem[];
  stickyKey: string | null;
  controller: WindowController;
  saved?: TranscriptScrollPosition;
  children: (window: RenderWindow) => ReactNode;
}

interface View {
  top: number;
  height: number;
  atEnd: boolean;
  anchor?: RowAnchor;
  held: { first: string; last: string }[];
  all: boolean;
}

function visible(layout: TimelineLayout, view: View) {
  const top = view.atEnd
    ? Math.max(0, layout.height - view.height)
    : view.anchor
      ? layout.resolve(view.anchor)
      : view.top;
  return layout.range(top, view.height);
}

interface FrameProps extends WindowProps {
  layout: TimelineLayout;
  heights: Map<string, RowMeasurement>;
  remeasure: () => void;
}

function measure(row: Element) {
  let height = 0;
  let cardTop = 0;
  for (const child of row.children) {
    const style = getComputedStyle(child);
    if (style.display === "none") continue;
    if (child.classList.contains("turn-card")) cardTop = height + parseFloat(style.marginTop);
    height +=
      child.getBoundingClientRect().height +
      ROW_GAP +
      parseFloat(style.marginTop) +
      parseFloat(style.marginBottom);
  }
  return { height, cardTop };
}

function rowIndex(node: Node | null, root: Element) {
  const element = node instanceof Element ? node : node?.parentElement;
  const row = element?.closest<HTMLElement>("[data-window-index]");
  return row && root.contains(row) ? Number(row.dataset.windowIndex) : undefined;
}

// Keep the scroller and its native selection intact. Only the keyed ranges
// inside it change. Before React mutates the list, capture the outgoing
// geometry so a shorter layout cannot clamp away our reading position.
class WindowFrame extends Component<FrameProps, View & { search?: Interval[] }, View | null> {
  private search?: WindowSearch;
  private prepareSearch = (term: string, options: TranscriptSearchOptions, ready: () => void) => {
    this.search?.cancel();
    const request = new WindowSearch(
      term,
      options,
      () => this.props.layout,
      (search) => {
        if (!this.root.current || this.search !== request) return null;
        flushSync(() => this.setState({ search }));
        return this.root.current;
      },
      ready,
    );
    this.search = request;
    return () => {
      if (this.search !== request) return;
      request.cancel();
      this.search = undefined;
      if (this.root.current) this.setState({ search: undefined });
    };
  };

  private root = createRef<HTMLDivElement>();
  private disclosures: DisclosureStore = new Map();
  private observer?: ResizeObserver;
  private observed = new Set<Element>();
  private frame?: number;
  private dimensions = "";
  private keyboard = false;
  private selecting = false;
  private dragging = false;
  private origin = 0;

  state: View & { search?: Interval[] } = {
    top: this.props.saved?.scrollTop ?? 0,
    height: 850,
    anchor: this.props.saved?.anchor,
    atEnd: this.props.saved?.atEnd ?? true,
    held: [],
    all: false,
  };

  private read(layout: TimelineLayout): View {
    const root = this.root.current!;
    const host = root.parentElement!;
    const top = host.scrollTop - this.origin;
    const height = host.clientHeight;
    const held: Interval[] = [];
    const selection = window.getSelection();
    const a = rowIndex(selection?.anchorNode ?? null, root);
    const b = rowIndex(selection?.focusNode ?? null, root);
    if (a !== undefined && b !== undefined && (!selection?.isCollapsed || this.dragging)) {
      const range = layout.range(top, height);
      held.push({
        start: Math.min(a, b, this.dragging ? range.start : a),
        end: Math.max(a + 1, b + 1, this.dragging ? range.end : b + 1),
      });
    }
    for (const el of [
      document.activeElement,
      ...root.querySelectorAll('[aria-haspopup][aria-expanded="true"]'),
    ]) {
      const index = rowIndex(el, root);
      if (index !== undefined) held.push({ start: index, end: index + 1 });
    }
    return {
      top,
      height,
      held: held.map(({ start, end }) => ({
        first: layout.rows[start].key,
        last: layout.rows[end - 1].key,
      })),
      anchor: layout.anchor(top),
      atEnd: host.scrollHeight - host.scrollTop - height <= 2,
      all: this.keyboard || this.selecting,
    };
  }

  private updateRange = () => {
    const { layout } = this.props;
    if (this.state.all && (this.keyboard || this.selecting)) return;
    const view = this.read(layout);
    const before = visible(layout, this.state);
    const after = visible(layout, view);
    if (
      before.start !== after.start ||
      before.end !== after.end ||
      view.all !== this.state.all ||
      view.atEnd !== this.state.atEnd ||
      view.height !== this.state.height ||
      view.held.length !== this.state.held.length ||
      view.held.some(
        (range, i) =>
          range.first !== this.state.held[i].first || range.last !== this.state.held[i].last,
      )
    ) {
      this.setState(view);
    }
  };

  private schedule = () => {
    this.frame ??= requestAnimationFrame(() => {
      this.frame = undefined;
      flushSync(this.updateRange);
    });
  };

  private selection = () => {
    const selection = window.getSelection();
    if (selection?.isCollapsed || !this.root.current?.contains(selection?.anchorNode ?? null)) {
      this.selecting = false;
    }
    this.schedule();
  };
  private down = () => {
    this.dragging = true;
  };
  private up = () => {
    this.dragging = false;
    this.schedule();
  };
  private focusOut = (event: FocusEvent) => {
    if (!this.root.current?.parentElement?.contains(event.relatedTarget as Node | null)) {
      this.keyboard = false;
    }
    this.schedule();
  };
  private key = (event: KeyboardEvent) => {
    if (event.defaultPrevented || event.isComposing) return;
    if (event.key === "Tab") {
      // Make the complete native tab order available before default traversal.
      this.keyboard = true;
      flushSync(this.updateRange);
    } else if (
      (event.metaKey || event.ctrlKey) &&
      event.key.toLowerCase() === "a" &&
      !(event.target as Element).closest("input,textarea,[contenteditable]")
    ) {
      event.preventDefault();
      this.selecting = true;
      flushSync(this.updateRange);
      window.getSelection()?.selectAllChildren(this.root.current!);
    }
  };

  componentDidMount() {
    const host = this.root.current!.parentElement!;
    host.addEventListener("scroll", this.schedule, { passive: true });
    host.addEventListener("keydown", this.key);
    host.addEventListener("focusin", this.schedule);
    host.addEventListener("focusout", this.focusOut);
    host.addEventListener("pointerdown", this.down);
    document.addEventListener("pointerup", this.up);
    document.addEventListener("pointercancel", this.up);
    document.addEventListener("selectionchange", this.selection);
    this.observer = new ResizeObserver(this.measureRows);
    this.observer.observe(host);
    this.commit(null);
  }

  componentWillUnmount() {
    const host = this.root.current!.parentElement!;
    host.removeEventListener("scroll", this.schedule);
    host.removeEventListener("keydown", this.key);
    host.removeEventListener("focusin", this.schedule);
    host.removeEventListener("focusout", this.focusOut);
    host.removeEventListener("pointerdown", this.down);
    document.removeEventListener("pointerup", this.up);
    document.removeEventListener("pointercancel", this.up);
    document.removeEventListener("selectionchange", this.selection);
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.search?.cancel();
    this.search = undefined;
    this.frame = undefined;
    this.observer?.disconnect();
    this.observed.clear();
    this.props.controller.geometry.current = null;
  }

  getSnapshotBeforeUpdate(previous: FrameProps) {
    if (previous.layout === this.props.layout) return null;
    const snapshot = this.read(previous.layout);
    // A jump into the first viewport can land inside an estimated spacer.
    // With no omitted prefix, the DOM is already at the requested pixel.
    if (
      previous.layout.rows === this.props.layout.rows &&
      snapshot.anchor &&
      !previous.layout.measured[snapshot.anchor.index] &&
      visible(previous.layout, snapshot).start === 0 &&
      !snapshot.atEnd
    )
      snapshot.anchor = undefined;
    return snapshot;
  }

  componentDidUpdate(previous: FrameProps, _state: View, snapshot: View | null) {
    if (previous.layout.rows !== this.props.layout.rows) {
      this.search?.changed(previous.layout, this.props.layout);
      const { layout, heights } = this.props;
      for (const [key, measurement] of heights) {
        const index = layout.byKey.get(key);
        if (index === undefined || layout.rows[index].item !== measurement.item)
          heights.delete(key);
      }
      for (const key of this.disclosures.keys())
        if (!layout.byKey.has(key)) this.disclosures.delete(key);
    }
    this.commit(snapshot);
  }

  private commit(snapshot: View | null) {
    const root = this.root.current!;
    const host = root.parentElement!;
    const { controller, layout } = this.props;
    const marker = root.firstElementChild as HTMLElement;
    this.origin = marker.offsetTop - parseFloat(getComputedStyle(host).paddingTop);
    controller.geometry.current = {
      layout,
      origin: this.origin,
      prepareSearch: this.prepareSearch,
    };
    if (snapshot) {
      const top = snapshot.anchor ? layout.resolve(snapshot.anchor) : snapshot.top;
      controller.correct(host, top + this.origin, snapshot.atEnd);
      // A provisional window may have anchored the same offset to a much
      // later item. Reconcile the restored range before the next paint.
      this.updateRange();
    }
    this.measureRows();
    this.schedule();
  }

  private measureRows = () => {
    const root = this.root.current;
    if (!root) return;
    const { heights, layout } = this.props;
    const host = root.parentElement!;
    const style = getComputedStyle(host);
    const dimensions = [
      host.clientWidth,
      style.fontFamily,
      style.fontSize,
      style.lineHeight,
      style.getPropertyValue("--transcript-font-delta"),
      style.getPropertyValue("--font-ui-size-offset"),
      !!host.closest(".turn-pane.is-expanded"),
    ].join("|");
    let changed = false;
    if (dimensions !== this.dimensions) {
      changed = heights.size > 0;
      heights.clear();
      this.dimensions = dimensions;
    }
    const next = new Set<Element>();
    for (const element of root.querySelectorAll<HTMLElement>("[data-window-index]")) {
      const row = layout.rows[Number(element.dataset.windowIndex)];
      const { height, cardTop } = measure(element);
      const old = heights.get(row.key);
      if (old?.height !== height || old.cardTop !== cardTop || old.item !== row.item) {
        heights.set(row.key, { item: row.item, height, cardTop });
        changed = true;
      }
      for (const child of element.children) {
        next.add(child);
        if (!this.observed.has(child)) this.observer?.observe(child);
      }
    }
    for (const child of this.observed) if (!next.has(child)) this.observer?.unobserve(child);
    this.observed = next;
    if (changed) this.props.remeasure();
    this.schedule();
  };

  render() {
    const { layout, stickyKey, children } = this.props;
    const ranges = [visible(layout, this.state), ...(this.state.search ?? [])];
    for (const { first, last } of this.state.held) {
      const start = layout.byKey.get(first);
      const end = layout.byKey.get(last);
      if (start !== undefined && end !== undefined) ranges.push({ start, end: end + 1 });
    }
    const sticky = stickyKey && layout.byKey.get(JSON.stringify([null, stickyKey]));
    if (typeof sticky === "number") ranges.push({ start: sticky, end: sticky + 1 });
    const intervals = this.state.all
      ? [{ start: 0, end: layout.rows.length }]
      : mergeIntervals(ranges);
    return (
      <div ref={this.root} className="turn-window">
        <div className="turn-window-origin" aria-hidden="true" />
        {children({ layout, intervals, disclosures: this.disclosures })}
      </div>
    );
  }
}

export function TimelineWindow(props: WindowProps) {
  const [heights] = useState(() => new Map<string, RowMeasurement>());
  const [revision, setRevision] = useState(0);
  const rows = useMemo(
    () => timelineRows(props.history, props.items),
    [props.history, props.items],
  );
  const layout = useMemo(() => new TimelineLayout(rows, heights), [rows, heights, revision]);
  return (
    <WindowFrame
      {...props}
      layout={layout}
      heights={heights}
      remeasure={() => setRevision((value) => value + 1)}
    />
  );
}
