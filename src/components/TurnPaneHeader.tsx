import {
  Globe,
  PanelRightClose,
  Paperclip,
  PictureInPicture2,
  Pin,
  ScrollText,
  SquareCenterlineDashedVertical,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { turnPaneRectFrom } from "../lib/appHelpers";
import { writeClipboardText } from "../lib/clipboard";
import { Button, Menu, useAnchoredPopover } from "./ui";
import PromptLibraryMenu from "./PromptLibraryMenu";
import NotificationJournalMenu from "./NotificationJournalMenu";
import { formatRelativeTime, sessionMenuTitle } from "../lib/transcriptSessions";
import type { NotificationLogEntry } from "../lib/notificationLog";
import type { TranscriptOption } from "../types";

// How long the "copied" toast stays up after copying the session id.
const COPIED_TOAST_MS = 1600;

// Preferred natural widths for the header menus; placement clamps them to the pane.
const SESSION_MENU_PREFERRED_WIDTH = 320;
const SESSION_MENU_MAX_HEIGHT = 400;

// The top bar across the right pane: the active session's id on the left, and
// session/browser/transcript controls on the right. Its height matches the
// browser overlay's address bar so the two read as a single chrome line when
// the browser is open.
interface TurnPaneHeaderProps {
  agentId?: string | null;
  // The active agent's session id, or null before SessionStart lands.
  sessionId: string | null;
  // Model the agent was launched with, when known (e.g. launcher pick or
  // inherited on fork). Shell-typed launches often omit it.
  model?: string | null;
  // Sessions in this agent's folder for the top-left session switcher; the
  // active one is whichever matches transcriptPath.
  transcriptOptions: TranscriptOption[];
  transcriptPath: string | null;
  onSelectTranscript: (path: string | null) => void;
  onRefreshSessions?: () => Promise<void>;
  showQueueSplit: boolean;
  queueSplit: boolean;
  onToggleQueueSplit: () => void;
  browserOpen: boolean;
  onToggleBrowser: () => void;
  // Workspace artifact-tray entries for this pane's group. Zero hides the
  // paperclip entirely; a count increase pulses it once.
  artifactCount?: number;
  artifactTrayOpen?: boolean;
  onToggleArtifactTray?: () => void;
  transcriptExpanded: boolean;
  showTerminalPipToggle: boolean;
  terminalPipEnabled: boolean;
  onToggleTerminalPip: () => void;
  transcriptShortcutLabel: string;
  onToggleTranscriptExpanded: () => void;
  onCollapseRightBar: () => void;
  // Inserts saved-prompt text into this pane's composer; absent when the pane
  // has no agent composer, which disables the prompt-library trigger.
  onInsertPrompt?: (text: string) => void;
  // Pins the latest user message to the top of the transcript while its reply
  // scrolls. Active chrome matches the other header toggles.
  stickyUserMessages: boolean;
  onToggleStickyUserMessages: () => void;
  notificationLog: NotificationLogEntry[];
  showNotifications: boolean;
  onShowNotificationsChange: (show: boolean) => void;
  onMarkNotificationRead: (id: string) => void;
  onMarkAllNotificationsRead: () => void;
  onClearNotification: (id: string) => void;
  onOpenNotificationPane: (paneId: string) => void;
}

export default function TurnPaneHeader({
  agentId,
  sessionId,
  model,
  transcriptOptions,
  transcriptPath,
  onSelectTranscript,
  onRefreshSessions,
  showQueueSplit,
  queueSplit,
  onToggleQueueSplit,
  browserOpen,
  onToggleBrowser,
  artifactCount = 0,
  artifactTrayOpen = false,
  onToggleArtifactTray,
  transcriptExpanded,
  showTerminalPipToggle,
  terminalPipEnabled,
  onToggleTerminalPip,
  transcriptShortcutLabel,
  onToggleTranscriptExpanded,
  onCollapseRightBar,
  onInsertPrompt,
  stickyUserMessages,
  onToggleStickyUserMessages,
  notificationLog,
  showNotifications,
  onShowNotificationsChange,
  onMarkNotificationRead,
  onMarkAllNotificationsRead,
  onClearNotification,
  onOpenNotificationPane,
}: TurnPaneHeaderProps) {
  const [sessionMenuOpen, setSessionMenuOpen] = useState(false);
  const [refreshingSessions, setRefreshingSessions] = useState(false);
  // One pulse when a new artifact lands (the count ticks up), so an agent
  // opening a file is noticeable without stealing focus.
  const [artifactPulse, setArtifactPulse] = useState(false);
  const prevArtifactCountRef = useRef(artifactCount);
  useEffect(() => {
    const previous = prevArtifactCountRef.current;
    prevArtifactCountRef.current = artifactCount;
    if (artifactCount > previous) {
      setArtifactPulse(true);
      const timer = window.setTimeout(() => setArtifactPulse(false), 1900);
      return () => window.clearTimeout(timer);
    }
  }, [artifactCount]);
  const sessionTriggerRef = useRef<HTMLButtonElement | null>(null);
  const sessionPopoverRef = useRef<HTMLDivElement | null>(null);
  const closeSessionMenu = useCallback(() => setSessionMenuOpen(false), []);
  const sessionPos = useAnchoredPopover({
    open: sessionMenuOpen,
    onClose: closeSessionMenu,
    triggerRef: sessionTriggerRef,
    popoverRef: sessionPopoverRef,
    preferredWidth: SESSION_MENU_PREFERRED_WIDTH,
    paneRect: turnPaneRectFrom,
    align: "start",
    prefer: "below",
  });
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  // Sorted newest first so recent sessions appear at the top of the menu.
  // Memoized: the header re-renders with every app render, and re-sorting the
  // (up to 30-entry) list each time was avoidable churn.
  const sessionOptions = useMemo(
    () => [...transcriptOptions].sort((a, b) => b.modifiedMs - a.modifiedMs),
    [transcriptOptions],
  );
  const canOpenSessionMenu = Boolean(sessionId || sessionOptions.length > 0);
  const modelLabel = model?.trim() || null;
  const sessionLabel = sessionId
    ? modelLabel
      ? `(${modelLabel}) Session: ${sessionId}`
      : `Session: ${sessionId}`
    : "New session";

  // Clear any pending toast timer on unmount so it can't fire into a gone component.
  useEffect(() => {
    return () => {
      if (toastTimer.current !== null) {
        window.clearTimeout(toastTimer.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!canOpenSessionMenu) {
      setSessionMenuOpen(false);
    }
  }, [canOpenSessionMenu]);

  const selectTranscript = (path: string | null) => {
    setSessionMenuOpen(false);
    onSelectTranscript(path);
  };

  const refreshSessions = useCallback(async () => {
    if (!onRefreshSessions || refreshingSessions) {
      return;
    }
    setRefreshingSessions(true);
    try {
      await onRefreshSessions();
    } finally {
      setRefreshingSessions(false);
    }
  }, [onRefreshSessions, refreshingSessions]);

  const copySessionId = async () => {
    if (!sessionId) {
      return;
    }
    try {
      await writeClipboardText(sessionId);
      setToast("Copied session id");
    } catch {
      setToast("Couldn’t copy session id");
    }
    if (toastTimer.current !== null) {
      window.clearTimeout(toastTimer.current);
    }
    toastTimer.current = window.setTimeout(() => {
      setToast(null);
      toastTimer.current = null;
    }, COPIED_TOAST_MS);
  };

  return (
    <div className="turn-pane-header">
      <div className="turn-pane-session-control">
        {canOpenSessionMenu ? (
          <Button variant="unstyled"
            ref={sessionTriggerRef}
            type="button"
            className="link-button turn-pane-session turn-pane-session-trigger"
            title="Session actions"
            aria-haspopup="menu"
            aria-expanded={sessionMenuOpen}
            onClick={() => {
              if (sessionMenuOpen) {
                setSessionMenuOpen(false);
              } else {
                setSessionMenuOpen(true);
                void refreshSessions();
              }
            }}
          >
            {sessionLabel}
          </Button>
        ) : (
          <span className="turn-pane-session">{sessionLabel}</span>
        )}
        {sessionMenuOpen
          ? createPortal(
              <Menu
                ref={sessionPopoverRef}
                className="popover-surface turn-pane-session-menu"
                role="menu"
                style={sessionPos ? { ...sessionPos, maxHeight: Math.min(SESSION_MENU_MAX_HEIGHT, typeof sessionPos.maxHeight === "number" ? sessionPos.maxHeight : SESSION_MENU_MAX_HEIGHT) } : { left: -9999, top: -9999 }}
              >
                <Button variant="unstyled"
                  type="button"
                  role="menuitem"
                  className="menu-item turn-pane-session-menu-item"
                  disabled={!sessionId}
                  onClick={() => {
                    setSessionMenuOpen(false);
                    void copySessionId();
                  }}
                >
                  Copy Session ID
                </Button>
                {onRefreshSessions ? (
                  <Button variant="unstyled"
                    type="button"
                    role="menuitem"
                    className="menu-item turn-pane-session-menu-item"
                    disabled={refreshingSessions}
                    onClick={() => void refreshSessions()}
                  >
                    {refreshingSessions ? "Refreshing sessions…" : "Refresh sessions"}
                  </Button>
                ) : null}
                {sessionOptions.length > 0 ? (
                  <>
                    <div className="menu-divider turn-pane-session-menu-divider" role="separator" />
                    <div className="turn-pane-session-menu-label">Select Session</div>
                    <div
                      className="turn-pane-session-list"
                      role="group"
                      aria-label="Select Session"
                    >
                      {sessionOptions.map((option) => {
                        const active = option.path === transcriptPath;
                        return (
                          <Button variant="unstyled"
                            key={option.path}
                            type="button"
                            role="menuitemcheckbox"
                            aria-checked={active}
                            className={`menu-item turn-pane-session-menu-item session-menu-item${
                              active ? " is-active" : ""
                            }`}
                            onClick={() => selectTranscript(active ? null : option.path)}
                          >
                            <span className="session-menu-title">{sessionMenuTitle(option)}</span>
                            <span className="session-menu-meta">
                              {formatRelativeTime(option.modifiedMs)}
                              {option.boundToOtherAgent ? " · In use" : ""}
                            </span>
                          </Button>
                        );
                      })}
                    </div>
                  </>
                ) : null}
              </Menu>,
              document.body,
            )
          : null}
      </div>
      <div className="turn-pane-header-controls">
        <PromptLibraryMenu agentId={agentId} onInsert={onInsertPrompt} />
        <NotificationJournalMenu
          entries={notificationLog}
          showNotifications={showNotifications}
          onShowNotificationsChange={onShowNotificationsChange}
          onMarkRead={onMarkNotificationRead}
          onMarkAllRead={onMarkAllNotificationsRead}
          onClear={onClearNotification}
          onOpenPane={onOpenNotificationPane}
        />
        <Button variant="unstyled"
          type="button"
          className={`control-button turn-pane-header-button${
            stickyUserMessages ? " is-active" : ""
          }`}
          title={
            stickyUserMessages
              ? "Unpin user message from top of transcripts"
              : "Pin user message at top of transcripts"
          }
          aria-label={
            stickyUserMessages
              ? "Unpin user message from top of transcripts"
              : "Pin user message at top of transcripts"
          }
          aria-pressed={stickyUserMessages}
          onClick={onToggleStickyUserMessages}
        >
          <Pin size={14} aria-hidden="true" />
        </Button>
        {showQueueSplit ? (
          <Button variant="unstyled"
            type="button"
            className={`control-button turn-pane-header-button${queueSplit ? " is-active" : ""}`}
            title={queueSplit ? "Use floating queue" : "Split transcript and queue"}
            aria-label={queueSplit ? "Use floating queue" : "Split transcript and queue"}
            aria-pressed={queueSplit}
            onClick={onToggleQueueSplit}
          >
            <SquareCenterlineDashedVertical size={14} aria-hidden="true" />
          </Button>
        ) : null}
        <Button variant="unstyled"
          type="button"
          className={`control-button turn-pane-header-button${browserOpen ? " is-active" : ""}`}
          title={browserOpen ? "Hide browser" : "Show browser"}
          aria-label={browserOpen ? "Hide browser" : "Show browser"}
          aria-pressed={browserOpen}
          onClick={onToggleBrowser}
        >
          <Globe size={14} aria-hidden="true" />
        </Button>
        {artifactCount > 0 && onToggleArtifactTray ? (
          <Button variant="unstyled"
            type="button"
            className={`control-button turn-pane-header-button artifact-tray-toggle${
              artifactTrayOpen ? " is-active" : ""
            }${artifactPulse ? " is-pulsing" : ""}`}
            title={artifactTrayOpen ? "Hide artifact tray" : "Show artifact tray"}
            aria-label={artifactTrayOpen ? "Hide artifact tray" : "Show artifact tray"}
            aria-pressed={artifactTrayOpen}
            onClick={onToggleArtifactTray}
          >
            <Paperclip size={14} aria-hidden="true" />
            <span className="artifact-tray-badge">{artifactCount}</span>
          </Button>
        ) : null}
        {showTerminalPipToggle ? (
          <Button variant="unstyled"
            type="button"
            className={`control-button turn-pane-header-button${
              terminalPipEnabled ? " is-active" : ""
            }`}
            title={terminalPipEnabled ? "Hide terminal preview" : "Show terminal preview"}
            aria-label={
              terminalPipEnabled
                ? "Hide terminal picture in picture"
                : "Show terminal picture in picture"
            }
            aria-pressed={terminalPipEnabled}
            onClick={onToggleTerminalPip}
          >
            <PictureInPicture2 size={14} aria-hidden="true" />
          </Button>
        ) : null}
        <Button variant="unstyled"
          type="button"
          className={`control-button turn-pane-header-button${transcriptExpanded ? " is-active" : ""}`}
          title={
            `${transcriptExpanded ? "Restore transcript" : "Expand transcript"} (${transcriptShortcutLabel})`
          }
          aria-label={transcriptExpanded ? "Restore transcript" : "Expand transcript"}
          aria-pressed={transcriptExpanded}
          onClick={onToggleTranscriptExpanded}
        >
          <ScrollText size={14} aria-hidden="true" />
        </Button>
        <div className="turn-pane-sidebar-controls">
          <Button variant="unstyled"
            type="button"
            className="icon-button turn-pane-header-button"
            title="Collapse right bar (⇧⌘L)"
            aria-label="Collapse right bar"
            onClick={onCollapseRightBar}
          >
            <PanelRightClose size={14} aria-hidden="true" />
          </Button>
        </div>
      </div>
      {/* Portaled to <body> so the fixed-position toast escapes the header's
          stacking context (position:absolute + z-index), which would otherwise
          trap it and keep it from showing — unlike the composer toast, whose
          wrapper sets no z-index. */}
      {toast
        ? createPortal(
            <div className="composer-toast" role="status" aria-live="polite">
              {toast}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}
