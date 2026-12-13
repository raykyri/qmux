import { useCallback, useEffect, useRef, useState } from "react";
import { getPaneProgramStatus } from "../lib/api";
import { updateProgramStatus, type PaneProgramStatus } from "../lib/programStatus";
import type { PaneInfo, ProgramStatusRecord } from "../types";

interface StatusRead {
  dirty: boolean;
  pending: boolean;
}

export function useProgramStatus(panes: PaneInfo[], eventsReady: boolean) {
  const [recordsByPane, setRecords] = useState<Record<string, PaneProgramStatus>>({});
  const reads = useRef(new Map<string, StatusRead>());
  const adopt = useCallback((paneId: string, records: ProgramStatusRecord[]) => {
    setRecords((current) => {
      if (records.length) return { ...current, [paneId]: updateProgramStatus(current[paneId], records) };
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
    try {
      while (read.dirty && reads.current.get(paneId) === read) {
        read.dirty = false;
        const records = await getPaneProgramStatus(paneId);
        if (!read.dirty && reads.current.get(paneId) === read) adopt(paneId, records);
      }
    } catch {
      if (reads.current.get(paneId) === read) reads.current.delete(paneId);
    } finally {
      read.pending = false;
    }
  }, [adopt]);

  const onProgramStatus = useCallback((paneId: string, removed = false) => {
    if (removed) {
      reads.current.delete(paneId);
      adopt(paneId, []);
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
      return { ...current, [paneId]: { ...pane, dismissed: report } };
    });
  }, []);
  return { recordsByPane, onProgramStatus, dismissProgramStatus };
}
