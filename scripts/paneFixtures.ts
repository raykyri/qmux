import type { Turn } from "../src/types";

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
