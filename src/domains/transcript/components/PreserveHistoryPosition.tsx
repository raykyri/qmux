import { Component, type ReactNode, type RefObject } from "react";

interface Props {
  timeline: RefObject<HTMLDivElement | null>;
  agentId?: string;
  count: number;
  onPrepend: (height: number) => void;
  children: ReactNode;
}

interface Anchor {
  card: Element;
  top: number;
  scrollTop: number;
}

function relativeTop(timeline: HTMLElement, card: Element) {
  return card.getBoundingClientRect().top - timeline.getBoundingClientRect().top;
}

// Measure the displacement of an existing normal-flow row. Total scroll
// height also includes live output appended below it in the same commit.
export class PreserveHistoryPosition extends Component<Props, {}, Anchor | null> {
  getSnapshotBeforeUpdate(previous: Props) {
    const timeline = this.props.timeline.current;
    if (
      !timeline ||
      previous.agentId !== this.props.agentId ||
      previous.count >= this.props.count
    ) {
      return null;
    }
    const card =
      timeline.querySelector(".turn-card:not(.is-sticky-user-message)") ??
      timeline.querySelector(".turn-card");
    return card && { card, top: relativeTop(timeline, card), scrollTop: timeline.scrollTop };
  }

  componentDidUpdate(_previous: Props, _state: unknown, anchor: Anchor | null) {
    const timeline = this.props.timeline.current;
    if (timeline && anchor && timeline.contains(anchor.card)) {
      const target = timeline.scrollTop + relativeTop(timeline, anchor.card) - anchor.top;
      timeline.scrollTop = target;
      this.props.onPrepend(target - anchor.scrollTop);
    }
  }

  render() {
    return this.props.children;
  }
}
