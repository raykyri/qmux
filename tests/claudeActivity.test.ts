import assert from "node:assert/strict";
import test from "node:test";
import type { AgentInfo } from "../src/types";
import { claudeBadgeStatus, createClaudeActivityTracker } from "../src/lib/claudeActivity";

const event = (agentId: string, claudeRevision: number, claudeQuiet: boolean) => ({
  type: "agent.updated", agentId, timestamp: 1, payload: { claudeRevision, claudeQuiet },
});
const workspace = (revision: number) => ({
  ...event("a", revision, false), type: "agent.workspace_changed",
});

test("a newer workspace survives an older foreground event without losing completion", () => {
  const tracker = createClaudeActivityTracker();
  assert.deepEqual(tracker.accept(workspace(6)), { snapshot: true, indicator: false });
  assert.deepEqual(tracker.accept(event("a", 5, true)), { snapshot: false, indicator: true });
  assert.deepEqual(tracker.accept(workspace(4)), { snapshot: false, indicator: false });
  assert.deepEqual(tracker.accept(event("a", 4, false)), { snapshot: false, indicator: false });
  assert.equal(tracker.quiet("a"), true);
});

test("a delayed start can light the indicator once, independently for each agent", () => {
  const tracker = createClaudeActivityTracker();
  tracker.accept(event("a", 1, true));
  tracker.accept(workspace(7));
  assert.equal(tracker.quiet("a"), true);
  assert.deepEqual(tracker.accept(event("a", 6, false)), { snapshot: false, indicator: true });
  assert.deepEqual(tracker.accept(event("a", 6, false)), { snapshot: false, indicator: false });
  assert.deepEqual(tracker.accept(event("b", 3, true)), { snapshot: true, indicator: true });
  assert.equal(tracker.quiet("a"), false);
  assert.equal(tracker.quiet("b"), true);
});

test("quiet changes only the badge and child attention takes priority over background work", () => {
  const agent = {
    id: "a", adapter: "claude", status: "running", groupId: "g", worktreeDir: "/project",
    claudeActivity: { quiet: true, waitingForCompletion: true, background: false },
  } as AgentInfo;
  assert.equal(claudeBadgeStatus(agent), "idle");
  assert.equal(agent.status, "running");
  agent.claudeActivity!.background = true;
  assert.equal(claudeBadgeStatus(agent), "running");
  agent.claudeActivity!.attention = "awaitingPermission";
  assert.equal(claudeBadgeStatus(agent), "awaitingPermission");
  assert.equal(claudeBadgeStatus(agent, { id: "", state: "blocked", kind: "auth" }), undefined);
  assert.equal(claudeBadgeStatus({ ...agent, adapter: "codex" }), undefined);
  assert.equal(claudeBadgeStatus({ ...agent, status: "failed" }), "failed");
});
