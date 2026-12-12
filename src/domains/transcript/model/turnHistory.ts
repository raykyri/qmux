import type { Turn } from "../../../types";
import { reconcileReplacedTurns } from "../../../lib/appHelpers";

// Match the backend fallback window. Full history lives in the thread graph.
export const TURN_WINDOW_LIMIT = 200;

function append(current: Turn[], turn: Turn): Turn[] {
  const i = current.findIndex((existing) => existing.id === turn.id);
  if (i >= 0 && JSON.stringify(current[i]) === JSON.stringify(turn)) return current;
  const retained = i >= 0 ? current.filter((_, index) => index !== i) : current;
  return [...retained.slice(1 - TURN_WINDOW_LIMIT), turn];
}

interface Hydration {
  generation: number;
  arrivals: Turn[];
}

/** One retained agent. A reset supersedes even an in-flight read of the same path. */
export class TurnHistory {
  private generation = 0;
  private pending?: Hydration;
  private key?: string;
  private retry = false;
  // A reset includes the full parsed window. Preserve just its extent when
  // retaining the tail, so a trimmed prefix cannot masquerade as a duplicate.
  private extent?: { firstId: string; count: number };
  turns: Turn[] = [];

  constructor(readonly agentId: string) {}

  begin(key: string) {
    if (this.key === key && !this.retry) return;
    if (this.key !== undefined && this.key !== key) {
      this.turns = [];
      this.extent = undefined;
    }
    this.retry = false;
    this.key = key;
    this.pending = { generation: ++this.generation, arrivals: [] };
    return this.pending;
  }

  fail(request: Hydration) {
    if (this.pending !== request) return false;
    this.pending = undefined;
    this.retry = true;
    return true;
  }

  hydrate(request: Hydration, snapshot: Turn[]) {
    if (this.pending !== request || this.generation !== request.generation) return;
    this.pending = undefined;
    // Replay only events received during this read. Pre-existing IDs absent
    // from the snapshot may belong to a previous binding.
    this.replace(request.arrivals.reduce(append, snapshot.slice(-TURN_WINDOW_LIMIT)));
  }

  reset(turns: Turn[]) {
    this.generation++;
    this.pending = undefined;
    const firstId = turns[0]?.id;
    const prior = this.extent;
    this.extent = firstId ? { firstId, count: turns.length } : undefined;
    this.replace(turns.slice(-TURN_WINDOW_LIMIT));
    return (
      turns.length >= TURN_WINDOW_LIMIT &&
      (!prior || firstId !== prior.firstId || turns.length < prior.count)
    );
  }

  private replace(turns: Turn[]) {
    this.turns = reconcileReplacedTurns(this.turns, this.agentId, turns);
  }

  append(turn: Turn) {
    if (this.pending) this.pending.arrivals = append(this.pending.arrivals, turn);
    const next = append(this.turns, turn);
    if (this.extent && this.turns !== next && !this.turns.some((row) => row.id === turn.id)) {
      this.extent.count++;
    }
    this.turns = next;
  }
}
