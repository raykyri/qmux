import {
  useState,
  useMemo,
  useCallback,
  useEffect,
  useSyncExternalStore,
  useRef,
  type RefObject,
} from "react";
import { getThreadGraph, listTurns } from "../../lib/api";
import { upsertThreadGraphs } from "../../lib/appHelpers";
import { threadIdForAgent } from "../../lib/threadGraph";
import { ThreadGraphRequestTracker, uniqueResolvedThreadIds } from "../../lib/threadGraphRefresh";
import type { AgentInfo, ThreadGraph } from "../../types";
import { TranscriptStore } from "./model/transcriptStore";
import { useAgentTurnInfo } from "./useAgentTurnInfo";

const THREAD_GRAPH_REFRESH_DEBOUNCE_MS = 300;

function agentHistoryRequestKey(agent: AgentInfo) {
  return [
    threadIdForAgent(agent),
    agent.branchId ?? "",
    agent.sessionId ?? "",
    agent.transcriptPath ?? "",
  ].join("\0");
}

// Only the visible split owns full graphs and fallback turns. Events arrive
// through a long-lived subscriber, so event callbacks consult current ownership.
export function useTranscriptHistory(
  historyTargetAgents: AgentInfo[],
  agentsRef: RefObject<AgentInfo[]>,
  setError: (error: string) => void,
) {
  const [transcripts] = useState(() => new TranscriptStore());
  const [threadGraphs, setThreadGraphs] = useState<ThreadGraph[]>([]);
  const graphHistoryRequestKeyByAgentRef = useRef(new Map<string, string>());
  const retainedGraphHistoryAgentIdsRef = useRef(new Set<string>());
  const retainedGraphHistoryThreadIdsRef = useRef(new Set<string>());
  const threadGraphRequestTrackerRef = useRef(new ThreadGraphRequestTracker());
  const dirtyThreadGraphAgentIdsRef = useRef(new Set<string>());
  const threadGraphRefreshTimerRef = useRef<number | null>(null);
  const fetchRetainedThreadGraph = useCallback(
    async (
      threadId: string,
      initialRequest?: { agentId: string; requestKey: string },
    ): Promise<void> => {
      const sequence = threadGraphRequestTrackerRef.current.begin(threadId);
      try {
        const graph = await getThreadGraph(threadId);
        if (
          !threadGraphRequestTrackerRef.current.isLatest(threadId, sequence) ||
          !retainedGraphHistoryThreadIdsRef.current.has(threadId) ||
          (initialRequest &&
            graphHistoryRequestKeyByAgentRef.current.get(initialRequest.agentId) !==
              initialRequest.requestKey)
        ) {
          return;
        }
        if (graph) {
          setThreadGraphs((current) =>
            current.includes(graph) ? current : upsertThreadGraphs(current, [graph]),
          );
        }
      } catch (err) {
        // Only the newest request owns retry state. An older hydration failure
        // must not clear the marker installed by a newer transcript generation.
        if (
          threadGraphRequestTrackerRef.current.isLatest(threadId, sequence) &&
          retainedGraphHistoryThreadIdsRef.current.has(threadId)
        ) {
          if (
            initialRequest &&
            graphHistoryRequestKeyByAgentRef.current.get(initialRequest.agentId) ===
              initialRequest.requestKey
          ) {
            graphHistoryRequestKeyByAgentRef.current.delete(initialRequest.agentId);
          }
          for (const agentId of retainedGraphHistoryAgentIdsRef.current) {
            const currentAgent = agentsRef.current.find((agent) => agent.id === agentId);
            if (currentAgent && threadIdForAgent(currentAgent) === threadId) {
              graphHistoryRequestKeyByAgentRef.current.delete(agentId);
            }
          }
          if (initialRequest) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }
      }
    },
    [],
  );
  const invalidateGraph = useCallback((threadId: string) => {
    threadGraphRequestTrackerRef.current.begin(threadId);
    setThreadGraphs((current) => current.filter((graph) => graph.threadId !== threadId));
  }, []);
  const hydrateAgentHistory = useCallback(
    async (agent: AgentInfo) => {
      const threadId = threadIdForAgent(agent);
      const requestKey = agentHistoryRequestKey(agent);
      const needsGraph = graphHistoryRequestKeyByAgentRef.current.get(agent.id) !== requestKey;
      const requests = [
        transcripts
          .hydrate(agent.id, requestKey, () => listTurns(agent.id))
          .catch((err) => {
            setError(err instanceof Error ? err.message : String(err));
          }),
      ];
      if (needsGraph) {
        if (graphHistoryRequestKeyByAgentRef.current.has(agent.id)) invalidateGraph(threadId);
        graphHistoryRequestKeyByAgentRef.current.set(agent.id, requestKey);
        requests.push(fetchRetainedThreadGraph(threadId, { agentId: agent.id, requestKey }));
      }
      await Promise.all(requests);
    },
    [fetchRetainedThreadGraph, invalidateGraph, transcripts],
  );
  const retainedGraphHistoryAgentIds = useMemo(
    () => new Set(historyTargetAgents.map((agent) => agent.id)),
    [historyTargetAgents],
  );
  const visibleHistory = useMemo(
    () => transcripts.select(retainedGraphHistoryAgentIds),
    [transcripts, retainedGraphHistoryAgentIds],
  );
  const turnsByAgent = useSyncExternalStore(visibleHistory.subscribe, visibleHistory.getSnapshot);
  const agentTurnInfoById = useAgentTurnInfo(historyTargetAgents, threadGraphs, turnsByAgent);
  const retainedGraphHistoryThreadIds = useMemo(
    () => new Set(historyTargetAgents.map((agent) => threadIdForAgent(agent))),
    [historyTargetAgents],
  );
  retainedGraphHistoryAgentIdsRef.current = retainedGraphHistoryAgentIds;
  retainedGraphHistoryThreadIdsRef.current = retainedGraphHistoryThreadIds;
  const flushDirtyThreadGraphs = useCallback(() => {
    threadGraphRefreshTimerRef.current = null;
    const dirtyAgentIds = [...dirtyThreadGraphAgentIdsRef.current];
    dirtyThreadGraphAgentIdsRef.current.clear();
    const threadIds = uniqueResolvedThreadIds(dirtyAgentIds, (agentId) => {
      if (!retainedGraphHistoryAgentIdsRef.current.has(agentId)) {
        return null;
      }
      const agent = agentsRef.current.find((candidate) => candidate.id === agentId);
      return agent ? threadIdForAgent(agent) : null;
    });
    for (const threadId of threadIds) {
      void fetchRetainedThreadGraph(threadId);
    }
  }, [fetchRetainedThreadGraph]);
  const scheduleAgentThreadGraphRefresh = useCallback(
    (agentId: string) => {
      if (!retainedGraphHistoryAgentIdsRef.current.has(agentId)) {
        return;
      }
      dirtyThreadGraphAgentIdsRef.current.add(agentId);
      if (threadGraphRefreshTimerRef.current === null) {
        threadGraphRefreshTimerRef.current = window.setTimeout(
          flushDirtyThreadGraphs,
          THREAD_GRAPH_REFRESH_DEBOUNCE_MS,
        );
      }
    },
    [flushDirtyThreadGraphs],
  );
  useEffect(
    () => () => {
      if (threadGraphRefreshTimerRef.current !== null) {
        window.clearTimeout(threadGraphRefreshTimerRef.current);
        threadGraphRefreshTimerRef.current = null;
      }
    },
    [],
  );
  useEffect(() => {
    transcripts.retain(retainedGraphHistoryAgentIds);
    threadGraphRequestTrackerRef.current.retain(retainedGraphHistoryThreadIds);
    setThreadGraphs((current) => {
      const retained = current.filter((graph) => retainedGraphHistoryThreadIds.has(graph.threadId));
      return retained.length === current.length ? current : retained;
    });
    for (const agentId of graphHistoryRequestKeyByAgentRef.current.keys()) {
      if (!retainedGraphHistoryAgentIds.has(agentId)) {
        graphHistoryRequestKeyByAgentRef.current.delete(agentId);
      }
    }
    for (const agentId of dirtyThreadGraphAgentIdsRef.current) {
      if (!retainedGraphHistoryAgentIds.has(agentId)) {
        dirtyThreadGraphAgentIdsRef.current.delete(agentId);
      }
    }
    for (const agent of historyTargetAgents) {
      void hydrateAgentHistory(agent);
    }
  }, [
    historyTargetAgents,
    hydrateAgentHistory,
    retainedGraphHistoryAgentIds,
    retainedGraphHistoryThreadIds,
    transcripts,
  ]);

  const retainsAgent = useCallback(
    (id: string) => retainedGraphHistoryAgentIdsRef.current.has(id),
    [],
  );
  const onTranscriptReplaced = useCallback(
    (id: string) => {
      const agent = agentsRef.current.find((agent) => agent.id === id);
      if (agent) invalidateGraph(threadIdForAgent(agent));
    },
    [agentsRef, invalidateGraph],
  );

  return {
    transcripts,
    turnsByAgent,
    agentTurnInfoById,
    retainedGraphHistoryThreadIds,
    retainsAgent,
    scheduleAgentThreadGraphRefresh,
    onTranscriptReplaced,
  };
}
