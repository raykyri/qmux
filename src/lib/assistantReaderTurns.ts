import { isTurn, reconcileReplacedTurns } from "./appHelpers";
import type { QmuxEvent, Turn } from "../types";

/** Matches the backend cap and the main window's turn buffer. */
export const MAX_ASSISTANT_READER_TURNS = 200;

export function assistantReaderTurnsForAgent(turns: readonly Turn[], agentId: string): Turn[] {
  return turns.filter((turn) => turn.agentId === agentId).slice(-MAX_ASSISTANT_READER_TURNS);
}

/**
 * Applies one live transcript event to the reader's own turn buffer. Events
 * for other agents are ignored. An unchanged buffer is returned by identity so
 * a busy stream does not re-render the response.
 */
export function applyAssistantReaderTurnEvent(
  current: Turn[],
  event: QmuxEvent,
  agentId: string,
): Turn[] {
  if (event.agentId !== agentId) {
    return current;
  }
  if (event.type === "turn.appended") {
    const turn = event.payload.turn;
    if (!isTurn(turn) || turn.agentId !== agentId) {
      return current;
    }
    const existingIndex = current.findIndex((existing) => existing.id === turn.id);
    if (existingIndex !== -1) {
      if (JSON.stringify(current[existingIndex]) === JSON.stringify(turn)) {
        return current;
      }
      return assistantReaderTurnsForAgent(
        [...current.filter((_, index) => index !== existingIndex), turn],
        agentId,
      );
    }
    return assistantReaderTurnsForAgent([...current, turn], agentId);
  }
  if (event.type === "turn.updated" && event.payload.reset === true) {
    const replacement = (Array.isArray(event.payload.turns) ? event.payload.turns.filter(isTurn) : [])
      .filter((turn) => turn.agentId === agentId)
      .slice(-MAX_ASSISTANT_READER_TURNS);
    const reconciled = reconcileReplacedTurns(current, agentId, replacement);
    if (reconciled === current) {
      return current;
    }
    const next = assistantReaderTurnsForAgent(reconciled, agentId);
    if (next.length === current.length && next.every((turn, index) => turn === current[index])) {
      return current;
    }
    return next;
  }
  return current;
}
