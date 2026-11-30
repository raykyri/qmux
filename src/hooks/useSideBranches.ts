import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  cancelSideBranchRun,
  createAndSendSideBranch,
  deleteSideBranch,
  listSideBranches,
  migrateSideBranchScope,
  retrySideBranchMessage,
  sendSideBranchMessage,
} from "../lib/api";
import {
  getSideBranchAncestry,
  shouldMigrateSideBranchScope,
  subscribeSideBranchEvents,
  type GeminiConfigStatus,
  type ParentTranscriptTurn,
  type SideBranch,
  type SideBranchError,
  type SideBranchMessage,
  type SideBranchToolTrace,
} from "../lib/sideBranches";
import type { QmuxEvent } from "../types";

export interface SideBranchQuickAskTarget {
  anchorTurnKey: string;
  anchorTurnIndex: number;
  parentBranchId?: string | null;
  quote?: string | null;
  parentTurns?: ParentTranscriptTurn[];
  triggerEl: HTMLElement | null;
}

export interface ActiveSideBranchView {
  mode: "popup" | "portal";
  stack: string[];
}

export interface SideBranchStreamState {
  messageId: string;
  text: string;
  activeToolSummary: string | null;
  toolCalls: SideBranchToolTrace[];
}

interface EarlyResolution {
  message: SideBranchMessage;
}

interface UseSideBranchesOptions {
  scopeKey: string | null;
  paneId: string | null;
  workspaceCwd: string | null;
  geminiStatus: GeminiConfigStatus | null;
  onGeminiStatusChange: (status: GeminiConfigStatus) => void;
  onBeforeOpenBranch?: () => void;
}

export function useSideBranches({
  scopeKey,
  paneId,
  workspaceCwd,
  geminiStatus,
  onGeminiStatusChange,
  onBeforeOpenBranch,
}: UseSideBranchesOptions) {
  const [branchesByScope, setBranchesByScope] = useState<Record<string, SideBranch[]>>({});
  const [quickAsk, setQuickAsk] = useState<SideBranchQuickAskTarget | null>(null);
  const [activeView, setActiveView] = useState<ActiveSideBranchView | null>(null);
  const [streamingByBranchId, setStreamingByBranchId] = useState<
    Record<string, SideBranchStreamState>
  >({});

  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const quickAskRef = useRef(quickAsk);
  quickAskRef.current = quickAsk;
  const geminiStatusRef = useRef(geminiStatus);
  geminiStatusRef.current = geminiStatus;
  const onGeminiStatusChangeRef = useRef(onGeminiStatusChange);
  onGeminiStatusChangeRef.current = onGeminiStatusChange;
  // Buffers terminal events (`done`/`error`) that race ahead of the IPC create/send
  // response so the resolved IPC payload never overwrites them with a blank placeholder.
  const earlyResolutionsRef = useRef<Map<string, EarlyResolution>>(new Map());
  const prevScopeByPaneRef = useRef<Map<string, string>>(new Map());

  // Reset ephemeral overlays when switching panes.
  useEffect(() => {
    setQuickAsk(null);
    setActiveView(null);
  }, [paneId]);

  // Load persisted side branches for the active scope, automatically migrating
  // provisional `pane:` / `transcript:` branches when `session:` attaches on the same pane.
  useEffect(() => {
    if (!scopeKey) return;
    let cancelled = false;
    const prevScopeForPane = paneId ? prevScopeByPaneRef.current.get(paneId) : undefined;
    if (paneId) {
      prevScopeByPaneRef.current.set(paneId, scopeKey);
    }

    const shouldMigrate = shouldMigrateSideBranchScope(prevScopeForPane, scopeKey);
    if (shouldMigrate && prevScopeForPane) {
      // Optimistically carry in-memory branches across so open popups/badges never flicker.
      setBranchesByScope((prev) => {
        const prior = prev[prevScopeForPane];
        if (!prior || prior.length === 0) return prev;
        const existing = prev[scopeKey] ?? [];
        const existingIds = new Set(existing.map((b) => b.id));
        const merged = [
          ...existing,
          ...prior
            .filter((b) => !existingIds.has(b.id))
            .map((b) => ({ ...b, scopeKey })),
        ];
        const next = { ...prev, [scopeKey]: merged };
        delete next[prevScopeForPane];
        return next;
      });
    }

    const loadPromise =
      shouldMigrate && prevScopeForPane
        ? migrateSideBranchScope(prevScopeForPane, scopeKey)
        : listSideBranches(scopeKey);

    void loadPromise
      .then((list) => {
        if (cancelled) return;
        setBranchesByScope((prev) => ({ ...prev, [scopeKey]: list }));
      })
      .catch(() => {
        // Ignore transient load failures in non-Tauri test environments.
      });
    return () => {
      cancelled = true;
    };
  }, [paneId, scopeKey]);

  // Subscribe to backend streaming events forwarded from App's single qmux-event bus.
  useEffect(() => {
    return subscribeSideBranchEvents((event: QmuxEvent) => {
      const payload = (event.payload ?? {}) as Record<string, unknown>;
      const evScope = typeof payload.scopeKey === "string" ? payload.scopeKey : null;
      const branchId = typeof payload.branchId === "string" ? payload.branchId : null;
      if (!evScope || !branchId) return;

      if (event.type === "sideBranch.delta") {
        const messageId = typeof payload.messageId === "string" ? payload.messageId : "";
        const textDelta = typeof payload.textDelta === "string" ? payload.textDelta : "";
        if (!messageId || !textDelta) return;
        setStreamingByBranchId((prev) => {
          const cur = prev[branchId] ?? {
            messageId,
            text: "",
            activeToolSummary: null,
            toolCalls: [],
          };
          return {
            ...prev,
            [branchId]: {
              ...cur,
              messageId,
              text: cur.messageId === messageId ? cur.text + textDelta : textDelta,
            },
          };
        });
      } else if (event.type === "sideBranch.toolStart") {
        const messageId = typeof payload.messageId === "string" ? payload.messageId : "";
        const summary = typeof payload.summary === "string" ? payload.summary : "Running tool";
        setStreamingByBranchId((prev) => {
          const cur = prev[branchId] ?? {
            messageId,
            text: "",
            activeToolSummary: null,
            toolCalls: [],
          };
          return {
            ...prev,
            [branchId]: {
              ...cur,
              messageId,
              activeToolSummary: summary,
            },
          };
        });
      } else if (event.type === "sideBranch.toolDone") {
        const messageId = typeof payload.messageId === "string" ? payload.messageId : "";
        const toolCall = payload.toolCall as SideBranchToolTrace | undefined;
        if (!toolCall) return;
        setStreamingByBranchId((prev) => {
          const cur = prev[branchId] ?? {
            messageId,
            text: "",
            activeToolSummary: null,
            toolCalls: [],
          };
          return {
            ...prev,
            [branchId]: {
              ...cur,
              messageId,
              activeToolSummary: null,
              toolCalls: [...cur.toolCalls, toolCall],
            },
          };
        });
      } else if (event.type === "sideBranch.done") {
        const message = payload.message as SideBranchMessage | undefined;
        if (!message) return;
        earlyResolutionsRef.current.set(message.id, { message });
        setStreamingByBranchId((prev) => {
          if (!prev[branchId] || prev[branchId].messageId !== message.id) return prev;
          const next = { ...prev };
          delete next[branchId];
          return next;
        });
        setBranchesByScope((prev) => {
          const list = prev[evScope];
          if (!list) return prev;
          return {
            ...prev,
            [evScope]: list.map((b) => {
              if (b.id !== branchId) return b;
              const exists = b.messages.some((m) => m.id === message.id);
              const messages = exists
                ? b.messages.map((m) => (m.id === message.id ? message : m))
                : [...b.messages, message];
              return { ...b, messages, updatedAtMs: message.createdAtMs };
            }),
          };
        });
      } else if (event.type === "sideBranch.error") {
        const messageId = typeof payload.messageId === "string" ? payload.messageId : "";
        const error = payload.error as SideBranchError | undefined;
        const partialText = typeof payload.partialText === "string" ? payload.partialText : "";
        const toolCalls = Array.isArray(payload.toolCalls)
          ? (payload.toolCalls as SideBranchToolTrace[])
          : [];
        if (error?.kind === "authRejected" && geminiStatusRef.current) {
          onGeminiStatusChangeRef.current({
            ...geminiStatusRef.current,
            lastAuthError: error.message,
          });
        }
        if (!messageId || !error) return;
        const failedMsg: SideBranchMessage = {
          id: messageId,
          role: "assistant",
          text: partialText,
          toolCalls,
          createdAtMs: Date.now(),
          error,
        };
        earlyResolutionsRef.current.set(messageId, { message: failedMsg });
        setStreamingByBranchId((prev) => {
          if (!prev[branchId] || prev[branchId].messageId !== messageId) return prev;
          const next = { ...prev };
          delete next[branchId];
          return next;
        });
        setBranchesByScope((prev) => {
          const list = prev[evScope];
          if (!list) return prev;
          return {
            ...prev,
            [evScope]: list.map((b) => {
              if (b.id !== branchId) return b;
              const exists = b.messages.some((m) => m.id === messageId);
              const messages = exists
                ? b.messages.map((m) => (m.id === messageId ? failedMsg : m))
                : [...b.messages, failedMsg];
              return { ...b, messages, updatedAtMs: failedMsg.createdAtMs };
            }),
          };
        });
      }
    });
  }, []);

  const branches = useMemo(
    () => (scopeKey ? branchesByScope[scopeKey] ?? [] : []),
    [branchesByScope, scopeKey],
  );

  const openQuickAsk = useCallback(
    (target: SideBranchQuickAskTarget) => {
      onBeforeOpenBranch?.();
      setQuickAsk(target);
    },
    [onBeforeOpenBranch],
  );

  const closeQuickAsk = useCallback((restoreFocus = false) => {
    const trigger = quickAskRef.current?.triggerEl ?? null;
    setQuickAsk(null);
    if (restoreFocus && trigger && trigger.isConnected) {
      requestAnimationFrame(() => trigger.focus());
    }
  }, []);

  const minimizeActiveBranch = useCallback(() => {
    setQuickAsk(null);
    setActiveView(null);
  }, []);

  const openBranch = useCallback(
    (branchId: string, preferredMode?: "popup" | "portal") => {
      onBeforeOpenBranch?.();
      setQuickAsk(null);
      const chain = getSideBranchAncestry(branches, branchId);
      const stack = chain.length > 0 ? chain.map((b) => b.id) : [branchId];
      const mode: "popup" | "portal" =
        preferredMode ?? (stack.length > 1 ? "portal" : "popup");
      setActiveView({ mode, stack });
    },
    [branches, onBeforeOpenBranch],
  );

  const togglePortalMode = useCallback(() => {
    setActiveView((current) => {
      if (!current) return null;
      if (current.mode === "popup") {
        return { ...current, mode: "portal" };
      }
      const leafId = current.stack[current.stack.length - 1];
      return { mode: "popup", stack: [leafId] };
    });
  }, []);

  const popPortalTo = useCallback((depthIndex: number) => {
    if (depthIndex < 0) {
      setActiveView(null);
      return;
    }
    setActiveView((current) => {
      if (!current) return null;
      return { ...current, stack: current.stack.slice(0, depthIndex + 1) };
    });
  }, []);

  const applyEarlyResolution = (branch: SideBranch): { branch: SideBranch; resolved: boolean } => {
    const lastMsg = branch.messages[branch.messages.length - 1];
    if (!lastMsg || lastMsg.role !== "assistant") {
      return { branch, resolved: false };
    }
    const early = earlyResolutionsRef.current.get(lastMsg.id);
    if (!early) {
      return { branch, resolved: false };
    }
    earlyResolutionsRef.current.delete(lastMsg.id);
    return {
      branch: {
        ...branch,
        messages: branch.messages.map((m) => (m.id === lastMsg.id ? early.message : m)),
      },
      resolved: true,
    };
  };

  const submitQuickAsk = useCallback(
    async (prompt: string, parentTurns: ParentTranscriptTurn[]) => {
      const currentScope = scopeKeyRef.current;
      const target = quickAskRef.current;
      if (!currentScope || !target) return;
      const trimmed = prompt.trim();
      if (!trimmed) return;

      onBeforeOpenBranch?.();

      let created: SideBranch;
      try {
        created = await createAndSendSideBranch({
          scopeKey: currentScope,
          paneId,
          workspaceCwd,
          parentBranchId: target.parentBranchId ?? null,
          anchorTurnKey: target.anchorTurnKey,
          anchorTurnIndex: target.anchorTurnIndex,
          anchorQuote: target.quote ?? null,
          parentTurns,
          prompt: trimmed,
        });
      } catch (err) {
        console.error("qmux: failed to create side branch:", err);
        return;
      }

      const { branch: mergedBranch, resolved } = applyEarlyResolution(created);
      const assistantPlaceholder = mergedBranch.messages[mergedBranch.messages.length - 1];
      if (!resolved && assistantPlaceholder?.role === "assistant") {
        setStreamingByBranchId((prev) => {
          const existing = prev[mergedBranch.id];
          if (existing && existing.messageId === assistantPlaceholder.id) {
            return prev;
          }
          return {
            ...prev,
            [mergedBranch.id]: {
              messageId: assistantPlaceholder.id,
              text: "",
              activeToolSummary: null,
              toolCalls: [],
            },
          };
        });
      }

      setBranchesByScope((prev) => ({
        ...prev,
        [currentScope]: [...(prev[currentScope] ?? []), mergedBranch],
      }));

      if (scopeKeyRef.current !== currentScope) {
        return;
      }
      setQuickAsk(null);
      setActiveView((prevView) => {
        if (target.parentBranchId) {
          const baseStack = prevView ? prevView.stack : [target.parentBranchId];
          const idx = baseStack.indexOf(target.parentBranchId);
          const trimmedStack = idx >= 0 ? baseStack.slice(0, idx + 1) : baseStack;
          return { mode: "portal", stack: [...trimmedStack, mergedBranch.id] };
        }
        return { mode: "popup", stack: [mergedBranch.id] };
      });
    },
    [onBeforeOpenBranch, paneId, workspaceCwd],
  );

  const sendFollowUp = useCallback(
    async (branchId: string, prompt: string) => {
      const currentScope = scopeKeyRef.current;
      if (!currentScope || !prompt.trim()) return;
      let updated: SideBranch;
      try {
        updated = await sendSideBranchMessage({
          scopeKey: currentScope,
          paneId,
          branchId,
          prompt: prompt.trim(),
        });
      } catch (err) {
        console.error("qmux: failed to send side branch message:", err);
        return;
      }
      const { branch: mergedBranch, resolved } = applyEarlyResolution(updated);
      const assistantPlaceholder = mergedBranch.messages[mergedBranch.messages.length - 1];
      if (!resolved && assistantPlaceholder?.role === "assistant") {
        setStreamingByBranchId((prev) => {
          const existing = prev[branchId];
          if (existing && existing.messageId === assistantPlaceholder.id) {
            return prev;
          }
          return {
            ...prev,
            [branchId]: {
              messageId: assistantPlaceholder.id,
              text: "",
              activeToolSummary: null,
              toolCalls: [],
            },
          };
        });
      }
      setBranchesByScope((prev) => ({
        ...prev,
        [currentScope]: (prev[currentScope] ?? []).map((b) =>
          b.id === branchId ? mergedBranch : b,
        ),
      }));
    },
    [paneId],
  );

  const retryMessage = useCallback(
    async (branchId: string, messageId: string) => {
      const currentScope = scopeKeyRef.current;
      if (!currentScope) return;
      earlyResolutionsRef.current.delete(messageId);
      let updated: SideBranch;
      try {
        updated = await retrySideBranchMessage({
          scopeKey: currentScope,
          paneId,
          branchId,
          messageId,
        });
      } catch (err) {
        console.error("qmux: failed to retry side branch message:", err);
        return;
      }
      const early = earlyResolutionsRef.current.get(messageId);
      if (early) {
        earlyResolutionsRef.current.delete(messageId);
        updated = {
          ...updated,
          messages: updated.messages.map((m) => (m.id === messageId ? early.message : m)),
        };
      } else {
        setStreamingByBranchId((prev) => {
          const existing = prev[branchId];
          if (existing && existing.messageId === messageId) {
            return prev;
          }
          return {
            ...prev,
            [branchId]: {
              messageId,
              text: "",
              activeToolSummary: null,
              toolCalls: [],
            },
          };
        });
      }
      setBranchesByScope((prev) => ({
        ...prev,
        [currentScope]: (prev[currentScope] ?? []).map((b) =>
          b.id === branchId ? updated : b,
        ),
      }));
    },
    [paneId],
  );

  const cancelRun = useCallback(async (branchId: string) => {
    try {
      await cancelSideBranchRun(branchId);
    } catch {
      // Ignore cancel errors if already finished.
    }
  }, []);

  const removeBranch = useCallback(async (branchId: string) => {
    const currentScope = scopeKeyRef.current;
    if (!currentScope) return;
    const removed = await deleteSideBranch(currentScope, branchId);
    const removedSet = new Set(removed);
    setStreamingByBranchId((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const id of removed) {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
    setBranchesByScope((prev) => ({
      ...prev,
      [currentScope]: (prev[currentScope] ?? []).filter((b) => !removedSet.has(b.id)),
    }));
    setActiveView((prev) => {
      if (!prev) return null;
      const remaining = prev.stack.filter((id) => !removedSet.has(id));
      return remaining.length > 0 ? { ...prev, stack: remaining } : null;
    });
  }, []);

  return {
    branches,
    quickAsk,
    activeView,
    streamingByBranchId,
    openQuickAsk,
    closeQuickAsk,
    submitQuickAsk,
    openBranch,
    togglePortalMode,
    popPortalTo,
    minimizeActiveBranch,
    sendFollowUp,
    retryMessage,
    cancelRun,
    removeBranch,
  };
}
