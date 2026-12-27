import { createClaudeActivityTracker } from "../lib/claudeActivity";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { TauriEvent } from "@tauri-apps/api/event";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import FileMatchMenu, { type FileMatchState, messageDirectory } from "./FileMatchMenu";
import OutsidePreviewDialog from "./OutsidePreviewDialog";
import { useLocalLinkAction } from "../domains/browser/hooks/useLocalLinkAction";
import LinkContextMenu from "./LinkContextMenu";
import TurnOverlay from "./TurnOverlay";
import type { LinkActions } from "./TranscriptMarkdown";
import {
  assistantReaderTarget,
  listAgents,
  listPanes,
  listTurns,
  listenToEvents,
  openExternalUrl,
  type AssistantReaderTarget,
} from "../lib/api";
import {
  agentEventAffectsThinkingState,
  IS_MAC,
  isAgentInfo,
  reconcileReplacedTurns,
} from "../lib/appHelpers";
import {
  applyAssistantReaderTurnEvent,
  assistantReaderTurnsForAgent,
} from "../lib/assistantReaderTurns";
import { writeClipboardText } from "../lib/clipboard";
import type { HandoffContext } from "../lib/handoff";
import { canPreviewLocalFilePath, pathFromQmuxFileHref, transcriptFileTarget } from "../lib/links";
import { bodyFontStackFor, loadSettings, type AppSettings } from "../lib/settings";
import { TERMINAL_FONT_SIZE } from "../lib/terminalFont";
import { assistantRunForItemKey, buildTimelineItems } from "../lib/turnTimeline";
import type { AgentInfo, PaneInfo, QmuxEvent, Turn } from "../types";

const TARGET_EVENT = "assistant-reader-target";

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function targetsMatch(left: AssistantReaderTarget, right: AssistantReaderTarget): boolean {
  return (
    left.agentId === right.agentId &&
    left.paneId === right.paneId &&
    left.itemKey === right.itemKey &&
    left.assistantLabel === right.assistantLabel
  );
}

function thinkingFromAgentEvent(event: QmuxEvent, agentId: string): boolean | null {
  if (
    event.agentId !== agentId ||
    !event.type.startsWith("agent.") ||
    event.type === "agent.shell_job_state_changed" ||
    event.type === "agent.shell_job_removed" ||
    !agentEventAffectsThinkingState(event.type)
  ) {
    return null;
  }
  const updated = event.payload.agent;
  if (!isAgentInfo(updated) || updated.id !== agentId) return null;
  return (
    event.payload.claudeQuiet !== true &&
    event.type !== "agent.recovered" &&
    (updated.status === "running" || updated.status === "starting")
  );
}

function handoffFromAgent(
  agent: AgentInfo | undefined,
  pane: PaneInfo | undefined,
  assistantLabel: string,
): HandoffContext {
  return {
    cwd: pane?.cwd || agent?.worktreeDir || null,
    branch: agent?.branch ?? null,
    agentLabel: assistantLabel,
    model: agent?.model ?? null,
  };
}

function applyHandoffEvent(
  current: HandoffContext,
  event: QmuxEvent,
  agentId: string,
): HandoffContext {
  if (event.agentId !== agentId || !event.type.startsWith("agent.")) return current;
  const updated = event.payload.agent;
  if (!isAgentInfo(updated)) return current;
  const cwd = current.cwd || updated.worktreeDir || null;
  const branch = updated.branch ?? current.branch ?? null;
  const model = updated.model ?? current.model ?? null;
  if (cwd === current.cwd && branch === current.branch && model === current.model) return current;
  return { ...current, cwd, branch, model };
}

function sameHandoff(left: HandoffContext, right: HandoffContext): boolean {
  return (
    left.cwd === right.cwd &&
    left.branch === right.branch &&
    left.agentLabel === right.agentLabel &&
    left.model === right.model
  );
}

function applyReaderAppearance(settings: AppSettings) {
  const root = document.documentElement;
  root.dataset.colorTheme = settings.colorTheme;
  root.dataset.appearance = settings.appearance;
  root.dataset.bodyFont = settings.bodyFontId;
  root.style.setProperty("--font-ui", bodyFontStackFor(settings.bodyFontId));
  if ("__TAURI_INTERNALS__" in window) {
    void getCurrentWindow().setTheme(settings.appearance).catch(() => undefined);
  }
}

interface ReaderLinkMenu {
  url: string;
  x: number;
  y: number;
  trigger?: HTMLElement;
}

export default function AssistantReader({ onReady }: { onReady?: () => void }) {
  const [settings, setSettings] = useState(loadSettings);
  const [target, setTarget] = useState<AssistantReaderTarget | null>(null);
  const [targetResolved, setTargetResolved] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [loadedAgentId, setLoadedAgentId] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [thinking, setThinking] = useState(false);
  const [handoff, setHandoff] = useState<HandoffContext>({});
  const [linkMenu, setLinkMenu] = useState<ReaderLinkMenu | null>(null);
  const [fileMatch, setFileMatch] = useState<FileMatchState | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const requestRef = useRef(0);
  const pendingRef = useRef<QmuxEvent[]>([]);
  const fetchingRef = useRef(false);
  const agentIdRef = useRef<string | null>(null);
  const paneIdRef = useRef<string | null>(null);
  const labelRef = useRef("");
  const turnsRef = useRef<Turn[]>([]);
  const loadedAgentIdRef = useRef<string | null>(null);
  const readerOpenRef = useRef(false);
  const onReadyRef = useRef(onReady);
  onReadyRef.current = onReady;
  agentIdRef.current = target?.agentId ?? null;
  paneIdRef.current = target?.paneId ?? null;
  labelRef.current = target?.assistantLabel ?? "";
  turnsRef.current = turns;

  const hide = useCallback(() => {
    void getCurrentWindow().hide().catch(() => undefined);
  }, []);

  const activity = useRef(createClaudeActivityTracker());
  const refreshSession = useCallback(() => {
    const agentId = agentIdRef.current;
    const paneId = paneIdRef.current;
    const assistantLabel = labelRef.current;
    if (!agentId || !paneId) return;
    const requestId = ++requestRef.current;
    fetchingRef.current = true;
    void (async () => {
      try {
        const [snapshot, agents, panes] = await Promise.all([
          listTurns(agentId),
          listAgents().catch((): AgentInfo[] => []),
          listPanes().catch((): PaneInfo[] => []),
        ]);
        if (requestId !== requestRef.current) return;
        const agent = agents.find((item) => item.id === agentId);
        const pane = panes.find((item) => item.id === paneId);
        let next = reconcileReplacedTurns(
          turnsRef.current,
          agentId,
          assistantReaderTurnsForAgent(snapshot, agentId),
        );
        const filtered = assistantReaderTurnsForAgent(next, agentId);
        if (
          filtered.length === turnsRef.current.length &&
          filtered.every((turn, index) => turn === turnsRef.current[index])
        ) {
          next = turnsRef.current;
        } else {
          next = filtered;
        }
        let nextHandoff = handoffFromAgent(agent, pane, assistantLabel);
        let nextThinking =
          !(agent?.claudeActivity?.quiet ?? activity.current.quiet(agentId)) && (agent?.status === "running" || agent?.status === "starting");
        const queued = pendingRef.current;
        pendingRef.current = [];
        for (const event of queued) {
          next = applyAssistantReaderTurnEvent(next, event, agentId);
          if (event.agentId !== agentId) continue;
          const fresh = activity.current.accept(event);
          if (fresh.indicator) {
            const eventThinking = thinkingFromAgentEvent(event, agentId);
            if (eventThinking !== null) nextThinking = eventThinking;
          }
          if (fresh.snapshot) nextHandoff = applyHandoffEvent(nextHandoff, event, agentId);
        }
        fetchingRef.current = false;
        turnsRef.current = next;
        loadedAgentIdRef.current = agentId;
        setTurns(next);
        setHandoff((current) => (sameHandoff(current, nextHandoff) ? current : nextHandoff));
        setThinking(nextThinking);
        setLoadedAgentId(agentId);
        setLoaded(true);
        setLoadError(null);
      } catch (cause) {
        if (requestId !== requestRef.current) return;
        fetchingRef.current = false;
        if (loadedAgentIdRef.current !== agentId) {
          loadedAgentIdRef.current = agentId;
          setLoadedAgentId(agentId);
          setLoaded(true);
          setLoadError(errorMessage(cause));
        }
      }
    })();
  }, []);

  useEffect(() => {
    onReadyRef.current?.();
  }, []);

  useLayoutEffect(() => {
    applyReaderAppearance(settings);
  }, [settings]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== "qmux.settings.v1") return;
      setSettings(loadSettings());
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    const readerWindow = getCurrentWindow();
    let disposed = false;
    const unlisteners: (() => void)[] = [];
    const own = (registration: Promise<() => void>) => {
      void registration
        .then((unlisten) => {
          if (disposed) unlisten();
          else unlisteners.push(unlisten);
        })
        .catch((cause) => {
          console.warn("qmux: assistant reader subscription failed", cause);
        });
    };
    const accept = (next: AssistantReaderTarget | null) => {
      if (disposed || !next) return;
      setTargetResolved(true);
      setTarget((current) => {
        if (current && targetsMatch(current, next)) return current;
        if (!current || current.agentId !== next.agentId || current.paneId !== next.paneId) {
          agentIdRef.current = next.agentId;
          paneIdRef.current = next.paneId;
          labelRef.current = next.assistantLabel;
          fetchingRef.current = true;
        } else {
          labelRef.current = next.assistantLabel;
        }
        return next;
      });
    };
    void assistantReaderTarget()
      .then((next) => {
        if (disposed) return;
        if (next) accept(next);
        else setTargetResolved(true);
      })
      .catch((cause) => {
        if (disposed) return;
        setLoadError(errorMessage(cause));
        setTargetResolved(true);
      });
    own(
      readerWindow.listen<AssistantReaderTarget>(TARGET_EVENT, (event) => {
        accept(event.payload);
      }),
    );
    own(
      readerWindow.listen(TauriEvent.WINDOW_FOCUS, () => {
        if (disposed) return;
        void assistantReaderTarget()
          .then((next) => accept(next))
          .catch(() => undefined);
        refreshSession();
      }),
    );
    return () => {
      disposed = true;
      requestRef.current += 1;
      for (const unlisten of unlisteners) unlisten();
    };
  }, [refreshSession]);

  useEffect(() => {
    refreshSession();
  }, [target?.agentId, target?.paneId, refreshSession]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void listenToEvents((event) => {
      if (disposed) return;
      const agentId = agentIdRef.current;
      if (!agentId || event.agentId !== agentId) return;
      if (fetchingRef.current) {
        pendingRef.current.push(event);
        return;
      }
      setTurns((current) => {
        const next = applyAssistantReaderTurnEvent(current, event, agentId);
        turnsRef.current = next;
        return next;
      });
      if (!event.type.startsWith("agent.")) return;
      const fresh = activity.current.accept(event);
      if (fresh.indicator) {
        const eventThinking = thinkingFromAgentEvent(event, agentId);
        if (eventThinking !== null) setThinking(eventThinking);
      }
      if (fresh.snapshot) setHandoff((current) => applyHandoffEvent(current, event, agentId));
    })
      .then((stop) => {
        if (disposed) stop();
        else unlisten = stop;
      })
      .catch((cause) => {
        console.warn("qmux: assistant reader failed to listen for transcript updates", cause);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const shortcut = event.metaKey || event.ctrlKey;
      if (shortcut && !event.shiftKey && !event.altKey && event.key.toLowerCase() === "w") {
        event.preventDefault();
        hide();
        return;
      }
      if (event.key === "Escape" && !event.defaultPrevented && !readerOpenRef.current) {
        event.preventDefault();
        hide();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hide]);

  const reportActionError = useCallback((cause: unknown) => {
    setActionError(errorMessage(cause));
  }, []);

  const { runLocalLinkAction, outsidePreviewDialog } = useLocalLinkAction(setActionError);
  const linkActions = useMemo<LinkActions>(
    () => ({
      openLink: (url, trigger, external) => {
        const paneId = paneIdRef.current;
        if (!paneId) return;
        setActionError(null);
        const localPath = transcriptFileTarget(url)?.path ?? pathFromQmuxFileHref(url);
        if (localPath) {
          const messageCwd = messageDirectory(trigger);
          if (external) {
            void runLocalLinkAction(paneId, localPath, "defaultApp", messageCwd);
            return;
          }
          void runLocalLinkAction(paneId, localPath, "preview", messageCwd)
            .then((result) => {
              if (result?.disposition !== "choices") return;
              if (trigger?.isConnected) {
                setFileMatch({
                  name: localPath,
                  paneId,
                  choices: result.choices,
                  messageCwd,
                  trigger,
                });
              } else {
                setActionError("Several files match that name.");
              }
            })
            .catch(reportActionError);
          return;
        }
        void openExternalUrl(url).catch(reportActionError);
      },
      openLinkMenu: (url, x, y, trigger) => {
        setActionError(null);
        setLinkMenu({ url, x, y, trigger });
      },
    }),
    [reportActionError, runLocalLinkAction],
  );

  const turnsReady = loaded && !loadError && target !== null && loadedAgentId === target.agentId;
  const run = useMemo(
    () =>
      target && turnsReady
        ? assistantRunForItemKey(
            buildTimelineItems(turns, settings.showToolCalls),
            target.itemKey,
          )
        : [],
    [settings.showToolCalls, target, turns, turnsReady],
  );
  const status = loadError
    ? loadError
    : !target
      ? targetResolved
        ? "No response is open."
        : "Opening response…"
      : !turnsReady
        ? "Opening response…"
        : run.length === 0
          ? "This response is no longer in the transcript."
          : null;
  readerOpenRef.current = status === null;

  const turnFontDelta = Math.min(1, Math.max(0, (settings.fontSize - TERMINAL_FONT_SIZE) * 0.25));
  const readerStyle = {
    "--turn-font-delta": `${turnFontDelta}px`,
    "--transcript-expanded-font-delta": "1px",
    "--transcript-expanded-line-height-delta": "0.1",
  } as CSSProperties;
  const linkMenuLocalPath = linkMenu
    ? (transcriptFileTarget(linkMenu.url)?.path ?? pathFromQmuxFileHref(linkMenu.url))
    : undefined;

  return (
    <div
      className="assistant-reader"
      style={readerStyle}
      data-reduce-motion={settings.reduceMotion || undefined}
    >
      {outsidePreviewDialog && <OutsidePreviewDialog key={outsidePreviewDialog.path} {...outsidePreviewDialog} />}
      {status === null && target ? (
        <div className="turn-pane is-expanded is-reader-mode is-reader-window">
          <TurnOverlay
            turns={turns}
            assistantLabel={target.assistantLabel}
            agentId={target.agentId}
            linkActions={linkActions}
            thinking={thinking}
            showActivityDetail={settings.showToolCalls}
            stickyUserMessages={false}
            showAssistantTimestamps={settings.showAssistantTimestamps}
            assistantTurnFocusEnabled
            focusedAssistantTurnKey={target.itemKey}
            onFocusAssistantTurn={hide}
            showReaderCloseButton={false}
            handoffContext={{ ...handoff, agentLabel: target.assistantLabel }}
            searchHotkeyActive
            reduceMotion={settings.reduceMotion}
          />
        </div>
      ) : (
        <div className="assistant-reader-status" role={loadError ? "alert" : "status"}>
          <p>{status}</p>
        </div>
      )}
      {actionError ? (
        <p className="assistant-reader-error" role="alert">
          {actionError}
        </p>
      ) : null}
      {linkMenu ? (
        <LinkContextMenu
          x={linkMenu.x}
          y={linkMenu.y}
          canOpenInternal={
            linkMenuLocalPath !== undefined && canPreviewLocalFilePath(linkMenuLocalPath)
          }
          onOpenInternal={() => {
            const paneId = paneIdRef.current;
            if (!paneId || !linkMenuLocalPath) return;
            linkActions.openLink(linkMenu.url, linkMenu.trigger);
          }}
          onOpenExternal={() => {
            const paneId = paneIdRef.current;
            if (linkMenuLocalPath !== undefined && paneId) {
              void runLocalLinkAction(paneId, linkMenuLocalPath, "reveal", messageDirectory(linkMenu.trigger));
            } else {
              void openExternalUrl(linkMenu.url).catch(reportActionError);
            }
          }}
          externalLabel={
            linkMenuLocalPath !== undefined
              ? IS_MAC
                ? "Reveal in Finder"
                : "Reveal in file manager"
              : undefined
          }
          externalKind={linkMenuLocalPath !== undefined ? "reveal" : undefined}
          onCopy={() => {
            void writeClipboardText(linkMenuLocalPath ?? linkMenu.url).catch(reportActionError);
          }}
          onOpenWithDefaultApp={
            linkMenuLocalPath !== undefined
              ? () => {
                  const paneId = paneIdRef.current;
                  if (!paneId) return;
                  void runLocalLinkAction(paneId, linkMenuLocalPath, "defaultApp", messageDirectory(linkMenu.trigger));
                }
              : null
          }
          onClose={() => setLinkMenu(null)}
        />
      ) : null}
      {fileMatch ? (
        <FileMatchMenu
          key={fileMatch.paneId + ":" + fileMatch.name}
          match={fileMatch}
          onSelect={(path) => {
            const { paneId, trigger } = fileMatch;
            setFileMatch(null);
            trigger.focus();
            if (paneId !== paneIdRef.current) return;
            void runLocalLinkAction(paneId, path, "preview");
          }}
          onClose={() => setFileMatch(null)}
        />
      ) : null}
    </div>
  );
}
