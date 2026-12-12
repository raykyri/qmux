import { useCallback, useEffect, useRef, useState } from "react";
import type { SetStateAction, RefObject, Dispatch } from "react";
import {
  applyJournalTweetHydration,
  classifyJournalInput,
  createJournalEntry,
  newJournalEntryId,
  type JournalEntry,
  type RecentActivityItem,
} from "../../lib/journal";
import { syndicationToken, tweetSnapshotFromSyndication } from "../../lib/journalTweets";
import { recentActivityItemFromJournalEntry, upsertRecentActivityItem } from "../../lib/activity";
import {
  appendJournalEntry as persistNewJournalEntry,
  restoreJournalEntry as persistRestoredJournalEntry,
  updateJournalEntry as persistUpdatedJournalEntry,
  deleteJournalEntry as persistDeletedJournalEntry,
  fetchJournalTweet,
} from "../../lib/api";

// Whether the Journal page is forward on the research surface. Selection-level
// UI state, like the active tree id — the journal's contents live backend-side.
const JOURNAL_OPEN_KEY = "qmux.journal-open.v1";

type JournalOptions = {
  recentActivityHeadRequestSeqRef: RefObject<number>;
  recentActivityItems: RecentActivityItem[];
  setRecentActivityItems: Dispatch<SetStateAction<RecentActivityItem[]>>;
  recentActivityItemsRef: RefObject<RecentActivityItem[]>;
};

export function useJournal({
  recentActivityHeadRequestSeqRef, recentActivityItems, setRecentActivityItems,
  recentActivityItemsRef,
}: JournalOptions) {
  // Journal edits are optimistic locally and serialized as incremental backend
  // mutations. Unlike the old whole-state replacement chain, hydration cannot
  // overwrite an unrelated add/remove that landed while its network request ran.
  const journalPersistChainRef = useRef<Promise<unknown>>(Promise.resolve());
  const journalMutationGenerationRef = useRef(0);
  const pendingJournalMutationsRef = useRef(
    new Map<string, { generation: number; intent: "present" | "deleted" }>(),
  );
  const persistJournalMutation = useCallback((
    entryId: string,
    intent: "present" | "deleted",
    mutation: () => Promise<unknown>,
  ) => {
    const generation = journalMutationGenerationRef.current + 1;
    journalMutationGenerationRef.current = generation;
    pendingJournalMutationsRef.current.set(entryId, { generation, intent });
    recentActivityHeadRequestSeqRef.current += 1;
    const request = journalPersistChainRef.current
      .catch(() => undefined)
      .then(mutation);
    journalPersistChainRef.current = request
      .catch((err) => {
        console.error("failed to persist journal", err);
      })
      .finally(() => {
        recentActivityHeadRequestSeqRef.current += 1;
        if (pendingJournalMutationsRef.current.get(entryId)?.generation === generation) {
          pendingJournalMutationsRef.current.delete(entryId);
        }
      });
  }, []);
  const [journalOpen, setJournalOpenState] = useState(
    () => localStorage.getItem(JOURNAL_OPEN_KEY) === "true",
  );
  const journalOpenRef = useRef(journalOpen);
  journalOpenRef.current = journalOpen;
  const setJournalOpen = useCallback((open: boolean) => {
    journalOpenRef.current = open;
    setJournalOpenState(open);
    localStorage.setItem(JOURNAL_OPEN_KEY, open ? "true" : "false");
  }, []);

  // In-flight tweet hydrations by entry id, so a re-render or a second
  // journal open can't double-fetch the same entry.
  const journalHydrationsRef = useRef(new Set<string>());
  const upsertLoadedJournalEntry = useCallback((entry: JournalEntry) => {
    setRecentActivityItems((current) => {
      const next = upsertRecentActivityItem(
        current,
        recentActivityItemFromJournalEntry(entry),
      );
      recentActivityItemsRef.current = next;
      return next;
    });
  }, []);
  const hydrateJournalTweet = useCallback(
    (entryId: string, tweetId: string) => {
      if (journalHydrationsRef.current.has(entryId)) {
        return;
      }
      journalHydrationsRef.current.add(entryId);
      void (async () => {
        let result:
          | { hydration: "ok"; tweet: NonNullable<ReturnType<typeof tweetSnapshotFromSyndication>> }
          | { hydration: "failed"; error: string };
        try {
          const body = await fetchJournalTweet(tweetId, syndicationToken(tweetId));
          let payload: unknown = null;
          try {
            payload = JSON.parse(body);
          } catch {
            payload = null;
          }
          const snapshot = payload ? tweetSnapshotFromSyndication(tweetId, payload) : null;
          result = snapshot
            ? { hydration: "ok", tweet: snapshot }
            : {
                hydration: "failed",
                error: "tweet unavailable (deleted, protected, or the endpoint changed)",
              };
        } catch (err) {
          result = {
            hydration: "failed",
            error: err instanceof Error ? err.message : String(err),
          };
        } finally {
          journalHydrationsRef.current.delete(entryId);
        }
        const current = recentActivityItemsRef.current.find(
          (item) => item.kind === "journal" && item.entry.id === entryId,
        );
        if (current?.kind !== "journal" || current.entry.kind !== "tweet") {
          return;
        }
        const entry = applyJournalTweetHydration(current.entry, result);
        upsertLoadedJournalEntry(entry);
        persistJournalMutation(entry.id, "present", () =>
          persistUpdatedJournalEntry(entry.id, entry),
        );
      })();
    },
    [persistJournalMutation, upsertLoadedJournalEntry],
  );
  const addJournalEntry = useCallback(
    (input: string) => {
      const classified = classifyJournalInput(input);
      if (!classified) {
        return;
      }
      const entry = createJournalEntry(
        classified,
        newJournalEntryId(),
        new Date().toISOString(),
      );
      upsertLoadedJournalEntry(entry);
      persistJournalMutation(entry.id, "present", () => persistNewJournalEntry(entry));
      if (entry.kind === "tweet") {
        hydrateJournalTweet(entry.id, entry.tweetId);
      }
    },
    [hydrateJournalTweet, persistJournalMutation, upsertLoadedJournalEntry],
  );
  // The last journal removal, restorable for a grace window. Single-slot: a
  // second removal replaces the first (the feed is a stream of small items,
  // not a document worth a real history).
  const [journalUndo, setJournalUndo] = useState<{
    entry: JournalEntry;
  } | null>(null);
  const journalUndoRef = useRef(journalUndo);
  journalUndoRef.current = journalUndo;
  const journalUndoTimerRef = useRef<number | null>(null);
  const dismissJournalUndo = useCallback(() => {
    if (journalUndoTimerRef.current !== null) {
      window.clearTimeout(journalUndoTimerRef.current);
      journalUndoTimerRef.current = null;
    }
    journalUndoRef.current = null;
    setJournalUndo(null);
  }, []);
  const removeJournalEntry = useCallback(
    (entryId: string) => {
      const item = recentActivityItemsRef.current.find(
        (candidate) => candidate.kind === "journal" && candidate.entry.id === entryId,
      );
      if (item?.kind !== "journal") {
        return;
      }
      const entry = item.entry;
      setRecentActivityItems((current) => {
        const next = current.filter(
          (candidate) => candidate.kind !== "journal" || candidate.entry.id !== entryId,
        );
        recentActivityItemsRef.current = next;
        return next;
      });
      persistJournalMutation(entryId, "deleted", () => persistDeletedJournalEntry(entryId));
      if (journalUndoTimerRef.current !== null) {
        window.clearTimeout(journalUndoTimerRef.current);
      }
      const undo = { entry };
      journalUndoRef.current = undo;
      setJournalUndo(undo);
      journalUndoTimerRef.current = window.setTimeout(() => {
        journalUndoTimerRef.current = null;
        journalUndoRef.current = null;
        setJournalUndo(null);
      }, 10_000);
    },
    [persistJournalMutation],
  );
  const undoJournalRemove = useCallback(() => {
    const undo = journalUndoRef.current;
    if (!undo) {
      return;
    }
    dismissJournalUndo();
    upsertLoadedJournalEntry(undo.entry);
    persistJournalMutation(undo.entry.id, "present", () =>
      persistRestoredJournalEntry(undo.entry),
    );
    // A restored tweet that never finished hydrating re-enters the fetch.
    if (undo.entry.kind === "tweet" && undo.entry.hydration === "pending") {
      hydrateJournalTweet(undo.entry.id, undo.entry.tweetId);
    }
  }, [dismissJournalUndo, hydrateJournalTweet, persistJournalMutation, upsertLoadedJournalEntry]);
  const retryJournalTweet = useCallback(
    (entryId: string) => {
      const item = recentActivityItemsRef.current.find(
        (candidate) => candidate.kind === "journal" && candidate.entry.id === entryId,
      );
      if (item?.kind !== "journal" || item.entry.kind !== "tweet") {
        return;
      }
      const entry = applyJournalTweetHydration(item.entry, { hydration: "pending" });
      upsertLoadedJournalEntry(entry);
      persistJournalMutation(entry.id, "present", () =>
        persistUpdatedJournalEntry(entry.id, entry),
      );
      hydrateJournalTweet(entryId, entry.tweetId);
    },
    [hydrateJournalTweet, persistJournalMutation, upsertLoadedJournalEntry],
  );
  // Entries stranded mid-hydration (the app quit before the fetch landed, or
  // the persist raced the result) re-enter hydration whenever the journal is
  // forward. The in-flight set keeps this idempotent across re-renders.
  useEffect(() => {
    if (!journalOpen) {
      return;
    }
    for (const item of recentActivityItems) {
      if (
        item.kind === "journal" &&
        item.entry.kind === "tweet" &&
        item.entry.hydration === "pending"
      ) {
        hydrateJournalTweet(item.entry.id, item.entry.tweetId);
      }
    }
  }, [hydrateJournalTweet, journalOpen, recentActivityItems]);

  function pendingJournalIntent(entryId: string) {
    return pendingJournalMutationsRef.current.get(entryId)?.intent;
  }

  return {
    pendingJournalIntent, journalOpen, journalOpenRef, setJournalOpen, addJournalEntry,
    journalUndo, dismissJournalUndo, removeJournalEntry, undoJournalRemove, retryJournalTweet,
  };
}
