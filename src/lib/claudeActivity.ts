import type { QmuxEvent } from "../types";

/** An agent snapshot and a foreground transition may arrive independently.
 * Workspace events carry a snapshot but cannot start or stop the indicator. */
export function createClaudeActivityTracker() {
  const latest = new Map<string, { snapshot: number; indicator: number; quiet: boolean }>();
  return {
    accept(event: QmuxEvent) {
      const { agentId, payload } = event;
      const revision = payload.claudeRevision;
      const lifecycle = event.type !== "agent.workspace_changed";
      if (!agentId || typeof revision !== "number") {
        return { snapshot: true, indicator: lifecycle };
      }
      const last = latest.get(agentId) ?? { snapshot: 0, indicator: 0, quiet: false };
      const snapshot = revision > last.snapshot;
      const indicator = lifecycle && revision > last.indicator;
      if (snapshot) last.snapshot = revision;
      if (indicator) {
        last.indicator = revision;
        last.quiet = payload.claudeQuiet === true;
      }
      latest.set(agentId, last);
      return { snapshot, indicator };
    },
    quiet(agentId: string) {
      return latest.get(agentId)?.quiet === true;
    },
  };
}
