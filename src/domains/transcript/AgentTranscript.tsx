import { Profiler, useMemo, useSyncExternalStore, type ReactNode } from "react";
import type { AgentInfo, ConversationHistoryRef, Turn } from "../../types";
import { getAgentUiAdapter } from "../../adapters";
import { formatTurnsTranscript } from "./model/formatTranscript";
import { formatPlainTextTranscript } from "../../lib/turnTimeline";
import {
  branchPositions,
  buildSingleAgentThreadGraph,
  focusedBranchTurns,
  pendingGraphOverlayTurns,
  overlayLiveTurnState,
} from "../../lib/threadGraph";
import { overlayReset, type AgentSnapshot, type TranscriptStore } from "./model/transcriptStore";
import { paneCommit, profilePanes } from "../panes/panePerformance";

const EMPTY: Turn[] = [];

export interface AgentTurnInfo {
  turns: Turn[];
  historyPending: boolean;
  assistantLabel: string;
  getTranscript: () => string;
  getPlainTextTranscript: () => string;
  hasTranscript: boolean;
  conversationHistory: ConversationHistoryRef | null;
}

export function projectAgent(agent: AgentInfo | undefined, snapshot: AgentSnapshot): AgentTurnInfo {
  const adapter = getAgentUiAdapter(agent?.adapter);
  const { live = EMPTY, branch, replacement } = snapshot;
  // Stay on the bounded overlay path while it still reaches the graph.
  const overlaps = branch && live.length > 0 && branchPositions(branch.turns).has(live[0].id);
  const source = replacement && !overlaps ? overlayReset(replacement, live) : live;
  const normalized = adapter.normalizeTurns?.(source) ?? source;
  let turns = normalized;
  if (agent) {
    const pending =
      branch && pendingGraphOverlayTurns(branch.graph, agent, branch.turns, normalized);
    if (branch && pending) {
      const base = overlayLiveTurnState(branch.turns, normalized);
      turns = pending.length ? base.concat(pending) : base;
    } else {
      turns = focusedBranchTurns(buildSingleAgentThreadGraph(agent, normalized), agent);
    }
    // Older persisted branches may still contain adapter bookkeeping records.
    turns = adapter.normalizeTurns?.(turns) ?? turns;
  }
  let transcript: string | undefined;
  let plainText: string | undefined;
  return {
    turns,
    historyPending: Boolean(agent && snapshot.historyPending),
    assistantLabel: adapter.label,
    getTranscript: () => (transcript ??= formatTurnsTranscript(turns, adapter.label)),
    getPlainTextTranscript: () => (plainText ??= formatPlainTextTranscript(turns, adapter.label)),
    hasTranscript: turns.length > 0,
    conversationHistory: branch?.graph.conversationHistory ?? null,
  };
}

// Subscribe below App so a turn does not rebuild the workspace or neighboring panes.
export function AgentTranscript({
  agent,
  store,
  children,
}: {
  agent?: AgentInfo;
  store: TranscriptStore;
  children: (info: AgentTurnInfo) => ReactNode;
}) {
  const id = agent?.id ?? "";
  const view = useMemo(() => store.observe(id), [store, id]);
  const snapshot = useSyncExternalStore(view.subscribe, view.getSnapshot);
  const info = useMemo(
    () => projectAgent(agent, snapshot),
    [
      snapshot,
      id,
      agent?.adapter,
      agent?.branchId,
      agent?.sessionId,
      agent?.threadId,
      agent?.transcriptPath,
      agent?.createdAt,
    ],
  );
  const content = children(info);
  return profilePanes ? (
    <Profiler id={id} onRender={paneCommit}>
      {content}
    </Profiler>
  ) : (
    content
  );
}
