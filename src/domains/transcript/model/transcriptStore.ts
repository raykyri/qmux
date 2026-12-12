import type { AgentInfo, ThreadGraph, Turn, TurnNode } from "../../../types";
import {
  branchPositions,
  appendBranchTurns,
  focusedBranchTurns,
  resolveFocusedBranchId,
} from "../../../lib/threadGraph";
import { samePayload } from "../../../lib/turnTimeline";
import { TURN_WINDOW_LIMIT, TurnHistory } from "./turnHistory";

interface Branch {
  graph: ThreadGraph;
  turns: Turn[];
  branchId: string;
}

// Positional IDs can be reused. As in TurnHistory, the latest occurrence
// owns the tail position.
function appendSuffix(prefix: Turn[], suffix: Turn[]) {
  if (!suffix.length) return prefix;
  const reused = new Set(suffix.map((turn) => turn.id));
  return prefix.filter((turn) => !reused.has(turn.id)).concat(suffix);
}

export function overlayReset(replacement: Turn[], live: Turn[]) {
  const tail = replacement[replacement.length - 1].id;
  const last = live.findIndex((turn) => turn.id === tail);
  return appendSuffix(replacement, live.slice(last + 1));
}

// Check the full source sequence, including the part outside the live window.
// A reset has no graph-only participant metadata, and null/absent fields are
// equivalent on the wire. A missing suffix is safe to overlay.
function extendsHistory(previous: Turn[], replacement: Turn[]) {
  return (
    previous.length <= replacement.length &&
    previous.every((a, i) => {
      const b = replacement[i];
      return (
        a === b ||
        (a.id === b.id &&
          a.role === b.role &&
          a.sourceIndex === b.sourceIndex &&
          (a.timestamp ?? null) === (b.timestamp ?? null) &&
          (a.nativeId ?? null) === (b.nativeId ?? null) &&
          (a.parentNativeId ?? null) === (b.parentNativeId ?? null) &&
          (a.nativeMessageId ?? null) === (b.nativeMessageId ?? null) &&
          (a.status ?? null) === (b.status ?? null) &&
          (a.statusReason ?? null) === (b.statusReason ?? null) &&
          (a.contextStatus ?? null) === (b.contextStatus ?? null) &&
          samePayload(a.blocks, b.blocks))
      );
    })
  );
}

export interface AgentSnapshot {
  historyPending: boolean;
  live?: Turn[];
  branch?: Branch;
  replacement?: Turn[];
}

type Listener = () => void;

export class TranscriptStore {
  // Missing means a cold read is pending. Null means the local window is
  // authoritative (a reset arrived or the thread has no stored graph).
  private branches = new Map<string, Branch | null>();
  // A reset already carries the complete parsed window. Use it as the
  // temporary display source until the corresponding graph read completes.
  private replacements = new Map<string, Turn[]>();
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

  installGraph(agent: AgentInfo, graph?: ThreadGraph, appended?: TurnNode[]) {
    const id = agent.id;
    this.history(id);
    const prior = this.branches.get(id);
    if (graph) {
      const branchId = resolveFocusedBranchId(graph, agent);
      if (prior?.graph === graph && prior.branchId === branchId) return;
      const turns =
        appended && prior?.branchId === branchId
          ? appendBranchTurns(graph, agent, prior.turns, appended)
          : focusedBranchTurns(graph, agent);
      this.branches.set(id, { graph, turns, branchId });
      this.replacements.delete(id);
    } else {
      if (prior === null) return;
      this.branches.set(id, null);
    }
    this.notify(id);
  }

  observe(id: string) {
    const view = this.select(new Set([id]));
    const read = (): AgentSnapshot => {
      const history = this.histories.get(id);
      const branch = this.branches.get(id);
      return {
        historyPending: branch === undefined || (branch === null && !!history?.hydrating),
        live: history?.turns,
        branch: branch ?? undefined,
        replacement: this.replacements.get(id),
      };
    };
    let snapshot = read();
    return {
      subscribe: view.subscribe,
      getSnapshot: () => {
        const next = read();
        if (
          next.historyPending !== snapshot.historyPending ||
          next.live !== snapshot.live ||
          next.branch !== snapshot.branch ||
          next.replacement !== snapshot.replacement
        )
          snapshot = next;
        return snapshot;
      },
    };
  }

  // Workspace indicators watch only the retained windows. A batch touching
  // several agents wakes each subscriber once.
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
      return (snapshot = next);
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
    try {
      run();
    } finally {
      this.batching = false;
      this.flush();
    }
  }

  private flush() {
    const notify = new Set<Listener>();
    for (const id of this.dirty) this.listeners.get(id)?.forEach((fn) => notify.add(fn));
    this.dirty.clear();
    notify.forEach((fn) => fn());
  }

  private notify(id: string) {
    this.dirty.add(id);
    if (!this.batching) this.flush();
  }

  append(turn: Turn) {
    const h = this.history(turn.agentId);
    const prior = h.turns;
    h.append(turn);
    if (prior === h.turns) return false;
    const full = this.replacements.get(turn.agentId);
    const branch = this.branches.get(turn.agentId);
    const node = branch?.graph.nodes[turn.id];
    // A graph response can beat delivery of its corresponding event. An
    // identical already-materialized append must not discard that graph.
    const index =
      branch && node?.kind === "turn" ? branchPositions(branch.turns).get(turn.id) : undefined;
    const alreadyPresent = index !== undefined && branch?.turns[index];
    const reused = alreadyPresent
      ? !extendsHistory([alreadyPresent], [turn])
      : prior.some((existing) => existing.id === turn.id) || Boolean(node);
    if (full) {
      const tail = full[full.length - 1].id;
      if (turn.id === tail) {
        const last = prior.findIndex((row) => row.id === tail);
        this.replacements.set(turn.agentId, appendSuffix(full, [...prior.slice(last + 1), turn]));
      } else if (!h.turns.some((row) => row.id === tail)) {
        // A burst filled the window before the graph caught up. Roll the
        // bridge forward once per window instead of copying it per event.
        this.replacements.set(turn.agentId, appendSuffix(full, h.turns));
      }
    }
    this.notify(turn.agentId);
    return reused;
  }

  reset(id: string, turns: Turn[], graphExpected = true) {
    const h = this.history(id);
    const before = h.turns;
    const replacement = turns.filter((turn) => turn.agentId === id);
    const branch = this.branches.get(id);
    const pending = this.replacements.get(id);
    const baseline =
      pending ??
      (branch
        ? branch.turns.filter(
            (turn) =>
              turn.agentId === id && branch.graph.nodes[turn.id]?.branchId === branch.branchId,
          )
        : before);
    const changed = !replacement.length || !extendsHistory(baseline, replacement);
    const wasPending = branch === undefined || (branch === null && h.hydrating);
    h.reset(replacement);
    if (!branch || changed) this.branches.set(id, null);
    // Even a valid prefix can end before the first row of the live window.
    // Keep the parsed sequence until the graph absorbs the entire suffix.
    const needsBridge =
      !branch || changed || pending !== undefined || replacement.length > baseline.length;
    if (graphExpected && needsBridge && replacement.length > TURN_WINDOW_LIMIT) {
      if (!pending || changed || replacement.length !== pending.length) {
        this.replacements.set(id, replacement);
      }
    } else {
      this.replacements.delete(id);
    }
    if (before !== h.turns || changed || wasPending || this.replacements.get(id) !== pending) {
      this.notify(id);
    }
    return changed;
  }

  async hydrate(id: string, key: string, read: () => Promise<Turn[]>) {
    const h = this.history(id);
    const before = h.turns;
    const request = h.begin(key);
    if (!request) return;
    if (before !== h.turns) {
      this.branches.delete(id);
      this.replacements.delete(id);
      this.notify(id);
    }
    try {
      const turns = await read();
      if (this.histories.get(id) !== h) return;
      const prior = h.turns;
      h.hydrate(request, turns);
      if (prior !== h.turns || this.branches.get(id) === null) this.notify(id);
    } catch (error) {
      if (this.histories.get(id) === h && h.fail(request)) {
        if (this.branches.get(id) === null) this.notify(id);
        throw error;
      }
    }
  }

  retain(ids: ReadonlySet<string>) {
    this.batch(() => {
      for (const id of this.histories.keys()) {
        if (ids.has(id)) continue;
        this.histories.delete(id);
        this.branches.delete(id);
        this.replacements.delete(id);
        this.dirty.add(id);
      }
    });
  }
}
