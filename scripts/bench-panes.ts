// Run with node --import tsx scripts/bench-panes.ts. Informational, no timing gates.
import { TranscriptStore } from "../src/domains/transcript/model/transcriptStore";
import {
  buildSingleAgentThreadGraph,
  focusedBranchTurns,
  pendingGraphOverlayTurns,
  overlayLiveTurnState,
} from "../src/lib/threadGraph";
import {
  buildTimelineItems,
  assistantRunCopyTextByItemKey,
  createTimelineProjection,
  assistantCopyActions,
} from "../src/lib/turnTimeline";
import { reconcileReplacedTurns } from "../src/lib/appHelpers";
import { extendGraph } from "../src/lib/threadGraphRefresh";
import type { TurnNode, Turn } from "../src/types";

export function conversation(count: number, agentId = "bench"): Turn[] {
  return Array.from({ length: count }, (_, i) => ({
    agentId,
    id: agentId + "-" + i,
    sourceIndex: i,
    role: i % 4 === 0 ? "user" : "assistant",
    blocks:
      i % 4 === 1
        ? [{ type: "toolUse", id: String(i), name: "Read", input: {} }]
        : i % 4 === 3
          ? [{ type: "toolResult", toolUseId: String(i - 2), content: "ok", isError: false }]
          : [
              {
                type: "text",
                text:
                  i % 40 === 2 ? "\n```ts\n" + "let x = 1;\n".repeat(500) + "```" : "message " + i,
              },
            ],
  }));
}

function measure(name: string, run: () => unknown) {
  run();
  const samples = Array.from({ length: 11 }, () => {
    const start = performance.now();
    run();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  console.log(name, samples[5].toFixed(3), "ms median");
}

for (const size of [200, 2000, 10000]) {
  const turns = conversation(size);
  const items = buildTimelineItems(turns);
  measure("timeline " + size, () => buildTimelineItems(turns));
  measure("copy index " + size, () => assistantRunCopyTextByItemKey(items));
  measure("copy actions " + size, () => assistantCopyActions(items));
  const project = createTimelineProjection();
  project(turns);
  const extensions = conversation(size + 12).slice(size);
  let live = turns;
  let count = 0;
  measure("project one append " + size, () => {
    live = [...live, extensions[count++]];
    project(live);
  });
  const agent = {
    id: "bench",
    groupId: "g",
    adapter: "claude",
    worktreeDir: "/tmp",
    status: "running" as const,
    createdAt: 1,
  };
  const graph = buildSingleAgentThreadGraph(agent, turns);
  const branch = focusedBranchTurns(graph, agent);
  const window = live.slice(-200);
  measure("graph overlay " + size, () => {
    pendingGraphOverlayTurns(graph, agent, branch, window);
    overlayLiveTurnState(branch, window);
  });
  const serialized = JSON.stringify(graph);
  const extended = buildSingleAgentThreadGraph(agent, [...turns, extensions[0]]);
  const delta = JSON.stringify([extended.nodes[extensions[0].id]]);
  measure("parse + apply one graph append " + size, () =>
    extendGraph(graph, JSON.parse(delta) as TurnNode[]),
  );
  console.log("graph versus append payload", serialized.length, delta.length, "characters");
  measure("refresh + project " + size, () =>
    project(focusedBranchTurns(JSON.parse(serialized), agent)),
  );
  const snapshot = structuredClone(turns);
  measure("identical reset " + size, () => reconcileReplacedTurns(turns, "bench", snapshot));
}

for (const agents of [1, 10, 50]) {
  for (const size of [10, 100, 1000]) {
    const events = conversation(size).map((turn, i) => ({ ...turn, agentId: String(i % agents) }));
    measure(agents + " agents, burst " + size, () => {
      const store = new TranscriptStore();
      const view = store.select(new Set(events.map((turn) => turn.agentId)));
      view.subscribe(view.getSnapshot);
      store.batch(() => events.forEach((turn) => store.append(turn)));
    });
  }
}
