import assert from "node:assert/strict";
import test from "node:test";
import { findAgentUiAdapter, getAgentUiAdapter } from "../src/adapters";
import { FX_ADAPTER_ID, fxUiAdapter } from "../src/adapters/fx";
import { adapterLabel } from "../src/lib/threadGraph";
import { buildTimelineItems } from "../src/lib/turnTimeline";
import type { Turn } from "../src/types";

test("fx ui adapter is registered correctly", () => {
  assert.equal(fxUiAdapter.id, FX_ADAPTER_ID);
  assert.equal(fxUiAdapter.label, "fx");
  assert.equal(findAgentUiAdapter(FX_ADAPTER_ID)?.label, "fx");
  assert.equal(getAgentUiAdapter(FX_ADAPTER_ID).id, "fx");
  assert.equal(fxUiAdapter.supportsFork, true);
  assert.ok(fxUiAdapter.LauncherOptions, "fx adapter should provide LauncherOptions");
});

test("fx adapter label in thread graph", () => {
  assert.equal(adapterLabel(FX_ADAPTER_ID), "fx");
});

test("buildTimelineItems folds fx thinking, tool calls, and results cleanly", () => {
  const turns: Turn[] = [
    {
      id: "agent-1-0",
      agentId: "agent-1",
      role: "user",
      blocks: [{ type: "text", text: "Check package.json" }],
      sourceIndex: 0,
    },
    {
      id: "agent-1-1",
      agentId: "agent-1",
      role: "assistant",
      blocks: [
        {
          type: "raw",
          value: { type: "thinking", thinking: "Inspecting package.json scripts." },
        },
        {
          type: "text",
          text: "I'll inspect package.json now.",
        },
      ],
      sourceIndex: 1,
    },
    {
      id: "agent-1-2",
      agentId: "agent-1",
      role: "assistant",
      blocks: [
        {
          type: "toolUse",
          id: "call_1",
          name: "read_file",
          input: { path: "package.json" },
        },
      ],
      sourceIndex: 2,
    },
    {
      id: "agent-1-3",
      agentId: "agent-1",
      role: "tool",
      blocks: [
        {
          type: "toolResult",
          toolUseId: "call_1",
          content: '{"name":"qmux"}',
          isError: false,
        },
      ],
      sourceIndex: 3,
    },
    {
      id: "agent-1-4",
      agentId: "agent-1",
      role: "assistant",
      blocks: [{ type: "text", text: "The package name is qmux." }],
      sourceIndex: 4,
    },
  ];

  const items = buildTimelineItems(turns);
  assert.equal(items[0].role, "user");
  const assistantItems = items.filter((item) => item.role === "assistant");
  assert.ok(assistantItems.length > 0);
  const allActivities = assistantItems.flatMap((item) => item.activities);
  const leaves = allActivities.flatMap((activity) =>
    activity.type === "activityGroup" ? activity.children : [activity],
  );
  const thinking = leaves.find((leaf) => leaf.type === "thinking");
  assert.ok(thinking, "thinking item should be present");
  const tool = leaves.find((leaf) => leaf.type === "tool");
  assert.ok(tool && tool.type === "tool", "paired tool item should be present");
  assert.equal(tool.name, "read_file");
  assert.equal(tool.result, '{"name":"qmux"}');
  assert.equal(tool.isError, false);
});
