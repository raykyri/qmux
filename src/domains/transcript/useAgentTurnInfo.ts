import { useMemo, useRef } from "react";
import type { AgentInfo, ConversationHistoryRef, ThreadGraph, Turn } from "../../types";
import { getAgentUiAdapter } from "../../adapters";
import { formatTurnsTranscript } from "../../components/TurnOverlay";
import { formatPlainTextTranscript } from "../../lib/turnTimeline";
import {
  buildSingleAgentThreadGraph, focusedBranchTurns, pendingGraphOverlayTurns,
  overlayLiveTurnState, threadIdForAgent,
} from "../../lib/threadGraph";

const EMPTY: Turn[] = [];

export interface AgentTurnInfo {
  turns: Turn[];
  assistantLabel: string;
  // Formats transcript strings on first call and caches them. Only the copy
  // actions consume these, so eagerly formatting every agent's transcript on
  // every turn/status event was pure waste; use hasTranscript for emptiness.
  getTranscript: () => string;
  getPlainTextTranscript: () => string;
  hasTranscript: boolean;
  conversationHistory: ConversationHistoryRef | null;
}

export function useAgentTurnInfo(
  agents: AgentInfo[],
  threadGraphs: ThreadGraph[],
  turnsByAgent: ReadonlyMap<string, Turn[]>,
) {
  // Per-agent cache behind agentTurnInfoById. Rebuilding an agent's thread graph
  // and (worse) handing out a fresh `turns` array identity invalidates the
  // transcript timeline's memoization and re-parses all of its markdown — so an
  // event about agent A must not churn agent B's entry, and a status-only change
  // to A must not churn A's own turns. Entries are reused when the inputs that
  // actually feed the computation are unchanged: the per-agent turn list
  // (element-wise — turn objects are immutable once appended), the stored graph
  // object, and the agent fields the graph builders read.
  const turnInfoCacheRef = useRef(
    new Map<
      string,
      {
        agentKey: string;
        agentTurns: Turn[];
        storedGraph: ThreadGraph | undefined;
        // focusedBranchTurns(storedGraph) materializes a Turn object per node
        // and sorts the whole branch — O(full history). Cached per stored-graph
        // identity so a streaming append (which only changes agentTurns)
        // reuses the branch prefix and pays only for the pending suffix.
        // Undefined when the agent had no stored graph.
        storedBranchTurns: Turn[] | undefined;
        info: AgentTurnInfo;
      }
    >(),
  );
  return useMemo(() => {
    // The fields consulted by buildSingleAgentThreadGraph / focusedBranchTurns /
    // pendingGraphOverlayTurns / participantForTurn. Status flips and other
    // activity metadata deliberately don't invalidate.
    const agentCacheKey = (agent: AgentInfo) =>
      [
        agent.id,
        agent.adapter,
        agent.threadId ?? "",
        agent.branchId ?? "",
        agent.sessionId ?? "",
        agent.transcriptPath ?? "",
        agent.createdAt,
      ].join("\0");
    const threadGraphById = new Map(threadGraphs.map((graph) => [graph.threadId, graph]));
    const cache = turnInfoCacheRef.current;
    const liveAgentIds = new Set<string>();
    const result = new Map<string, AgentTurnInfo>();
    for (const agent of agents) {
      liveAgentIds.add(agent.id);
      const agentTurns = turnsByAgent.get(agent.id) ?? EMPTY;
      const agentKey = agentCacheKey(agent);
      // Same fallback the backend keys graph records by, so agents that never
      // got an explicit thread id still find their stored graph.
      const storedGraph = threadGraphById.get(threadIdForAgent(agent));
      const cached = cache.get(agent.id);
      if (
        cached &&
        cached.agentKey === agentKey &&
        cached.storedGraph === storedGraph &&
        cached.agentTurns === agentTurns
      ) {
        result.set(agent.id, cached.info);
        continue;
      }
      const adapter = getAgentUiAdapter(agent.adapter);
      const normalizedTurns = adapter.normalizeTurns?.(agentTurns) ?? agentTurns;
      // Prefer the stored graph whenever it can represent this history, even if
      // the newest turns haven't reached it yet (its refresh is debounced behind
      // the live stream): render the graph and overlay the pending suffix.
      // Falling back to the 200-capped turn list whenever the graph missed one
      // turn used to swap the whole visible history (full → capped → full) on
      // every append of a long transcript.
      let storedBranchTurns: Turn[] | undefined;
      let pendingTurns: Turn[] | null = null;
      if (storedGraph) {
        storedBranchTurns =
          cached && cached.agentKey === agentKey && cached.storedGraph === storedGraph
            ? cached.storedBranchTurns
            : undefined;
        storedBranchTurns ??= focusedBranchTurns(storedGraph, agent);
        pendingTurns = pendingGraphOverlayTurns(
          storedGraph,
          agent,
          storedBranchTurns,
          normalizedTurns,
        );
      }
      const usesStoredGraph = Boolean(storedGraph && pendingTurns !== null);
      const branchTurnsBase =
        usesStoredGraph && storedBranchTurns
          ? storedBranchTurns
          : focusedBranchTurns(buildSingleAgentThreadGraph(agent, normalizedTurns), agent);
      const branchTurns = usesStoredGraph
        ? overlayLiveTurnState(branchTurnsBase, normalizedTurns)
        : branchTurnsBase;
      const graphTurns =
        pendingTurns && pendingTurns.length > 0 ? [...branchTurns, ...pendingTurns] : branchTurns;
      // Stored graphs can predate an adapter's presentation normalization and
      // therefore still contain native metadata turns (Claude queue operations in
      // particular). Normalize once more at the final UI boundary so the timeline
      // and copied transcript agree regardless of which graph source won above.
      const visibleTurns = adapter.normalizeTurns?.(graphTurns) ?? graphTurns;
      const assistantLabel = adapter.label;
      // Every turn formats at least its role label, so emptiness is just "no
      // turns" — the full string is only ever built for the copy actions.
      let transcript: string | null = null;
      let plainTextTranscript: string | null = null;
      const info: AgentTurnInfo = {
        turns: visibleTurns,
        assistantLabel,
        getTranscript: () =>
          (transcript ??= formatTurnsTranscript(visibleTurns, assistantLabel)),
        getPlainTextTranscript: () =>
          (plainTextTranscript ??= formatPlainTextTranscript(visibleTurns, assistantLabel)),
        hasTranscript: visibleTurns.length > 0,
        conversationHistory: storedGraph?.conversationHistory ?? null,
      };
      cache.set(agent.id, { agentKey, agentTurns, storedGraph, storedBranchTurns, info });
      result.set(agent.id, info);
    }
    for (const agentId of cache.keys()) {
      if (!liveAgentIds.has(agentId)) {
        cache.delete(agentId);
      }
    }
    return result;
  }, [agents, threadGraphs, turnsByAgent]);
}
