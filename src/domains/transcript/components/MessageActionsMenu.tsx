import { useAnchoredPopover } from "../../../components/ui/hooks/useAnchoredPopover";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Ellipsis } from "lucide-react";
import { MenuDivider, MenuItem } from "../../../components/ui";
import { turnPaneRectFrom } from "../../../lib/appHelpers";
import { writeClipboardText } from "../../../lib/clipboard";
import { type TranscriptMessageContextMenuPoint } from "../../../lib/messageContextMenu";
import { requestSaveDraftAsPrompt } from "../../../lib/promptLibrary";
import { formatAbsoluteMessageTimestamp } from "../../../lib/turnTimeline";

// Preferred natural width for the message "..." menu; placement clamps to the pane.
const MESSAGE_MENU_PREFERRED_WIDTH = 200;

// How long the "Copied handoff" confirmation stays up before the menu closes.
const HANDOFF_FEEDBACK_MS = 900;

// The "..." menu shown at the right of a message header. Assistant answers can
// open the focused reader from here (the same action as the timestamp arrow).
// Both roles offer Copy and a handoff briefing; user messages can also
// regenerate the tab title, fork from the message, or save to the prompt library.
// Portaled so the scrollable timeline cannot clip it; right-aligned so it grows
// toward the pane center.
export function MessageActionsMenu({
  savePromptAgentId,
  messageText,
  timestamp,
  copyText,
  copyLabel,
  titleGenerationEnabled,
  titleGenerationBusy,
  onRegenerateTitleFromUserMessage,
  onForkFromMessage,
  onCopyHandoff,
  onReadAssistantTurn,
  onBranchAfterTurn,
  contextMenuRequest,
}: {
  savePromptAgentId?: string | null;
  messageText: string;
  timestamp?: number | null;
  copyText: string | (() => string);
  copyLabel: string;
  titleGenerationEnabled: boolean;
  titleGenerationBusy: boolean;
  onRegenerateTitleFromUserMessage: (message: string) => void;
  onForkFromMessage?: (() => void) | null;
  onCopyHandoff?: (() => Promise<boolean>) | null;
  onReadAssistantTurn?: (() => void) | null;
  onBranchAfterTurn?: (triggerEl: HTMLElement) => void;
  contextMenuRequest?: TranscriptMessageContextMenuPoint | null;
}) {
  const [open, setOpen] = useState(false);
  const [contextAnchor, setContextAnchor] = useState<{
    clientX: number;
    clientY: number;
  } | null>(null);
  // A handoff's payload is never on screen, so unlike the plain copy items this
  // one reports what happened instead of closing silently.
  const [handoffState, setHandoffState] = useState<"idle" | "copying" | "copied" | "failed">(
    "idle",
  );
  const handoffTimerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (handoffTimerRef.current !== null) {
        window.clearTimeout(handoffTimerRef.current);
      }
    },
    [],
  );
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const pos = useAnchoredPopover({
    open,
    onClose: () => setOpen(false),
    triggerRef,
    popoverRef,
    preferredWidth: MESSAGE_MENU_PREFERRED_WIDTH,
    paneRect: turnPaneRectFrom,
    anchorPoint: contextAnchor ? { x: contextAnchor.clientX, y: contextAnchor.clientY } : undefined,
    align: contextAnchor ? "start" : "end",
    gap: contextAnchor ? 0 : undefined,
    prefer: "below",
  });

  useEffect(() => {
    if (!contextMenuRequest) {
      return;
    }
    setContextAnchor({
      clientX: contextMenuRequest.clientX,
      clientY: contextMenuRequest.clientY,
    });
    setOpen(true);
  }, [contextMenuRequest]);

  useEffect(() => {
    if (!open) setHandoffState("idle");
  }, [open]);

  return (
    <span className="turn-message-menu">
      <button
        ref={triggerRef}
        type="button"
        className="control-button turn-message-menu-trigger"
        title="Message options"
        aria-label="Message options"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(event) => {
          event.stopPropagation();
          setContextAnchor(null);
          setOpen((current) => !current);
        }}
      >
        <Ellipsis size={14} aria-hidden="true" />
      </button>
      {open
        ? createPortal(
            <div
              ref={popoverRef}
              className="popover-surface popover-surface--context turn-message-menu-popover"
              role="menu"
              onContextMenu={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              style={pos ?? { left: -9999, top: -9999 }}
            >
              {onBranchAfterTurn ? (
                <MenuItem
                  tabIndex={0}
                  className="turn-message-menu-item"
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpen(false);
                    if (triggerRef.current) onBranchAfterTurn(triggerRef.current);
                  }}
                >
                  Branch after turn
                </MenuItem>
              ) : null}
              {onReadAssistantTurn ? (
                <MenuItem
                  tabIndex={0}
                  className="turn-message-menu-item"
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpen(false);
                    onReadAssistantTurn();
                  }}
                >
                  Open turn in new window
                </MenuItem>
              ) : null}
              {onForkFromMessage ? (
                <MenuItem
                  tabIndex={0}
                  className="turn-message-menu-item"
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpen(false);
                    onForkFromMessage();
                  }}
                >
                  <span className="turn-message-menu-label">Fork before turn</span>
                  <span className="turn-message-menu-badge">Preview</span>
                </MenuItem>
              ) : null}
              {onBranchAfterTurn || onReadAssistantTurn || onForkFromMessage ? (
                <div className="menu-divider" role="separator" />
              ) : null}
              {titleGenerationEnabled ? (
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item turn-message-menu-item"
                  disabled={titleGenerationBusy}
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpen(false);
                    onRegenerateTitleFromUserMessage?.(messageText);
                  }}
                >
                  {titleGenerationBusy ? "Regenerating title…" : "Regenerate title"}
                </button>
              ) : null}
              <button
                type="button"
                role="menuitem"
                className="menu-item turn-message-menu-item"
                onClick={(event) => {
                  event.stopPropagation();
                  setOpen(false);
                  void writeClipboardText(typeof copyText === "string" ? copyText : copyText());
                }}
              >
                {copyLabel}
              </button>
              {onCopyHandoff ? (
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item turn-message-menu-item"
                  title="Copy the conversation up to this message as a briefing for another coding agent"
                  disabled={handoffState === "copying"}
                  onClick={(event) => {
                    event.stopPropagation();
                    if (handoffState === "copying") {
                      return;
                    }
                    setHandoffState("copying");
                    void onCopyHandoff().then(
                      (copied) => {
                        setHandoffState(copied ? "copied" : "failed");
                        // A failure stays on screen until the menu is
                        // dismissed; only the confirmation self-closes.
                        if (!copied) {
                          return;
                        }
                        if (handoffTimerRef.current !== null) {
                          window.clearTimeout(handoffTimerRef.current);
                        }
                        handoffTimerRef.current = window.setTimeout(() => {
                          handoffTimerRef.current = null;
                          setOpen(false);
                        }, HANDOFF_FEEDBACK_MS);
                      },
                      () => setHandoffState("failed"),
                    );
                  }}
                >
                  {handoffState === "copying"
                    ? "Copying handoff…"
                    : handoffState === "copied"
                      ? "Copied handoff"
                      : handoffState === "failed"
                        ? "Handoff copy failed"
                        : "Copy handoff"}
                </button>
              ) : null}
              {savePromptAgentId ? (
                <button
                  type="button"
                  role="menuitem"
                  className="menu-item turn-message-menu-item"
                  onClick={(event) => {
                    event.stopPropagation();
                    setOpen(false);
                    requestSaveDraftAsPrompt(
                      savePromptAgentId,
                      typeof copyText === "string" ? copyText : copyText(),
                    );
                  }}
                >
                  Save to prompt library
                </button>
              ) : null}
              {typeof timestamp === "number" && Number.isFinite(new Date(timestamp).getTime()) ? (
                <>
                  <MenuDivider />
                  <div className="turn-message-menu-time">
                    <time dateTime={new Date(timestamp).toISOString()}>
                      {formatAbsoluteMessageTimestamp(timestamp)}
                    </time>
                  </div>
                </>
              ) : null}
            </div>,
            document.body,
          )
        : null}
    </span>
  );
}
