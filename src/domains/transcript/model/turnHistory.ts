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
  turns: Turn[] = [];

  constructor(readonly agentId: string) {}

  get hydrating() {
    return this.pending !== undefined;
  }

  begin(key: string) {
    if (this.key === key && !this.retry) return;
    if (this.key !== undefined && this.key !== key) {
      this.turns = [];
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
    this.replace(turns.slice(-TURN_WINDOW_LIMIT));
  }

  private replace(turns: Turn[]) {
    this.turns = reconcileReplacedTurns(this.turns, this.agentId, turns);
  }

  append(turn: Turn) {
    if (this.pending) this.pending.arrivals = append(this.pending.arrivals, turn);
    this.turns = append(this.turns, turn);
  }
}
