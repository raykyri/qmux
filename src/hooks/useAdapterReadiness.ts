import { useCallback, useEffect, useRef, useState } from "react";
import type { Dispatch, SetStateAction } from "react";
import { probeAgentAdapters } from "../lib/api";
import { unknownErrorMessage } from "../lib/errors";
import type { AgentAdapterMetadata, RuntimeConfig } from "../types";

const REFRESH_ON_FOCUS_MS = 5 * 60 * 1000;

interface ProbeOptions {
  groupId?: string | null;
  force?: boolean;
}

interface PendingProbe {
  forced: boolean;
  result: Promise<AgentAdapterMetadata[]>;
}

export function useAdapterReadiness({
  enabled,
  setConfig,
  researchOpen,
  settingsOpen,
  remoteGroupId,
}: {
  enabled: boolean;
  setConfig: Dispatch<SetStateAction<RuntimeConfig | null>>;
  researchOpen: boolean;
  settingsOpen: boolean;
  remoteGroupId: string | null;
}) {
  const [adapterProbeLoading, setLoading] = useState(false);
  const [adapterProbeError, setError] = useState<string | null>(null);
  const pending = useRef(new Map<string | null, PendingProbe>());
  const completedAt = useRef(new Map<string | null, number>());

  const refreshAdapterReadiness = useCallback(
    ({ groupId = null, force = false }: ProbeOptions = {}) => {
      const existing = pending.current.get(groupId);
      if (existing && (!force || existing.forced)) return existing.result;

      // Only local results belong in RuntimeConfig and the Agents settings tab.
      // A background remote check must not clear their spinner or error.
      const local = groupId === null;
      if (local) {
        setLoading(true);
        setError(null);
      }
      const result = probeAgentAdapters({ groupId, force })
        .then((adapters) => {
          if (pending.current.get(groupId)?.result === result) {
            completedAt.current.set(groupId, Date.now());
            if (local) setConfig((current) => (current ? { ...current, adapters } : current));
          }
          return adapters;
        })
        .catch((error) => {
          if (local && pending.current.get(groupId)?.result === result) {
            setError(unknownErrorMessage(error));
          }
          throw error;
        })
        .finally(() => {
          if (pending.current.get(groupId)?.result === result) {
            pending.current.delete(groupId);
            if (local) setLoading(false);
          }
        });
      pending.current.set(groupId, { forced: force, result });
      return result;
    },
    [setConfig],
  );

  useEffect(() => {
    if (enabled && (researchOpen || settingsOpen || !completedAt.current.has(null))) {
      void refreshAdapterReadiness().catch(() => undefined);
    }
  }, [enabled, researchOpen, settingsOpen, refreshAdapterReadiness]);

  useEffect(() => {
    if (!enabled) return;
    const refreshStaleTargets = () => {
      if (document.visibilityState === "hidden") return;
      for (const groupId of remoteGroupId ? [null, remoteGroupId] : [null]) {
        const lastChecked = completedAt.current.get(groupId) ?? 0;
        if (Date.now() - lastChecked >= REFRESH_ON_FOCUS_MS) {
          void refreshAdapterReadiness({ groupId, force: true }).catch(() => undefined);
        }
      }
    };
    window.addEventListener("focus", refreshStaleTargets);
    document.addEventListener("visibilitychange", refreshStaleTargets);
    return () => {
      window.removeEventListener("focus", refreshStaleTargets);
      document.removeEventListener("visibilitychange", refreshStaleTargets);
    };
  }, [enabled, remoteGroupId, refreshAdapterReadiness]);

  return {
    adapterProbeLoading,
    adapterProbeError,
    setAdapterProbeError: setError,
    refreshAdapterReadiness,
  };
}
