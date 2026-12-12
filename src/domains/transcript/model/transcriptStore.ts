import type { Turn } from "../../../types";
import { TurnHistory } from "./turnHistory";

type Listener = () => void;

export class TranscriptStore {
  private histories = new Map<string, TurnHistory>();
  private listeners = new Map<string, Set<Listener>>();
  private dirty = new Set<string>();
  private batching = false;

  private history(id: string) {
    let history = this.histories.get(id);
    if (!history) {
      history = new TurnHistory(id);
      this.histories.set(id, history);
    }
    return history;
  }

  // A split view subscribes to the union of its visible sessions. A batch
  // touching several of them still wakes that view just once.
  select(ids: ReadonlySet<string>) {
    let snapshot = new Map<string, Turn[]>();
    const getSnapshot = () => {
      let next = snapshot;
      for (const id of ids) {
        const turns = this.histories.get(id)?.turns;
        if (snapshot.get(id) === turns) continue;
        if (next === snapshot) next = new Map(snapshot);
        if (turns) next.set(id, turns);
        else next.delete(id);
      }
      return snapshot = next;
    };
    const subscribe = (listener: Listener) => {
      for (const id of ids) {
        if (!this.listeners.has(id)) this.listeners.set(id, new Set());
        this.listeners.get(id)!.add(listener);
      }
      return () => {
        for (const id of ids) {
          const group = this.listeners.get(id);
          group?.delete(listener);
          if (!group?.size) this.listeners.delete(id);
        }
      };
    };
    return { getSnapshot, subscribe };
  }

  batch(run: () => void) {
    if (this.batching) return run();
    this.batching = true;
    try { run(); } finally {
      this.batching = false;
      this.flush();
    }
  }

  private flush() {
    const notify = new Set<Listener>();
    for (const id of this.dirty) this.listeners.get(id)?.forEach(fn => notify.add(fn));
    this.dirty.clear();
    notify.forEach(fn => fn());
  }

  private change(history: TurnHistory, run: () => void) {
    const prior = history.turns;
    run();
    if (history.turns === prior) return;
    this.dirty.add(history.agentId);
    if (!this.batching) this.flush();
  }

  append(turn: Turn) {
    const h = this.history(turn.agentId);
    this.change(h, () => h.append(turn));
  }

  reset(id: string, turns: Turn[]) {
    const h = this.history(id);
    const before = h.turns;
    this.change(h, () => h.reset(turns.filter(turn => turn.agentId === id)));
    // A reset can remove turns or reuse positional IDs. Such a graph must
    // be retired, including outstanding reads. A pure append can overlay it.
    if (!h.turns.length) return true;
    if (before === h.turns) return false;
    const overlap = before.findIndex(turn => turn.id === h.turns[0].id);
    return overlap < 0 || before.slice(overlap).some((turn, i) => {
      const next = h.turns[i];
      return turn !== next && (turn.id !== next?.id || turn.role !== next.role ||
        JSON.stringify(turn.blocks) !== JSON.stringify(next.blocks));
    });
  }

  async hydrate(id: string, key: string, read: () => Promise<Turn[]>) {
    const h = this.history(id);
    const before = h.turns;
    const request = h.begin(key);
    if (!request) return;
    if (before !== h.turns) {
      this.dirty.add(id);
      if (!this.batching) this.flush();
    }
    try {
      const turns = await read();
      if (this.histories.get(id) === h) this.change(h, () => h.hydrate(request, turns));
    } catch (error) {
      if (this.histories.get(id) === h && h.fail(request)) throw error;
    }
  }

  retain(ids: ReadonlySet<string>) {
    this.batch(() => {
      for (const id of this.histories.keys()) {
        if (ids.has(id)) continue;
        this.histories.delete(id);
        this.dirty.add(id);
      }
    });
  }
}
