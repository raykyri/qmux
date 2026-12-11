import { useCallback, useEffect, useRef, useState } from "react";
import { listDirectoryHistory } from "./api";
import type {
  ConversationHistoryEntry,
  DirectoryHistoryCursor,
  DirectoryHistoryPage,
} from "../types";

const PAGE_SIZE = 40;
const STALE_CACHE_MS = 3_000;

interface CachedDirectoryQuery {
  entries: ConversationHistoryEntry[];
  availableAdapters: string[];
  nextCursor: DirectoryHistoryCursor | null;
  hasMore: boolean;
  fetchedAt: number;
}

const queryCache = new Map<string, CachedDirectoryQuery>();
const inflightFirstPage = new Map<string, Promise<DirectoryHistoryPage>>();

function cacheKey(cwd: string, adapter: string, query: string): string {
  return `${cwd}\0${adapter}\0${query.trim().toLowerCase()}`;
}

export function clearDirectoryHistoryCacheForCwd(cwd?: string): void {
  if (!cwd) {
    queryCache.clear();
    return;
  }
  const prefix = `${cwd}\0`;
  for (const key of queryCache.keys()) {
    if (key.startsWith(prefix)) {
      queryCache.delete(key);
    }
  }
}

export function formatCompactRelativeTime(timestampMs: number, now = Date.now()): string {
  const diffMs = Math.max(0, now - timestampMs);
  if (diffMs < 60_000) return "now";
  const minutes = Math.floor(diffMs / 60_000);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  const days = Math.floor(hours / 24);
  if (days < 7) return `${days}d`;
  if (days < 30) return `${Math.floor(days / 7)}w`;
  if (days < 365) return `${Math.floor(days / 30)}mo`;
  return `${Math.floor(days / 365)}y`;
}

export function directoryHistoryAdapterLabel(adapter: string): string {
  switch (adapter) {
    case "claude":
      return "Claude";
    case "codex":
      return "Codex";
    case "antigravity":
      return "Antigravity";
    case "grok":
      return "Grok";
    case "fx":
      return "fx";
    default:
      return adapter;
  }
}

function fetchFirstPageDeduped(
  cwd: string,
  adapter: string,
  query: string,
  refresh: boolean,
): Promise<DirectoryHistoryPage> {
  const key = `${cacheKey(cwd, adapter, query)}\0${refresh ? "1" : "0"}`;
  const existing = inflightFirstPage.get(key);
  if (existing) {
    return existing;
  }
  const promise = listDirectoryHistory({
    cwd,
    adapter: adapter === "all" ? null : adapter,
    query: query.trim() || null,
    cursor: null,
    limit: PAGE_SIZE,
    refresh,
  }).finally(() => {
    inflightFirstPage.delete(key);
  });
  inflightFirstPage.set(key, promise);
  return promise;
}

export interface UseDirectoryHistoryOptions {
  cwd: string | null;
  query: string;
  adapter: string;
  enabled?: boolean;
}

export function useDirectoryHistory({
  cwd,
  query,
  adapter,
  enabled = true,
}: UseDirectoryHistoryOptions) {
  const normalizedCwd = cwd?.trim() || "";
  const key = normalizedCwd ? cacheKey(normalizedCwd, adapter, query) : "";
  const cachedInitial = key ? queryCache.get(key) : undefined;

  const [entries, setEntries] = useState<ConversationHistoryEntry[]>(
    cachedInitial?.entries ?? [],
  );
  const [availableAdapters, setAvailableAdapters] = useState<string[]>(
    cachedInitial?.availableAdapters ?? [],
  );
  const [nextCursor, setNextCursor] = useState<DirectoryHistoryCursor | null>(
    cachedInitial?.nextCursor ?? null,
  );
  const [hasMore, setHasMore] = useState<boolean>(cachedInitial?.hasMore ?? false);
  const [loading, setLoading] = useState<boolean>(false);
  const [loadingMore, setLoadingMore] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const generationRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const loadingRef = useRef(false);

  const invalidateRequests = useCallback(() => {
    generationRef.current += 1;
    loadingMoreRef.current = false;
    loadingRef.current = false;
    setLoadingMore(false);
    setLoading(false);
  }, []);

  const applyFirstPage = useCallback(
    (targetKey: string, page: DirectoryHistoryPage) => {
      const next: CachedDirectoryQuery = {
        entries: page.entries,
        availableAdapters: page.availableAdapters,
        nextCursor: page.nextCursor ?? null,
        hasMore: page.hasMore,
        fetchedAt: Date.now(),
      };
      queryCache.set(targetKey, next);
      setEntries(next.entries);
      setAvailableAdapters(next.availableAdapters);
      setNextCursor(next.nextCursor);
      setHasMore(next.hasMore);
    },
    [],
  );

  const fetchLatest = useCallback(
    async (forceRefresh: boolean) => {
      if (!enabled || !normalizedCwd) {
        return;
      }
      const targetKey = cacheKey(normalizedCwd, adapter, query);
      invalidateRequests();
      const generation = generationRef.current;
      loadingRef.current = true;
      setLoading(true);
      const existing = queryCache.get(targetKey);
      if (existing) {
        setEntries(existing.entries);
        setAvailableAdapters(existing.availableAdapters);
        setNextCursor(existing.nextCursor);
        setHasMore(existing.hasMore);
      } else {
        setEntries([]);
        setAvailableAdapters([]);
        setNextCursor(null);
        setHasMore(false);
      }
      setError(null);
      try {
        const page = await fetchFirstPageDeduped(normalizedCwd, adapter, query, forceRefresh);
        if (generationRef.current !== generation) return;
        applyFirstPage(targetKey, page);
      } catch (err) {
        if (generationRef.current !== generation) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (generationRef.current === generation) {
          loadingRef.current = false;
          setLoading(false);
        }
      }
    },
    [adapter, applyFirstPage, enabled, invalidateRequests, normalizedCwd, query],
  );

  useEffect(() => {
    invalidateRequests();
    setError(null);
    if (!enabled || !normalizedCwd) {
      setEntries([]);
      setAvailableAdapters([]);
      setNextCursor(null);
      setHasMore(false);
      setLoading(false);
      setError(null);
      return invalidateRequests;
    }
    const targetKey = cacheKey(normalizedCwd, adapter, query);
    const cached = queryCache.get(targetKey);
    if (cached) {
      setEntries(cached.entries);
      setAvailableAdapters(cached.availableAdapters);
      setNextCursor(cached.nextCursor);
      setHasMore(cached.hasMore);
      if (Date.now() - cached.fetchedAt < STALE_CACHE_MS) {
        return invalidateRequests;
      }
    }
    void fetchLatest(false);
    return invalidateRequests;
  }, [adapter, enabled, fetchLatest, invalidateRequests, normalizedCwd, query]);

  const loadMore = useCallback(async () => {
    if (!enabled || !normalizedCwd || !hasMore || !nextCursor || loadingRef.current || loadingMoreRef.current) {
      return;
    }
    const generation = generationRef.current;
    const targetKey = cacheKey(normalizedCwd, adapter, query);
    loadingMoreRef.current = true;
    setLoadingMore(true);
    try {
      const page = await listDirectoryHistory({
        cwd: normalizedCwd,
        adapter: adapter === "all" ? null : adapter,
        query: query.trim() || null,
        cursor: nextCursor,
        limit: PAGE_SIZE,
        refresh: false,
      });
      if (generationRef.current !== generation) return;
      setEntries((prev) => {
        const seen = new Set(prev.map((item) => item.id));
        const merged = [...prev, ...page.entries.filter((item) => !seen.has(item.id))];
        queryCache.set(targetKey, {
          entries: merged,
          availableAdapters: page.availableAdapters,
          nextCursor: page.nextCursor ?? null,
          hasMore: page.hasMore,
          fetchedAt: Date.now(),
        });
        return merged;
      });
      setAvailableAdapters(page.availableAdapters);
      setNextCursor(page.nextCursor ?? null);
      setHasMore(page.hasMore);
    } catch (err) {
      if (generationRef.current !== generation) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (generationRef.current === generation) {
        loadingMoreRef.current = false;
        setLoadingMore(false);
      }
    }
  }, [adapter, enabled, hasMore, nextCursor, normalizedCwd, query]);

  const refresh = useCallback(async () => {
    if (normalizedCwd) {
      clearDirectoryHistoryCacheForCwd(normalizedCwd);
    }
    await fetchLatest(true);
  }, [fetchLatest, normalizedCwd]);

  return {
    entries,
    availableAdapters,
    loading,
    loadingMore,
    hasMore,
    error,
    refresh,
    loadMore,
  };
}
