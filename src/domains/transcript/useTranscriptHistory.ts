import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { getThreadGraph, listTurns } from "../../lib/api";
import { threadIdForAgent } from "../../lib/threadGraph";
import { ThreadGraphRefresh } from "../../lib/threadGraphRefresh";
import type { AgentInfo } from "../../types";
import { TranscriptStore } from "./model/transcriptStore";

function binding(agent: AgentInfo) {
  return [
    threadIdForAgent(agent),
    agent.branchId,
    agent.sessionId,
    agent.transcriptPath,
    agent.adapter,
  ].join("\0");
}

// Own the lifetimes of visible sources here. Only their individual surfaces
// subscribe to the actual snapshots.
export function useTranscriptHistory(agents: AgentInfo[], setError: (error: string) => void) {
  const [transcripts] = useState(() => new TranscriptStore());
  const retained = useRef(new Map<string, AgentInfo>());
  const [graphs] = useState(
    () =>
      new ThreadGraphRefresh(
        getThreadGraph,
        (threadId, graph, appended) => {
          transcripts.batch(() => {
            for (const agent of retained.current.values()) {
              if (threadIdForAgent(agent) === threadId)
                transcripts.installGraph(agent, graph, appended);
            }
          });
        },
        setError,
      ),
  );
  const retainedGraphHistoryThreadIds = useMemo(
    () => new Set(agents.map(threadIdForAgent)),
    [agents],
  );
  const visibleHistory = useMemo(
    () => transcripts.select(new Set(agents.map((agent) => agent.id))),
    [agents, transcripts],
  );

  useLayoutEffect(() => {
    const previous = retained.current;
    retained.current = new Map(agents.map((agent) => [agent.id, agent]));
    graphs.retain(retainedGraphHistoryThreadIds);
    transcripts.retain(new Set(retained.current.keys()));
    const load = new Set<string>();
    for (const agent of agents) {
      const prior = previous.get(agent.id);
      const key = binding(agent);
      const threadId = threadIdForAgent(agent);
      if (!prior || binding(prior) !== key) {
        if (prior && threadIdForAgent(prior) === threadId) graphs.invalidate(threadId);
        load.add(threadId);
      }
      void transcripts
        .hydrate(agent.id, key, () => listTurns(agent.id))
        .catch((err) => setError(String(err)));
    }
    load.forEach((id) => graphs.load(id));
  }, [agents, graphs, retainedGraphHistoryThreadIds, setError, transcripts]);

  useEffect(
    () => () => {
      retained.current.clear();
      graphs.retain(new Set());
      transcripts.retain(new Set());
    },
    [graphs, transcripts],
  );

  const retainsAgent = useCallback((id: string) => retained.current.has(id), []);
  const onTranscriptReplaced = useCallback(
    (id: string, discardGraph: boolean) => {
      const agent = retained.current.get(id);
      if (agent) graphs.invalidate(threadIdForAgent(agent), discardGraph);
    },
    [graphs],
  );
  const scheduleAgentThreadGraphRefresh = useCallback(
    (id: string) => {
      const agent = retained.current.get(id);
      if (agent) graphs.schedule(threadIdForAgent(agent));
    },
    [graphs],
  );

  return {
    transcripts,
    visibleHistory,
    retainedGraphHistoryThreadIds,
    retainsAgent,
    scheduleAgentThreadGraphRefresh,
    onTranscriptReplaced,
  };
}
