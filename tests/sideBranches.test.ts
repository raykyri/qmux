import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_SIDE_BRANCH_MODEL,
  buildParentTurnsFromMain,
  buildParentTurnsFromSideBranch,
  deriveFallbackBranchTitle,
  dispatchSideBranchEvent,
  formatSideBranchBadgeCount,
  getSideBranchAncestry,
  shouldMigrateSideBranchScope,
  sideBranchScopeKeyForPane,
  subscribeSideBranchEvents,
  type SideBranch,
} from "../src/lib/sideBranches";
import type { QmuxEvent, Turn } from "../src/types";

function makeBranch(overrides: Partial<SideBranch>): SideBranch {
  return {
    id: "sb-1",
    scopeKey: "session:abc",
    parentBranchId: null,
    anchorTurnKey: "message-assistant-1",
    anchorTurnIndex: 1,
    anchorQuote: null,
    title: "Side 1",
    createdAtMs: 1,
    updatedAtMs: 1,
    prefixHash: "hash-1",
    messages: [],
    ...overrides,
  };
}

describe("sideBranches helpers", () => {
  it("defaults model to gemini-4-neon", () => {
    assert.equal(DEFAULT_SIDE_BRANCH_MODEL, "gemini-4-neon");
  });

  it("uses Side N fallback naming", () => {
    assert.equal(deriveFallbackBranchTitle(0), "Side 1");
    assert.equal(deriveFallbackBranchTitle(3), "Side 4");
  });

  it("omits badge count unless branch has more than 2 steps", () => {
    const oneStep = makeBranch({
      messages: [
        { id: "m1", role: "user", text: "q", toolCalls: [], createdAtMs: 1 },
      ],
    });
    const twoSteps = makeBranch({
      messages: [
        { id: "m1", role: "user", text: "q", toolCalls: [], createdAtMs: 1 },
        { id: "m2", role: "assistant", text: "a", toolCalls: [], createdAtMs: 2 },
      ],
    });
    const threeSteps = makeBranch({
      messages: [
        ...twoSteps.messages,
        { id: "m3", role: "user", text: "q2", toolCalls: [], createdAtMs: 3 },
      ],
    });
    assert.equal(formatSideBranchBadgeCount(oneStep), null);
    assert.equal(formatSideBranchBadgeCount(twoSteps), null);
    assert.equal(formatSideBranchBadgeCount(threeSteps), "3");
  });

  it("computes root-to-leaf ancestry chain without infinite loops", () => {
    const root = makeBranch({ id: "root", parentBranchId: null });
    const child = makeBranch({ id: "child", parentBranchId: "root" });
    const leaf = makeBranch({ id: "leaf", parentBranchId: "child" });
    const chain = getSideBranchAncestry([leaf, root, child], "leaf");
    assert.deepEqual(
      chain.map((b) => b.id),
      ["root", "child", "leaf"],
    );

    const cyclicA = makeBranch({ id: "a", parentBranchId: "b" });
    const cyclicB = makeBranch({ id: "b", parentBranchId: "a" });
    assert.deepEqual(
      getSideBranchAncestry([cyclicA, cyclicB], "a").map((b) => b.id),
      ["b", "a"],
    );
  });

  it("extracts canonical parent turns up to anchorTurnIndex", () => {
    const turns: Turn[] = [
      {
        id: "t0",
        agentId: "a1",
        sessionId: "s1",
        role: "user",
        sourceIndex: 0,
        blocks: [{ type: "text", text: "Hello" }],
      },
      {
        id: "t1",
        agentId: "a1",
        sessionId: "s1",
        role: "assistant",
        sourceIndex: 1,
        blocks: [{ type: "text", text: "Hi there" }],
      },
      {
        id: "t2",
        agentId: "a1",
        sessionId: "s1",
        role: "user",
        sourceIndex: 2,
        blocks: [{ type: "text", text: "Future turn" }],
      },
    ];
    assert.deepEqual(buildParentTurnsFromMain(turns, 1), [
      { role: "user", text: "Hello" },
      { role: "assistant", text: "Hi there" },
    ]);

    const branch = makeBranch({
      messages: [
        { id: "m1", role: "user", text: "First", toolCalls: [], createdAtMs: 1 },
        { id: "m2", role: "assistant", text: "Second", toolCalls: [], createdAtMs: 2 },
        { id: "m3", role: "user", text: "Third", toolCalls: [], createdAtMs: 3 },
      ],
    });
    assert.deepEqual(buildParentTurnsFromSideBranch(branch, 1), [
      { role: "user", text: "First" },
      { role: "assistant", text: "Second" },
    ]);
  });

  it("derives stable scope keys preferring sessionId > transcriptPath > paneId", () => {
    assert.equal(
      sideBranchScopeKeyForPane({
        sessionId: "sess-1",
        transcriptPath: "/tmp/t.jsonl",
        paneId: "pane-1",
      }),
      "session:sess-1",
    );
    assert.equal(
      sideBranchScopeKeyForPane({
        sessionId: null,
        transcriptPath: "/tmp/t.jsonl",
        paneId: "pane-1",
      }),
      "transcript:/tmp/t.jsonl",
    );
    assert.equal(
      sideBranchScopeKeyForPane({
        sessionId: "",
        transcriptPath: "",
        paneId: "pane-1",
      }),
      "pane:pane-1",
    );
  });

  it("migrates only provisional pane/transcript scopes into durable scopes", () => {
    assert.equal(shouldMigrateSideBranchScope("pane:p1", "session:s1"), true);
    assert.equal(shouldMigrateSideBranchScope("pane:p1", "transcript:/t.jsonl"), true);
    assert.equal(shouldMigrateSideBranchScope("transcript:/t.jsonl", "session:s1"), true);
    // Switching between two distinct sessions via History must NOT merge their branches.
    assert.equal(shouldMigrateSideBranchScope("session:s1", "session:s2"), false);
    assert.equal(shouldMigrateSideBranchScope("session:s1", "session:s1"), false);
    assert.equal(shouldMigrateSideBranchScope(null, "session:s1"), false);
  });

  it("publishes and unsubscribes side-branch events through the shared bus", () => {
    const seen: string[] = [];
    const unsubscribe = subscribeSideBranchEvents((ev) => seen.push(ev.type));
    const sample: QmuxEvent = {
      type: "sideBranch.delta",
      paneId: "pane-1",
      agentId: null,
      payload: { branchId: "sb-1", textDelta: "hi" },
      timestamp: 1,
    };
    dispatchSideBranchEvent(sample);
    unsubscribe();
    dispatchSideBranchEvent(sample);
    assert.deepEqual(seen, ["sideBranch.delta"]);
  });
});
