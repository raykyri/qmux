// Exercise real React rows, Markdown, DOM measurements and scroll restoration
// in WKWebView. Isolate the benchmark from user sessions and Tauri commands.
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { AgentTranscript } from "../src/domains/transcript/AgentTranscript";
import { TranscriptStore } from "../src/domains/transcript/model/transcriptStore";
import TurnOverlay from "../src/components/TurnOverlay";
import { buildSingleAgentThreadGraph } from "../src/lib/threadGraph";
import type { AgentInfo, Turn } from "../src/types";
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
  const results = [];
  for (const size of [200, 1000]) {
    const root = createRoot(document.getElementById("root")!);
    const turns = Array.from({ length: size }, (_, i) => makeTurn("active", i));
    store.installGraph(agents[0], buildSingleAgentThreadGraph(agents[0], turns));
    await store.hydrate("active", String(size), async () => turns.slice(-200));
    store.append(makeTurn("neighbor", 0));
    const history = [
      {
        snapshotId: "before",
        turns: Array.from({ length: 20 }, (_, i) => makeTurn("previous", i)),
      },
    ];
    let prepend = false;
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
              <div className="turn-pane" key={i} style={{ width: 580, height: 740 }}>
                <AgentTranscript agent={agent} store={store}>
                  {(info) => {
                    renders[i]++;
                    return (
                      <TurnOverlay
                        agentId={agent.id}
                        turns={info.turns}
                        historyPending={info.historyPending}
                        conversationHistory={prepend && !i ? history : undefined}
                        assistantLabel="Claude"
                        getTranscriptScroll={(id) =>
                          id === "active" && restoring
                            ? { scrollTop: 150, atEnd: false, stuck: false }
                            : undefined
                        }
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
    let restoring = false;
    render();
    const timeline = document.querySelector<HTMLElement>(".turn-timeline")!;
    const checkPrepend = async (start: number) => {
      const anchor = timeline.querySelectorAll(".turn-card")[3];
      const top = anchor.getBoundingClientRect().top;
      prepend = true;
      render(false, () => appendBurst(start));
      await settle();
      const delta = anchor.getBoundingClientRect().top - top;
      if (!anchor.isConnected || Math.abs(delta) > 1) {
        throw Error("Concurrent prepend and append moved or replaced the current message " +
          JSON.stringify({ size, connected: anchor.isConnected, delta, scroll: timeline.scrollTop }));
      }
    };
    const initialRows = timeline.querySelectorAll(".turn-card").length;
    if (initialRows !== size || timeline.scrollHeight <= timeline.clientHeight) {
      throw Error("Unexpected row count or scroll range: " + initialRows);
    }
    const mountMs = performance.now() - start;
    await settle();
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
    const resizeMs = performance.now() - resizeStart;
    pane.style.width = "580px";
    await frame();
    restoring = true;
    render(true);
    await frame();
    const switchStart = performance.now();
    render();
    if (timeline.querySelectorAll(".turn-card").length !== size + 16) throw Error("History lost");
    const switchMs = performance.now() - switchStart;
    await settle();
    if (Math.abs(timeline.scrollTop - 150) > 1)
      throw Error("Tab restoration failed: " + timeline.scrollTop);
    results.push({
      size,
      mountMs,
      resizeMs,
      switchMs,
      nodes: timeline.querySelectorAll("*").length,
      medianAppendMs: appends.sort((a, b) => a - b)[7],
      medianFrameMs: intervals.sort((a, b) => a - b)[7],
      neighborRenders,
    });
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
    render(true);
    store.retain(new Set(["neighbor"]));
    render();
    await settle();
    await store.hydrate("active", "cold", async () => turns.slice(-200));
    await settle();
    flushSync(() => store.installGraph(agents[0], buildSingleAgentThreadGraph(agents[0], turns)));
    if (Math.abs(timeline.scrollTop - 150) > 1)
      throw Error("Delayed history lost the saved position: " + timeline.scrollTop);
    // The restore still has animation frames pending at this point.
    await checkPrepend(size);
    root.unmount();
    store.retain(new Set());
  }
  report.postMessage(JSON.stringify(results));
}
run().catch((error) => report.postMessage("ERROR " + String(error)));
