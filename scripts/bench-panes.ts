// Run with node --import tsx scripts/bench-panes.ts. Informational, no timing gates.
import { buildTimelineItems, assistantRunCopyTextByItemKey } from "../src/lib/turnTimeline";
import { reconcileReplacedTurns } from "../src/lib/appHelpers";
import type { Turn } from "../src/types";

export function conversation(count: number, agentId = "bench"): Turn[] {
  return Array.from({ length: count }, (_, i) => ({
    agentId, id: agentId + "-" + i, sourceIndex: i,
    role: i % 4 === 0 ? "user" : "assistant",
    blocks: i % 4 === 1 ? [{ type: "toolUse", id: String(i), name: "Read", input: {} }]
      : i % 4 === 3 ? [{ type: "toolResult", toolUseId: String(i - 2), content: "ok", isError: false }]
      : [{ type: "text", text: i % 40 === 2 ? "\n```ts\n" + "let x = 1;\n".repeat(500) + "```" : "message " + i }],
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
  const snapshot = structuredClone(turns);
  measure("identical reset " + size, () => reconcileReplacedTurns(turns, "bench", snapshot));
}
