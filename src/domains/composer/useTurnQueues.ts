import { useCallback, useRef, useState } from "react";
import { queueWaitsOnOtherAgent } from "../../lib/composerActions";
import { listAgentTurnQueue, moveQueuedAgentTurn, removeQueuedAgentTurn } from "../../lib/api";
import type { AgentInfo, QueuedTurn } from "../../types";

type TurnQueuesOptions = {
  setError: (error: string | null) => void;
};

export function useTurnQueues({
  setError,
}: TurnQueuesOptions) {
  const queuedTurnsByAgentRef = useRef<Record<string, QueuedTurn[]>>({});

  // Per-agent queue scroll positions, so switching tabs (even through a shell pane,
  // which unmounts the composer) restores where each queue was left. Ephemeral: a ref
  // so scroll updates never re-render, and the whole thing is dropped on app restart.
  const queueScrollByAgentRef = useRef<Record<string, number>>({});

  // Per-agent write generation for the queued-turns list. Bumped on every write (a
  // refresh starting, or a direct/event-driven update) so an in-flight refresh whose
  // generation was superseded drops its stale response instead of clobbering newer
  // state. Mirrors the pane/group reorder seq guards.
  const agentTurnQueueSeqRef = useRef<Record<string, number>>({});

  const [queuedTurnsByAgent, setQueuedTurnsByAgentState] = useState<Record<string, QueuedTurn[]>>({});

  // The agent whose split cell a queued-card drag is currently hovering, so that
  // cell can render as the drop target while dragging a card between splits.
  const [queueDropTargetAgentId, setQueueDropTargetAgentId] = useState<string | null>(null);

  const [queueSplitByAgent, setQueueSplitByAgent] = useState<Record<string, boolean>>({});
  const [queueSplitHeightByAgent, setQueueSplitHeightByAgent] = useState<Record<string, number>>(
    {},
  );

  function queuedTurnsForAgent(agent: AgentInfo | undefined): QueuedTurn[] {
    return agent ? (queuedTurnsByAgent[agent.id] ?? []) : [];
  }

  function paneWaitsOnOtherPane(agent: AgentInfo | undefined): boolean {
    return agent ? queueWaitsOnOtherAgent(agent.id, queuedTurnsForAgent(agent)) : false;
  }


  function setQueueSplitHeightForAgent(agentId: string, height: number) {
    setQueueSplitHeightByAgent((current) => ({ ...current, [agentId]: height }));
  }

  const getQueueScroll = useCallback(
    (agentId: string) => queueScrollByAgentRef.current[agentId],
    [],
  );
  const saveQueueScroll = useCallback((agentId: string, scrollTop: number) => {
    queueScrollByAgentRef.current[agentId] = scrollTop;
  }, []);


  function hydrateQueues(snapshot: Record<string, QueuedTurn[]>) {
    const nextQueues = { ...snapshot, ...queuedTurnsByAgentRef.current };
    queuedTurnsByAgentRef.current = nextQueues;
    setQueuedTurnsByAgentState(nextQueues);
  }

  function setAgentQueuedTurns(agentId: string, queuedTurns: QueuedTurn[]) {
    // Any write advances the agent's queue generation so a slower in-flight
    // refreshAgentTurnQueue() sees it was superseded and drops its stale list.
    agentTurnQueueSeqRef.current[agentId] = (agentTurnQueueSeqRef.current[agentId] ?? 0) + 1;
    const previousQueues = queuedTurnsByAgentRef.current;
    const nextQueues = {
      ...previousQueues,
      [agentId]: queuedTurns,
    };
    queuedTurnsByAgentRef.current = nextQueues;
    setQueuedTurnsByAgentState(nextQueues);
  }

  async function refreshAgentTurnQueue(agentId: string) {
    const requestSeq = (agentTurnQueueSeqRef.current[agentId] ?? 0) + 1;
    agentTurnQueueSeqRef.current[agentId] = requestSeq;
    const queuedTurns = await listAgentTurnQueue(agentId);
    // A newer write (another refresh, or an event-driven queue update) landed while we
    // awaited, so our list is stale — drop it rather than overwrite fresher state.
    if (agentTurnQueueSeqRef.current[agentId] !== requestSeq) {
      return;
    }
    setAgentQueuedTurns(agentId, queuedTurns);
  }


  async function discardRecoveredQueuedTurn(
    agentId: string,
    index: number,
    turn: string,
    expectedId?: string,
  ) {
    setError(null);
    try {
      const result = await removeQueuedAgentTurn(agentId, index, turn, expectedId);
      setAgentQueuedTurns(agentId, result.queuedTurns);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  // Moves one queued turn from an agent's queue to another agent. Used both by the
  // recovered-queue panel and by dragging a queued card onto another split's cell.
  async function moveQueuedTurnToAgent(
    agentId: string,
    targetAgentId: string | null | undefined,
    index: number,
    turn: string,
    expectedId?: string,
  ) {
    if (!targetAgentId || targetAgentId === agentId) {
      return;
    }

    setError(null);
    try {
      // One atomic backend call removes from the source and hands the turn to the
      // target (rolling back on failure), so the turn can't end up in both queues.
      const result = await moveQueuedAgentTurn(agentId, targetAgentId, index, turn, expectedId);
      setAgentQueuedTurns(agentId, result.sourceQueuedTurns);
      setAgentQueuedTurns(targetAgentId, result.targetQueuedTurns);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }



  function retainQueues(ids: ReadonlySet<string>) {
    for (const id of Object.keys(queuedTurnsByAgentRef.current)) {
      if (!ids.has(id)) delete queuedTurnsByAgentRef.current[id];
    }
    for (const id of Object.keys(queueScrollByAgentRef.current)) {
      if (!ids.has(id)) delete queueScrollByAgentRef.current[id];
    }
  }

  function queuedCount(agentId: string) {
    return queuedTurnsByAgentRef.current[agentId]?.length ?? 0;
  }

  function toggleQueueSplit(agentId: string) {
    setQueueSplitByAgent((current) => ({
      ...current,
      [agentId]: !(current[agentId] ?? false),
    }));
  }

  return {
    queuedTurnsByAgent, queueDropTargetAgentId, setQueueDropTargetAgentId, queueSplitByAgent,
    toggleQueueSplit, queueSplitHeightByAgent, queuedTurnsForAgent, paneWaitsOnOtherPane,
    setQueueSplitHeightForAgent, getQueueScroll, saveQueueScroll, hydrateQueues, retainQueues,
    queuedCount, setAgentQueuedTurns, refreshAgentTurnQueue, discardRecoveredQueuedTurn,
    moveQueuedTurnToAgent,
  };
}
