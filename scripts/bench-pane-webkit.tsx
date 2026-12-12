// Exercise real React rows, Markdown, DOM measurements and scroll restoration
// in WKWebView. Isolate the benchmark from user sessions and Tauri commands.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AgentTranscript } from "../src/domains/transcript/AgentTranscript";
import { TranscriptStore } from "../src/domains/transcript/model/transcriptStore";
import TurnOverlay, { type TurnOverlayProps } from "../src/components/TurnOverlay";
import { buildSingleAgentThreadGraph } from "../src/lib/threadGraph";
import type { AgentInfo, Turn } from "../src/types";
import { buildTimelineItems } from "../src/lib/turnTimeline";
import {
  createTranscriptScrollCaptureSlot,
  type TranscriptScrollPosition,
} from "../src/lib/transcriptScroll";
import { checkInteractions, checkLayouts, checkMiddleRow } from "./check-pane-interactions";
import { conversation } from "./paneFixtures";
import "../src/styles.css";

const report = (
  window as unknown as {
    webkit: { messageHandlers: { result: { postMessage: (result: string) => void } } };
  }
).webkit.messageHandlers.result;
const frame = () => new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 500));
const store = new TranscriptStore();
const agents = ["active", "neighbor"].map(
  (id) =>
    ({
      id,
      groupId: "bench",
      adapter: "claude",
      worktreeDir: "/tmp",
      createdAt: 1,
      status: "running",
    }) satisfies AgentInfo,
);
const renders = [0, 0];
const linkActions = { openLink: () => {}, openLinkMenu: () => {} };

function makeTurn(agentId: string, i: number): Turn {
  return {
    id: agentId + i,
    agentId,
    role: i % 2 ? "assistant" : "user",
    sourceIndex: i,
    blocks: [
      {
        type: "text",
        text:
          i % 2
            ? "A **short** answer containing `inline code` and a link [example](https://example.com)."
            : "Question " + i,
      },
    ],
  };
}

async function run() {
  const [mode, count, workload] = window.name.split(":");
  const size = Number(count);
  if (
    !["full", "window", "auto"].includes(mode) ||
    !(size >= 100) ||
    !["mixed", "text"].includes(workload)
  )
    throw Error("Expected mode:size:workload");
  const mixed = workload === "mixed";

  const root = createRoot(document.getElementById("root")!);
  const turns = mixed
    ? conversation(size, "active")
    : Array.from({ length: size }, (_, i) => makeTurn("active", i));
  const logical = buildTimelineItems(turns);
  const capture = createTranscriptScrollCaptureSlot();
  const saved = new Map<string, TranscriptScrollPosition>();
  store.installGraph(agents[0], buildSingleAgentThreadGraph(agents[0], turns));
  await store.hydrate("active", String(size), async () => turns.slice(-200));
  store.append(makeTurn("neighbor", 0));
  const history = [
    {
      snapshotId: "before",
      turns: Array.from({ length: 20 }, (_, i) => makeTurn("active", i)),
    },
  ];
  let prepend = false;
  let layout = "compact";
  let quickAsk: TurnOverlayProps["onOpenSideBranchQuickAsk"];
  const start = performance.now();
  const appendBurst = (start: number) =>
    store.batch(() => {
      for (let i = 0; i < 6; i++) store.append(makeTurn("active", start + i));
    });
  const render = (switched = false, update?: () => void) =>
    flushSync(() => {
      update?.();
      root.render(
        agents.map((original, i) => {
          const agent = switched && i === 0 ? agents[1] : original;
          return (
            <div
              className={layout === "expanded" && !i ? "turn-pane is-expanded" : "turn-pane"}
              key={i}
              style={{ width: 580, height: 740 }}
            >
              <AgentTranscript agent={agent} store={store}>
                {(info) => {
                  renders[i]++;
                  return (
                    <TurnOverlay
                      agentId={agent.id}
                      input={
                        !i && layout !== "compact" ? <div style={{ height: 80 }} /> : undefined
                      }
                      queueSplit={!i && layout === "split"}
                      turns={info.turns}
                      historyPending={info.historyPending}
                      conversationHistory={prepend && !i ? history : undefined}
                      assistantLabel="Claude"
                      getTranscriptScroll={(id) => saved.get(id)}
                      saveTranscriptScroll={(id, position) => saved.set(id, position)}
                      registerScrollCapture={i ? undefined : capture.register}
                      searchHotkeyActive={!i}
                      onOpenSideBranchQuickAsk={!i ? quickAsk : undefined}
                      {...(mode === "auto" ? {} : { windowed: mode === "window" })}
                      linkActions={linkActions}
                      reduceMotion
                    />
                  );
                }}
              </AgentTranscript>
            </div>
          );
        }),
      );
    });

  render();
  const timeline = document.querySelector<HTMLElement>(".turn-timeline")!;
  const checkPrepend = async (start: number) => {
    const anchor = Array.from(timeline.querySelectorAll(".turn-card")).find(
      (card) => card.getBoundingClientRect().bottom > timeline.getBoundingClientRect().top,
    )!;
    const top = anchor.getBoundingClientRect().top;
    prepend = true;
    render(false, () => appendBurst(start));
    await settle();
    const delta = anchor.getBoundingClientRect().top - top;
    if (!anchor.isConnected || Math.abs(delta) > 1) {
      throw Error(
        "Concurrent prepend and append moved or replaced the current message " +
          JSON.stringify({
            size,
            connected: anchor.isConnected,
            delta,
            scroll: timeline.scrollTop,
          }),
      );
    }
  };
  const initialRows = timeline.querySelectorAll(".turn-card").length;
  const initialNodes = timeline.querySelectorAll("*").length;
  const total = () =>
    Number(timeline.dataset.itemCount ?? timeline.querySelectorAll(".turn-card").length);
  const isWindowed = () => Boolean(timeline.querySelector(".turn-window-spacer"));
  if (
    !initialRows ||
    (!mixed && total() !== logical.length) ||
    timeline.scrollHeight <= timeline.clientHeight
  ) {
    throw Error("Unexpected row count or scroll range: " + initialRows);
  }
  const mountMs = performance.now() - start;
  await settle();
  if (mode === "auto" && logical.length >= 400 !== isWindowed())
    throw Error("Incorrect automatic mode");
  if (isWindowed() && initialRows > 100) throw Error("Excessive initial cards " + initialRows);
  if (mode === "window" && !isWindowed()) throw Error("Windowing not active");
  if (mode === "full" && isWindowed()) throw Error("Reference unexpectedly windowed");
  const neighbor = renders[1];
  const appends = [];
  const intervals = [];
  for (let i = 0; i < 15; i++) {
    await frame();
    const before = performance.now();
    flushSync(() => store.append(makeTurn("active", size + i)));
    const gap = timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight;
    if (gap > 3) throw Error("Pinned transcript drifted by " + gap);
    appends.push(performance.now() - before);
    await frame();
    intervals.push(performance.now() - before);
  }
  timeline.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
  if (mode === "auto" && !mixed && size + 15 >= 400 && !isWindowed())
    throw Error("Did not switch at the live threshold");
  const range = timeline.scrollHeight - timeline.clientHeight;
  timeline.scrollTop = 150;
  const immediate = timeline.scrollTop;
  // The scroll event may still be queued when the next commit runs.
  flushSync(() => store.append(makeTurn("active", size + 15)));
  await frame();
  await frame();
  if (Math.abs(timeline.scrollTop - 150) > 1)
    throw Error(
      "Reading position moved " +
        JSON.stringify({
          size,
          range,
          immediate,
          after: timeline.scrollTop,
          height: timeline.scrollHeight,
          client: timeline.clientHeight,
        }),
    );
  if (renders[1] !== neighbor) throw Error("Neighbor rendered on append");
  const neighborRenders = renders[1] - neighbor;
  const pane = timeline.closest<HTMLElement>(".turn-pane")!;
  const resizeStart = performance.now();
  pane.style.width = "390px";
  if (timeline.clientWidth !== 390) throw Error("Split resize failed");
  void timeline.scrollHeight;
  const resizeMs = performance.now() - resizeStart;
  pane.style.width = "580px";
  await frame();
  capture.capture();
  if (!saved.get("active")) throw Error("Missing scroll capture");
  render(true);
  await frame();
  const switchStart = performance.now();
  render();
  if (!mixed && total() !== size + 16) throw Error("History lost");
  const switchMs = performance.now() - switchStart;
  await settle();
  if (Math.abs(timeline.scrollTop - 150) > 1)
    throw Error("Tab restoration failed: " + timeline.scrollTop);
  const result = {
    size,
    mode,
    workload,
    initialRows,
    initialNodes,
    logical: logical.length,
    mountMs,
    resizeMs,
    switchMs,
    nodes: timeline.querySelectorAll("*").length,
    medianAppendMs: appends.sort((a, b) => a - b)[7],
    medianFrameMs: intervals.sort((a, b) => a - b)[7],
    neighborRenders,
  };
  const interaction = await checkInteractions(timeline, size, mixed);
  if (!mixed) {
    // Find has moved to the middle. Exercise a saved row far beyond the
    // initial range while offscreen measurements are lost on tab change.
    capture.capture();
    const middle = saved.get("active")!;
    render(true);
    await frame();
    render();
    await settle();
    capture.capture();
    const restored = saved.get("active")!;
    const drift =
      middle.anchor && restored.anchor
        ? restored.anchor.offset - middle.anchor.offset
        : restored.scrollTop - middle.scrollTop;
    if (middle.anchor?.key !== restored.anchor?.key || Math.abs(drift) > 1)
      throw Error("Middle tab restore drift " + JSON.stringify({ middle, restored }));
  }

  if (!mixed && size === 1000) {
    let correct = false;
    quickAsk = (target) => {
      correct =
        target.anchorTurnIndex === 500 &&
        target.anchorTurnKey === logical[500].key &&
        target.quote === "Question 500" &&
        target.parentTurns.length === 501 &&
        target.parentTurns[0].text === "Question 0" &&
        target.triggerEl.isConnected;
    };
    render();
    await checkMiddleRow(timeline);
    if (!correct) throw Error("Branch omitted history or used a window-relative anchor");
    quickAsk = undefined;
  }
  timeline.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
  timeline.scrollTop = 150;
  await settle();
  await checkPrepend(size + 16);

  timeline.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }));
  timeline.scrollTop = timeline.scrollHeight;
  await frame();
  await frame();
  timeline.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: 100 }));
  flushSync(() => appendBurst(size + 22));
  if (timeline.scrollHeight - timeline.scrollTop - timeline.clientHeight > 3)
    throw Error("Downward wheel at the end disengaged live following");

  // Evict the hidden session. Both the empty DOM and a provisional
  // 200-row window can outlast the viewport's layout settling deadline.
  prepend = false;
  render();
  await settle();
  timeline.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: -100 }));
  timeline.scrollTop = 150;
  await settle();
  capture.capture();
  const coldTop = timeline.scrollTop;
  const coldSaved = saved.get("active");
  const coldCard = timeline.querySelector('.turn-card[data-turn-index="2"]');
  const coldY = coldCard?.getBoundingClientRect().top;
  render(true);
  store.retain(new Set(["neighbor"]));
  render();
  await settle();
  await store.hydrate("active", "cold", async () => turns.slice(-200));
  await settle();
  flushSync(() => store.installGraph(agents[0], buildSingleAgentThreadGraph(agents[0], turns)));
  if (Math.abs(timeline.scrollTop - coldTop) > 1)
    throw Error(
      "Delayed history lost the saved position " +
        JSON.stringify({
          coldTop,
          coldSaved,
          coldY,
          actual: timeline.scrollTop,
          saved: saved.get("active"),
          actualY: timeline
            .querySelector('.turn-card[data-turn-index="2"]')
            ?.getBoundingClientRect().top,
        }),
    );
  // The restore still has animation frames pending at this point.
  await checkPrepend(size);
  if (size === 1000 && !mixed) {
    prepend = false;
    const sample = turns.slice(0, 500);
    const replaceText = (i: number, text: string) => {
      sample[i] = { ...sample[i], blocks: [{ type: "text", text }] };
    };
    replaceText(0, "A long prompt ".repeat(1000));
    replaceText(1, "| A | B |\n| --- | --- |\n| a | b |");
    replaceText(2, "# Environment update\nFixture");
    replaceText(499, "A tall answer\n\n".repeat(200));
    await checkLayouts(timeline, (next) => {
      layout = next;
      if (next === "replace") replaceText(0, "A changed prompt ".repeat(1000));
      render(false, () => {
        if (next === "floating" || next === "replace") store.reset("active", sample.slice());
      });
    });
  }
  root.unmount();
  store.retain(new Set());
  report.postMessage(JSON.stringify([{ ...result, ...interaction }]));
}
run().catch((error) => report.postMessage("ERROR " + window.name + " " + String(error)));
