import { paneSample } from "../panes/panePerformance";
import type { NativeTerminalLayout } from "../../lib/api";

export interface TerminalInteraction {
  active: boolean;
  terminalInputBlocked: boolean;
  readOnly: boolean;
  searchOpen: boolean;
  confirmOpen: boolean;
  webEditableFocused: boolean;
}

// A click may take focus away from an editor, but cannot override read-only policy.
export function terminalInputPolicy(state: TerminalInteraction, visible: boolean) {
  const acceptsKeyboardClaim = !state.terminalInputBlocked && !state.readOnly;
  const acceptsPointerInput =
    !state.terminalInputBlocked && !state.searchOpen && !state.confirmOpen;
  return {
    acceptsKeyboardClaim,
    acceptsPointerInput,
    ownsKeyboard:
      visible &&
      state.active &&
      acceptsKeyboardClaim &&
      acceptsPointerInput &&
      !state.webEditableFocused,
  };
}

function sameLayout(a: NativeTerminalLayout, b: NativeTerminalLayout) {
  return (
    a.paneId === b.paneId &&
    a.visible === b.visible &&
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.acceptsPointerInput === b.acceptsPointerInput &&
    a.acceptsKeyboardClaim === b.acceptsKeyboardClaim &&
    a.deferGeometry === b.deferGeometry
  );
}

// Reuse only the latest submission, including its acknowledgement. A → B → A
// requires three revisions even if B has not yet completed.
export function createLayoutPublisher(send: (layout: NativeTerminalLayout) => Promise<void>) {
  let last: { layout: NativeTerminalLayout; ack: Promise<void> } | undefined;
  return (layout: NativeTerminalLayout) => {
    if (last && sameLayout(last.layout, layout)) return last.ack;
    paneSample("native-layout", layout.paneId);
    const ack = send(layout);
    last = { layout, ack };
    void ack.catch(() => {
      if (last?.ack === ack) last = undefined;
    });
    return ack;
  };
}

type Measure = (rect: DOMRect) => void;
const hosts = new Map<Element, Measure>();
const dirty = new Set<Element>();
let observer: ResizeObserver | undefined;
let frame: number | undefined;

function schedule(host: Element) {
  dirty.add(host);
  frame ??= requestAnimationFrame(() => {
    frame = undefined;
    const measurements = Array.from(dirty, (element) => ({
      element,
      rect: element.getBoundingClientRect(),
    }));
    dirty.clear();
    for (const { element, rect } of measurements) hosts.get(element)?.(rect);
  });
}

function resizeAll() {
  hosts.forEach((_, host) => schedule(host));
}

export function observeTerminal(host: Element, measure: Measure) {
  if (!observer) {
    observer = new ResizeObserver((entries) => {
      for (const entry of entries) if (hosts.has(entry.target)) schedule(entry.target);
    });
    window.addEventListener("resize", resizeAll);
  }
  hosts.set(host, measure);
  observer.observe(host);
  return () => {
    hosts.delete(host);
    dirty.delete(host);
    observer?.unobserve(host);
    if (hosts.size) return;
    observer?.disconnect();
    observer = undefined;
    window.removeEventListener("resize", resizeAll);
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
  };
}
