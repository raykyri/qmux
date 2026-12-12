import type { ThreadGraph, TurnNode } from "../types";

export type GraphUpdate =
  | { kind: "unchanged" }
  | { kind: "snapshot"; revision: number | null; graph: ThreadGraph }
  | { kind: "append"; revision: number; nodes: TurnNode[] };

type ReadGraph = (thread: string, since: number | null) => Promise<GraphUpdate | null>;
type Publish = (thread: string, graph?: ThreadGraph, appended?: TurnNode[]) => void;

// The Rust append journal contains only consecutive allocations whose sole
// structural effect is moving their own branch head. Snapshots cover all else.
export function extendGraph(graph: ThreadGraph, additions: TurnNode[]) {
  const nodes = { ...graph.nodes };
  const branches = { ...graph.branches };
  let order = graph.nextCreatedOrder;
  for (const node of additions) {
    const branch = branches[node.branchId];
    if (
      !branch ||
      node.threadId !== graph.threadId ||
      node.createdOrder !== order++ ||
      Object.prototype.hasOwnProperty.call(nodes, node.id)
    ) {
      throw new Error("Graph append does not match its snapshot");
    }
    Object.defineProperty(nodes, node.id, { value: node, enumerable: true });
    branches[node.branchId] = { ...branch, headTurnIds: [node.id] };
  }
  return { ...graph, nodes, branches, nextCreatedOrder: order };
}

interface Entry {
  // Undefined while loading, null when the backend has no graph.
  graph?: ThreadGraph | null;
  revision: number | null;
  generation: number;
  pending: boolean;
  dirty: boolean;
  failures: number;
  timer?: ReturnType<typeof setTimeout>;
}

// One read per thread, even across a rebind. A dirty mark during a read
// requests one trailing read without starving the response already in flight.
export class ThreadGraphRefresh {
  private entries = new Map<string, Entry>();
  private reading = new Set<string>();

  constructor(
    private read: ReadGraph,
    private publish: Publish,
    private error: (message: string) => void,
  ) {}

  retain(ids: ReadonlySet<string>) {
    for (const [id, entry] of this.entries) {
      if (ids.has(id)) continue;
      clearTimeout(entry.timer);
      this.entries.delete(id);
    }
  }

  load(id: string) {
    const entry = this.entries.get(id);
    if (entry) {
      if (entry.graph !== undefined) this.publish(id, entry.graph ?? undefined);
      return;
    }
    const fresh: Entry = {
      revision: null,
      generation: 0,
      pending: false,
      dirty: false,
      failures: 0,
    };
    this.entries.set(id, fresh);
    if (!this.reading.has(id)) void this.fetch(id, fresh);
    else fresh.pending = true; // Reopened while a retired read is settling.
  }

  // Every reset supersedes reads started before it. A valid cached prefix
  // can stay on screen even when the reset rewrites its uncommitted suffix.
  invalidate(id: string, discardGraph = true) {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.generation++;
    if (discardGraph) {
      entry.graph = undefined;
      entry.revision = null;
      this.publish(id);
    }
    this.schedule(id, discardGraph ? 0 : 300);
  }

  schedule(id: string, delay = 300) {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (entry.pending) {
      entry.dirty = true;
      return;
    }
    if (entry.timer !== undefined && delay > 0) return;
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      entry.timer = undefined;
      void this.fetch(id, entry);
    }, delay);
  }

  private async fetch(id: string, entry: Entry) {
    const generation = entry.generation;
    this.reading.add(id);
    entry.pending = true;
    try {
      const update = await this.read(id, entry.revision);
      if (this.entries.get(id) !== entry || entry.generation !== generation) return;
      if (update?.kind !== "unchanged") {
        if (update?.kind === "append") {
          if (!entry.graph) throw new Error("Missing graph snapshot");
          entry.graph = extendGraph(entry.graph, update.nodes);
        } else {
          entry.graph = update?.graph ?? null;
        }
        entry.revision = update?.revision ?? null;
        this.publish(id, entry.graph ?? undefined, update?.kind === "append" ? update.nodes : undefined);
      }
      entry.failures = 0;
    } catch (err) {
      if (this.entries.get(id) !== entry || entry.generation !== generation) return;
      // A failed delta must recover with a snapshot, even if the stream stops.
      entry.revision = null;
      if (++entry.failures <= 3) entry.dirty = true;
      else {
        // Let a cold pane finish restoring against the fallback window.
        if (entry.graph === undefined) {
          entry.graph = null;
          this.publish(id);
        }
        this.error(String(err));
      }
    } finally {
      entry.pending = false;
      this.reading.delete(id);
      const current = this.entries.get(id);
      if (current && current !== entry) {
        current.dirty = false;
        void this.fetch(id, current);
      } else if (current && entry.dirty) {
        entry.dirty = false;
        this.schedule(
          id,
          entry.generation !== generation ? 0 : 300 * 2 ** Math.min(entry.failures, 3),
        );
      }
    }
  }
}
