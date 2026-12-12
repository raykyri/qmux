import { ComposerDrafts } from "../../lib/composerDrafts";
import { reconcileStartupDrafts } from "../../lib/startupHydration";
import { useCallback, useRef, useState } from "react";
import { getAgentDraft, setAgentDraft as persistAgentDraft } from "../../lib/api";

// How long the composer can sit idle before its draft is flushed to disk. The
// in-memory copy updates on every keystroke (so tab switches never lose it); the
// disk write is debounced so a paused composer — and a restart — can recover it.
const DRAFT_FLUSH_DEBOUNCE_MS = 1000;

export function useComposerDrafts() {
  // Composer drafts live here keyed by agent so they survive tab switches; the
  // ref mirrors the state for synchronous reads from the debounced disk flush.
  const draftsByAgentRef = useRef<Record<string, string>>({});
  const [composerDrafts] = useState(() => new ComposerDrafts());
  const draftFlushTimersRef = useRef<Record<string, ReturnType<typeof setTimeout>>>({});

  const [draftsByAgent, setDraftsByAgentState] = useState<Record<string, string>>({});
  const startupDraftOverridesRef = useRef<Map<string, string> | null>(new Map());

  // Records a composer draft: the in-memory copy updates immediately so the text
  // is there when the user returns to the tab, while the disk write is debounced
  // (clearing flushes at once so a sent/emptied draft never lingers in state.json).
  function setAgentDraft(agentId: string, draft: string) {
    composerDrafts.set(agentId, draft);
    startupDraftOverridesRef.current?.set(agentId, draft);
    const nextDrafts = { ...draftsByAgentRef.current };
    if (draft) {
      nextDrafts[agentId] = draft;
    } else {
      delete nextDrafts[agentId];
    }
    draftsByAgentRef.current = nextDrafts;
    setDraftsByAgentState(nextDrafts);

    const timers = draftFlushTimersRef.current;
    const pending = timers[agentId];
    if (pending !== undefined) {
      clearTimeout(pending);
      delete timers[agentId];
    }
    if (!draft) {
      void persistAgentDraft(agentId, "").catch(() => undefined);
      return;
    }
    timers[agentId] = setTimeout(() => {
      delete timers[agentId];
      void persistAgentDraft(agentId, draftsByAgentRef.current[agentId] ?? "").catch(
        () => undefined,
      );
    }, DRAFT_FLUSH_DEBOUNCE_MS);
  }

  // Composer-local edit flushers, registered by each mounted NativeInput. The
  // composer holds keystrokes locally behind a short debounce, so a quit/close
  // flush must first pull those edits into draftsByAgentRef before writing to
  // disk — otherwise the last moments of typing are invisible to it.
  const composerDraftFlushersRef = useRef(new Set<() => void>());
  const registerComposerDraftFlusher = useCallback((flush: () => void) => {
    composerDraftFlushersRef.current.add(flush);
    return () => {
      composerDraftFlushersRef.current.delete(flush);
    };
  }, []);

  // Flushes every still-pending debounced draft right now (used when the window is
  // going away, so the last second of typing is not lost on a quick close).
  function flushPendingDrafts() {
    // Drain composer-local edits first; each flusher synchronously pushes into
    // draftsByAgentRef (and re-arms a disk timer that the loop below collects).
    for (const flush of composerDraftFlushersRef.current) {
      flush();
    }
    const timers = draftFlushTimersRef.current;
    for (const [agentId, timer] of Object.entries(timers)) {
      clearTimeout(timer);
      delete timers[agentId];
      void persistAgentDraft(agentId, draftsByAgentRef.current[agentId] ?? "").catch(
        () => undefined,
      );
    }
  }


  function hydrateDrafts(snapshot: Record<string, string>) {
    for (const flush of composerDraftFlushersRef.current) flush();
    const restoredDrafts = reconcileStartupDrafts(
      snapshot, draftsByAgentRef.current, startupDraftOverridesRef.current ?? new Map(),
    );
    startupDraftOverridesRef.current = null;
    for (const [id, text] of Object.entries(restoredDrafts)) composerDrafts.set(id, text);
    draftsByAgentRef.current = restoredDrafts;
    setDraftsByAgentState(restoredDrafts);
  }

  function restoreAgentDraft(agentId: string) {
    const draftBeforeRestore = composerDrafts.read(agentId).draft;
    void getAgentDraft(agentId)
      .then((draft) => {
        if (composerDrafts.read(agentId).draft !== draftBeforeRestore) return;
        startupDraftOverridesRef.current?.set(agentId, draft ?? "");
        const nextDrafts = { ...draftsByAgentRef.current };
        if (draft) {
          nextDrafts[agentId] = draft;
        } else {
          delete nextDrafts[agentId];
        }
        composerDrafts.set(agentId, draft ?? "");
        draftsByAgentRef.current = nextDrafts;
        setDraftsByAgentState(nextDrafts);
      })
      .catch(() => undefined);
  }

  function retainDrafts(ids: Set<string>) {
    composerDrafts.retain(ids);
    for (const id of Object.keys(draftsByAgentRef.current)) {
      if (!ids.has(id)) delete draftsByAgentRef.current[id];
    }
  }

  return {
    draftsByAgent, composerDrafts, setAgentDraft, registerComposerDraftFlusher,
    flushPendingDrafts, hydrateDrafts, restoreAgentDraft, retainDrafts,
  };
}
