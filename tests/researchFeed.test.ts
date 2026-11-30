import assert from "node:assert/strict";
import test from "node:test";
import {
  filterResearchFeedTrees,
  formatResearchDayLabel,
  formatResearchRelativeTime,
  groupResearchFeedByDay,
  matchesResearchFeedSearch,
  nextResearchFeedFocusIndex,
  pinnedResearchFeedTrees,
  researchFeedCardTitleTag,
  researchFeedDisplayQuestion,
  researchFeedFilterCounts,
  researchFeedModelLabel,
} from "../src/lib/researchFeed";
import {
  canGoWorkspaceBack,
  canGoWorkspaceForward,
  initResearchWorkspaceHistory,
  pruneResearchWorkspaceHistory,
  pushResearchWorkspaceHistory,
  researchWorkspaceHistoryBack,
  researchWorkspaceHistoryForward,
} from "../src/lib/researchHistory";
import type { ResearchTreeSummary } from "../src/types";

function summary(overrides: Partial<ResearchTreeSummary> = {}): ResearchTreeSummary {
  return {
    id: "tree-1",
    title: "Short Title",
    rootNodeId: "node-1",
    kind: "run",
    workspaceId: "ws-1",
    rootPrompt: "How does Ghostty handle Cmd shortcuts?",
    responsePreview: "Ghostty swallows Command chords in AppKit before webview dispatch.",
    adapter: "claude",
    model: "opus",
    createdAt: 1_700_000_000_000,
    followupCount: 2,
    highlightCount: 1,
    linkedPaneId: null,
    runningCount: 0,
    failedCount: 0,
    completedCount: 1,
    cancelledCount: 0,
    updatedAt: 1_700_000_010_000,
    archivedAt: null,
    hasUnseenUpdate: false,
    hasUnseenFailure: false,
    ...overrides,
  };
}

test("researchFeedDisplayQuestion prefers rootPrompt for runs and title for documents", () => {
  assert.equal(
    researchFeedDisplayQuestion(summary()),
    "How does Ghostty handle Cmd shortcuts?",
  );
  assert.equal(
    researchFeedDisplayQuestion(summary({ rootPrompt: "   ", title: "Fallback Title" })),
    "Fallback Title",
  );
  assert.equal(
    researchFeedDisplayQuestion(
      summary({ kind: "document", title: "Architecture Spec", rootPrompt: "Long body" }),
    ),
    "Architecture Spec",
  );
  assert.equal(
    researchFeedDisplayQuestion(summary({ kind: "document", title: " ", rootPrompt: " " })),
    "Untitled document",
  );
});

test("researchFeedModelLabel formats models, adapters, and documents cleanly", () => {
  assert.equal(researchFeedModelLabel(summary({ kind: "document" })), "Document");
  assert.equal(researchFeedModelLabel(summary({ model: "opus" })), "Opus");
  assert.equal(researchFeedModelLabel(summary({ model: "sonnet" })), "Sonnet");
  assert.equal(researchFeedModelLabel(summary({ model: "gpt-5.4" })), "GPT-5.4");
  assert.equal(researchFeedModelLabel(summary({ model: null, adapter: "codex" })), "Codex");
  assert.equal(researchFeedModelLabel(summary({ model: null, adapter: null })), "Research");
});

test("matchesResearchFeedSearch matches prompt, title, preview, model, adapter, and workspace name", () => {
  const workspaces = new Map([["ws-1", "qmux-core"]]);
  const item = summary();
  assert.equal(matchesResearchFeedSearch(item, "", workspaces), true);
  assert.equal(matchesResearchFeedSearch(item, "ghostty", workspaces), true);
  assert.equal(matchesResearchFeedSearch(item, "appkit", workspaces), true);
  assert.equal(matchesResearchFeedSearch(item, "opus", workspaces), true);
  assert.equal(matchesResearchFeedSearch(item, "qmux-core", workspaces), true);
  assert.equal(matchesResearchFeedSearch(item, "nonexistent", workspaces), false);
});

test("filterResearchFeedTrees and counts partition active, pinned, unread, documents, and archived", () => {
  const active = [
    summary({ id: "t-1", hasUnseenUpdate: true }),
    summary({ id: "t-2", kind: "document", title: "Notes", hasUnseenUpdate: false }),
    summary({ id: "t-3", hasUnseenFailure: true }),
  ];
  const archived = [summary({ id: "t-arch", archivedAt: 1_700_000_050_000 })];
  const pinned = new Set(["t-2", "t-3"]);

  const counts = researchFeedFilterCounts(active, archived, pinned, "");
  assert.deepEqual(counts, {
    all: 3,
    pinned: 2,
    unread: 2,
    documents: 1,
    archived: 1,
  });

  assert.deepEqual(
    filterResearchFeedTrees(active, archived, pinned, "pinned", "").map((t) => t.id),
    ["t-2", "t-3"],
  );
  assert.deepEqual(
    filterResearchFeedTrees(active, archived, pinned, "unread", "").map((t) => t.id),
    ["t-1", "t-3"],
  );
  assert.deepEqual(
    filterResearchFeedTrees(active, archived, pinned, "documents", "").map((t) => t.id),
    ["t-2"],
  );
  assert.deepEqual(
    filterResearchFeedTrees(active, archived, pinned, "archived", "").map((t) => t.id),
    ["t-arch"],
  );
});

test("pinnedResearchFeedTrees preserves starred order and respects search filter", () => {
  const active = [
    summary({ id: "t-1", rootPrompt: "Alpha question" }),
    summary({ id: "t-2", rootPrompt: "Beta question" }),
    summary({ id: "t-3", rootPrompt: "Gamma question" }),
  ];
  assert.deepEqual(
    pinnedResearchFeedTrees(active, ["t-3", "missing", "t-1"], "").map((t) => t.id),
    ["t-3", "t-1"],
  );
  assert.deepEqual(
    pinnedResearchFeedTrees(active, ["t-3", "t-1"], "alpha").map((t) => t.id),
    ["t-1"],
  );
});

test("groupResearchFeedByDay sorts newest first and labels Today, Yesterday, and older dates", () => {
  const now = new Date(2026, 4, 15, 14, 0, 0).getTime();
  const todayLate = new Date(2026, 4, 15, 13, 30, 0).getTime();
  const todayEarly = new Date(2026, 4, 15, 9, 0, 0).getTime();
  const yesterday = new Date(2026, 4, 14, 16, 0, 0).getTime();
  const earlier = new Date(2026, 4, 2, 11, 0, 0).getTime();

  const groups = groupResearchFeedByDay(
    [
      summary({ id: "early", createdAt: todayEarly }),
      summary({ id: "older", createdAt: earlier }),
      summary({ id: "late", createdAt: todayLate }),
      summary({ id: "yest", createdAt: yesterday }),
    ],
    now,
  );
  assert.equal(groups.length, 3);
  assert.equal(groups[0].label, "Today");
  assert.deepEqual(groups[0].items.map((t) => t.id), ["late", "early"]);
  assert.equal(groups[1].label, "Yesterday");
  assert.deepEqual(groups[1].items.map((t) => t.id), ["yest"]);
  assert.equal(groups[2].label, formatResearchDayLabel(earlier, now));
  assert.deepEqual(groups[2].items.map((t) => t.id), ["older"]);
});

test("formatResearchRelativeTime formats cleanly without middot separators", () => {
  const now = new Date(2026, 4, 15, 14, 0, 0).getTime();
  assert.equal(formatResearchRelativeTime(now - 20_000, now), "Just now");
  assert.equal(formatResearchRelativeTime(now - 5 * 60_000, now), "5m ago");
  assert.equal(formatResearchRelativeTime(now - 3 * 3_600_000, now), "3h ago");
  const yest = formatResearchRelativeTime(new Date(2026, 4, 14, 16, 0, 0).getTime(), now);
  assert.equal(yest, "Yesterday");
  assert.equal(yest.includes("·"), false);
});

test("nextResearchFeedFocusIndex navigates and clamps safely", () => {
  assert.equal(nextResearchFeedFocusIndex(-1, 0, "next"), -1);
  assert.equal(nextResearchFeedFocusIndex(-1, 3, "next"), 0);
  assert.equal(nextResearchFeedFocusIndex(0, 3, "next"), 1);
  assert.equal(nextResearchFeedFocusIndex(2, 3, "next"), 2);
  assert.equal(nextResearchFeedFocusIndex(2, 3, "prev"), 1);
  assert.equal(nextResearchFeedFocusIndex(0, 3, "prev"), 0);
  assert.equal(nextResearchFeedFocusIndex(5, 2, "prev"), 1);
});

test("researchFeedDisplayQuestion, title tags, model labels, and cross-year dates handle edge cases", () => {
  assert.equal(
    researchFeedDisplayQuestion(
      summary({ kind: "conversation", title: "Terminal export", rootPrompt: "Raw prompt" }),
    ),
    "Terminal export",
  );
  assert.equal(researchFeedCardTitleTag(summary({ kind: "run", title: "Ghostty shortcuts" })), "Ghostty shortcuts");
  assert.equal(
    researchFeedCardTitleTag(
      summary({ kind: "run", title: "How does Ghostty handle Cmd shortcuts?" }),
    ),
    null,
  );
  assert.equal(researchFeedCardTitleTag(summary({ kind: "document", title: "Spec" })), null);

  assert.equal(researchFeedModelLabel(summary({ model: "haiku" })), "Haiku");
  assert.equal(researchFeedModelLabel(summary({ model: "fable" })), "Fable");
  assert.equal(researchFeedModelLabel(summary({ model: "gemini-2.5-pro" })), "gemini-2.5-pro");
  assert.equal(researchFeedModelLabel(summary({ model: "  ", adapter: "  " })), "Research");

  const now = new Date(2026, 4, 15, 1, 0, 0).getTime();
  const prevNight = new Date(2026, 4, 14, 23, 0, 0).getTime();
  assert.equal(formatResearchRelativeTime(prevNight, now), "Yesterday");

  const prevYear = new Date(2025, 10, 4, 12, 0, 0).getTime();
  assert.match(formatResearchDayLabel(prevYear, now), /2025/);

  const groups = groupResearchFeedByDay(
    [summary({ id: "no-created", createdAt: undefined, updatedAt: now })],
    now,
  );
  assert.equal(groups[0].label, "Today");
});

test("research workspace history round-trips and prunes deleted trees cleanly", () => {
  const initial = initResearchWorkspaceHistory({ kind: "feed" });
  const atDoc = pushResearchWorkspaceHistory(initial, { kind: "document", treeId: "tree-1" });
  assert.equal(canGoWorkspaceBack(atDoc), true);
  assert.equal(canGoWorkspaceForward(atDoc), false);

  const backStep = researchWorkspaceHistoryBack(atDoc);
  assert.ok(backStep);
  assert.deepEqual(backStep.visit, { kind: "feed" });
  assert.equal(canGoWorkspaceForward(backStep.history), true);

  const forwardStep = researchWorkspaceHistoryForward(backStep.history);
  assert.ok(forwardStep);
  assert.deepEqual(forwardStep.visit, { kind: "document", treeId: "tree-1" });

  // Deduplicating feed and pruning a deleted tree collapses adjacent feed visits.
  const withDeletedMiddle = pushResearchWorkspaceHistory(atDoc, { kind: "feed" });
  const pruned = pruneResearchWorkspaceHistory(withDeletedMiddle, "tree-1");
  assert.deepEqual(pruned, { entries: [{ kind: "feed" }], index: 0 });

  // Pruning sole entry returns empty history; pruning before cursor adjusts index.
  const onlyDoc = initResearchWorkspaceHistory({ kind: "document", treeId: "only" });
  assert.deepEqual(pruneResearchWorkspaceHistory(onlyDoc, "only"), { entries: [], index: -1 });
  const chain = pushResearchWorkspaceHistory(
    pushResearchWorkspaceHistory(atDoc, { kind: "document", treeId: "tree-2" }),
    { kind: "journal" },
  );
  const prunedEarly = pruneResearchWorkspaceHistory(chain, "tree-1");
  assert.equal(prunedEarly.index, 2);
  assert.deepEqual(prunedEarly.entries[prunedEarly.index], { kind: "journal" });
  assert.equal(researchWorkspaceHistoryBack(initial), null);
  assert.equal(researchWorkspaceHistoryForward(initial), null);
});
