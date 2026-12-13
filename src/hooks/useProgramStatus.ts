import { useCallback, useEffect, useRef, useState } from "react";
import { getPaneProgramStatus } from "../lib/api";
import { updateProgramStatus, type PaneProgramStatus } from "../lib/programStatus";
import type { PaneInfo, ProgramStatusRecord, ProgramStatusSnapshot } from "../types";

interface StatusRead {
  dirty: boolean;
  pending: boolean;
}

export function useProgramStatus(panes: PaneInfo[], eventsReady: boolean) {
  const [recordsByPane, setRecords] = useState<Record<string, PaneProgramStatus>>({});
  const reads = useRef(new Map<string, StatusRead>());
  const adopt = useCallback((paneId: string, snapshot: ProgramStatusSnapshot | null) => {
    setRecords((current) => {
      if (snapshot?.records.length) {
        return { ...current, [paneId]: updateProgramStatus(current[paneId], snapshot) };
      }
      if (!current[paneId]) return current;
      const next = { ...current };
      delete next[paneId];
      return next;
    });
  }, []);

  // A reader finishing and a new one starting can emit events out of order.
  // Read current state once per burst and discard a read superseded in flight.
  const refresh = useCallback(async (paneId: string) => {
    const read = reads.current.get(paneId) ?? { dirty: false, pending: false };
    reads.current.set(paneId, read);
    read.dirty = true;
    if (read.pending) return;
    read.pending = true;
    let retries = 0;
    try {
      while (read.dirty && reads.current.get(paneId) === read) {
        read.dirty = false;
        let snapshot: ProgramStatusSnapshot;
        try {
          snapshot = await getPaneProgramStatus(paneId);
        } catch {
          if (reads.current.get(paneId) !== read) return;
          // A newer event already requested a fresh snapshot. Never lose
          // that request just because the superseded read failed.
          if (read.dirty) continue;
          if (retries >= 3) {
            reads.current.delete(paneId);
            return;
          }
          read.dirty = true;
          const delay = 100 * 2 ** retries;
          retries += 1;
          await new Promise((resolve) => setTimeout(resolve, delay));
          continue;
        }
        retries = 0;
        if (!read.dirty && reads.current.get(paneId) === read) adopt(paneId, snapshot);
      }
    } finally {
      read.pending = false;
    }
  }, [adopt]);

  const onProgramStatus = useCallback((paneId: string, removed = false) => {
    if (removed) {
      reads.current.delete(paneId);
      adopt(paneId, null);
    } else {
      void refresh(paneId);
    }
  }, [adopt, refresh]);

  useEffect(() => {
    if (!eventsReady) return;
    for (const pane of panes) {
      if (!reads.current.has(pane.id)) void refresh(pane.id);
    }
  }, [panes, eventsReady, refresh]);
  const dismissProgramStatus = useCallback((paneId: string, report: ProgramStatusRecord) => {
    setRecords((current) => {
      const pane = current[paneId];
      if (!pane?.records.includes(report) || report.id) return current;
      return { ...current, [paneId]: { ...pane, dismissed: true } };
    });
  }, []);
  // Long-lived native focus listeners must read the latest reports. Dismiss
  // only the root badge, leaving program details and queue blocking intact.
  const dismissDonePrograms = useCallback((paneIds: string[]) => {
    setRecords((current) => {
      let next = current;
      for (const id of paneIds) {
        const pane = current[id];
        if (!pane || pane.dismissed || !pane.records.some((r) => !r.id && r.state === "done")) continue;
        if (next === current) next = { ...current };
        next[id] = { ...pane, dismissed: true };
      }
      return next;
    });
  }, []);
  return { recordsByPane, onProgramStatus, dismissProgramStatus, dismissDonePrograms };
}
