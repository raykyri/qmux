import type { ResearchTreeSummary } from "../types";

export type ResearchFeedFilter =
  | "all"
  | "pinned"
  | "unread"
  | "documents"
  | "archived";

export interface ResearchFeedFilterCounts {
  all: number;
  pinned: number;
  unread: number;
  documents: number;
  archived: number;
}

export interface ResearchFeedDayGroup {
  dayKey: string;
  label: string;
  items: ResearchTreeSummary[];
}

export function researchFeedDisplayQuestion(tree: ResearchTreeSummary): string {
  if (tree.kind === "document") {
    return tree.title.trim() || tree.rootPrompt?.trim() || "Untitled document";
  }
  if (tree.kind === "conversation") {
    return tree.title.trim() || tree.rootPrompt?.trim() || "Untitled conversation";
  }
  return tree.rootPrompt?.trim() || tree.title.trim() || "Untitled query";
}

export function researchFeedCardTitleTag(tree: ResearchTreeSummary): string | null {
  if (tree.kind !== "run") {
    return null;
  }
  const title = tree.title.trim();
  const question = researchFeedDisplayQuestion(tree);
  if (!title || title.toLowerCase() === question.toLowerCase()) {
    return null;
  }
  return title;
}

export function researchFeedTimestamp(tree: ResearchTreeSummary): number {
  return tree.createdAt ?? tree.updatedAt;
}

export function researchFeedModelLabel(tree: ResearchTreeSummary): string {
  if (tree.kind === "document") {
    return "Document";
  }
  const model = tree.model?.trim();
  if (model) {
    if (model.toLowerCase() === "opus") return "Opus";
    if (model.toLowerCase() === "sonnet") return "Sonnet";
    if (model.toLowerCase() === "haiku") return "Haiku";
    if (model.toLowerCase() === "fable") return "Fable";
    if (model.toLowerCase().startsWith("gpt-")) {
      return model.toUpperCase();
    }
    return model;
  }
  const adapter = tree.adapter?.trim();
  if (!adapter) {
    return "Research";
  }
  return adapter.charAt(0).toUpperCase() + adapter.slice(1);
}

export function matchesResearchFeedSearch(
  tree: ResearchTreeSummary,
  query: string,
  workspaceNameById?: Map<string, string>,
): boolean {
  const normalized = query.trim().toLowerCase();
  if (!normalized) {
    return true;
  }
  const workspaceName = workspaceNameById?.get(tree.workspaceId) ?? "";
  const haystack = [
    tree.rootPrompt ?? "",
    tree.title,
    tree.responsePreview ?? "",
    tree.model ?? "",
    tree.adapter ?? "",
    workspaceName,
  ]
    .join("\n")
    .toLowerCase();
  return haystack.includes(normalized);
}

export function researchFeedFilterCounts(
  activeTrees: ResearchTreeSummary[],
  archivedTrees: ResearchTreeSummary[],
  pinnedIds: ReadonlySet<string>,
  searchQuery: string,
  workspaceNameById?: Map<string, string>,
): ResearchFeedFilterCounts {
  const matchedActive = activeTrees.filter((tree) =>
    matchesResearchFeedSearch(tree, searchQuery, workspaceNameById),
  );
  const matchedArchived = archivedTrees.filter((tree) =>
    matchesResearchFeedSearch(tree, searchQuery, workspaceNameById),
  );
  return {
    all: matchedActive.length,
    pinned: matchedActive.filter((tree) => pinnedIds.has(tree.id)).length,
    unread: matchedActive.filter(
      (tree) => tree.hasUnseenUpdate || tree.hasUnseenFailure,
    ).length,
    documents: matchedActive.filter((tree) => tree.kind === "document").length,
    archived: matchedArchived.length,
  };
}

export function filterResearchFeedTrees(
  activeTrees: ResearchTreeSummary[],
  archivedTrees: ResearchTreeSummary[],
  pinnedIds: ReadonlySet<string>,
  filter: ResearchFeedFilter,
  searchQuery: string,
  workspaceNameById?: Map<string, string>,
): ResearchTreeSummary[] {
  const source = filter === "archived" ? archivedTrees : activeTrees;
  return source.filter((tree) => {
    if (!matchesResearchFeedSearch(tree, searchQuery, workspaceNameById)) {
      return false;
    }
    switch (filter) {
      case "pinned":
        return pinnedIds.has(tree.id);
      case "unread":
        return tree.hasUnseenUpdate || tree.hasUnseenFailure;
      case "documents":
        return tree.kind === "document";
      case "archived":
      case "all":
        return true;
    }
  });
}

export function pinnedResearchFeedTrees(
  activeTrees: ResearchTreeSummary[],
  starredOrder: readonly string[],
  searchQuery: string,
  workspaceNameById?: Map<string, string>,
): ResearchTreeSummary[] {
  if (starredOrder.length === 0) {
    return [];
  }
  const byId = new Map(activeTrees.map((tree) => [tree.id, tree]));
  const result: ResearchTreeSummary[] = [];
  for (const id of starredOrder) {
    const tree = byId.get(id);
    if (tree && matchesResearchFeedSearch(tree, searchQuery, workspaceNameById)) {
      result.push(tree);
    }
  }
  return result;
}

function startOfLocalDay(timestampMs: number): number {
  const d = new Date(timestampMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function formatResearchDayLabel(timestampMs: number, nowMs = Date.now()): string {
  const targetDay = startOfLocalDay(timestampMs);
  const today = startOfLocalDay(nowMs);
  const diffDays = Math.round((today - targetDay) / 86_400_000);
  if (diffDays <= 0) {
    return "Today";
  }
  if (diffDays === 1) {
    return "Yesterday";
  }
  const targetDate = new Date(timestampMs);
  const nowDate = new Date(nowMs);
  const options: Intl.DateTimeFormatOptions =
    targetDate.getFullYear() === nowDate.getFullYear()
      ? { month: "short", day: "numeric" }
      : { month: "short", day: "numeric", year: "numeric" };
  return targetDate.toLocaleDateString(undefined, options);
}

export function formatResearchRelativeTime(timestampMs: number, nowMs = Date.now()): string {
  const deltaMs = Math.max(0, nowMs - timestampMs);
  const minutes = Math.floor(deltaMs / 60_000);
  if (minutes < 1) {
    return "Just now";
  }
  if (minutes < 60) {
    return `${minutes}m ago`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24 && startOfLocalDay(timestampMs) === startOfLocalDay(nowMs)) {
    return `${hours}h ago`;
  }
  return formatResearchDayLabel(timestampMs, nowMs);
}

export function groupResearchFeedByDay(
  items: ResearchTreeSummary[],
  nowMs = Date.now(),
): ResearchFeedDayGroup[] {
  const sorted = [...items].sort(
    (left, right) => researchFeedTimestamp(right) - researchFeedTimestamp(left),
  );
  const groups: ResearchFeedDayGroup[] = [];
  const byKey = new Map<string, ResearchFeedDayGroup>();

  for (const item of sorted) {
    const ts = researchFeedTimestamp(item);
    const dayKey = String(startOfLocalDay(ts));
    let group = byKey.get(dayKey);
    if (!group) {
      group = {
        dayKey,
        label: formatResearchDayLabel(ts, nowMs),
        items: [],
      };
      byKey.set(dayKey, group);
      groups.push(group);
    }
    group.items.push(item);
  }
  return groups;
}

export function nextResearchFeedFocusIndex(
  current: number,
  count: number,
  direction: "next" | "prev",
): number {
  if (count <= 0) {
    return -1;
  }
  if (direction === "next") {
    return current < 0 ? 0 : Math.min(count - 1, current + 1);
  }
  return current <= 0 ? 0 : Math.min(count - 1, current - 1);
}
