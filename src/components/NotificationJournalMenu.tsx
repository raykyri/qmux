import { useAnchoredPopover } from "./ui/hooks/useAnchoredPopover";
import { Bell, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { turnPaneRectFrom } from "../lib/appHelpers";
import type { NotificationLogEntry } from "../lib/notificationLog";
import { notificationLogHasUnread } from "../lib/notificationLog";
import { Button } from "./ui";
import { useConfirm } from "../hooks/useConfirm";
import { formatShortRelativeTime } from "./UserNotificationStack";

const MENU_PREFERRED_WIDTH = 340;

interface NotificationJournalMenuProps {
  entries: NotificationLogEntry[];
  onMarkRead: (id: string) => void;
  onMarkAllRead: () => void;
  onClearAll: () => void;
  onClear: (id: string) => void;
  onOpenPane: (paneId: string) => void;
}

export default function NotificationJournalMenu({
  entries,
  onMarkRead,
  onMarkAllRead,
  onClearAll,
  onClear,
  onOpenPane,
}: NotificationJournalMenuProps) {
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const pos = useAnchoredPopover({
    open,
    onClose: () => setOpen(false),
    triggerRef,
    popoverRef,
    preferredWidth: MENU_PREFERRED_WIDTH,
    paneRect: turnPaneRectFrom,
    align: "end",
    prefer: "below",
    // This menu owns dismissal while nested menus or dialogs are active.
    suspended: true,
  });
  const { confirm, dialog: confirmDialog } = useConfirm();
  const hasUnread = notificationLogHasUnread(entries);
  const newestFirst = [...entries].reverse();

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [open]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (target instanceof Element && target.closest(".confirm-dialog-backdrop")) {
        return;
      }
      if (!triggerRef.current?.contains(target) && !popoverRef.current?.contains(target)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") {
        return;
      }
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open]);

  const clearEntry = async (entry: NotificationLogEntry) => {
    const confirmed = await confirm({
      message: `Clear “${entry.title}”? This cannot be undone.`,
      confirmLabel: "Clear",
    });
    if (confirmed) {
      onClear(entry.id);
    }
  };

  const clearAll = async () => {
    if (entries.length === 0) return;
    if (await confirm({
      message: "Clear all notifications? This cannot be undone.",
      confirmLabel: "Clear all",
    })) {
      onClearAll();
      triggerRef.current?.focus();
    }
  };

  return (
    <div className="notification-journal">
      <button
        ref={triggerRef}
        type="button"
        className={`control-button turn-pane-header-button${open ? " is-active" : ""}`}
        title="Journal"
        aria-label="Journal"
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        <Bell size={14} aria-hidden="true" />
        {hasUnread ? (
          <span className="notification-journal-unread-dot" aria-hidden="true" />
        ) : null}
      </button>
      {open
        ? createPortal(
            <div
              ref={popoverRef}
              className="popover-surface notification-journal-menu"
              role="dialog"
              aria-label="Journal"
              style={pos ?? { left: -9999, top: -9999 }}
            >
              <div className="notification-journal-toolbar">
                <div className="notification-journal-toolbar-actions">
                  <Button
                    className="notification-journal-mark-all"
                    disabled={!hasUnread}
                    onClick={onMarkAllRead}
                  >
                    Mark all read
                  </Button>
                  <Button
                    className="notification-journal-mark-all"
                    disabled={entries.length === 0}
                    onClick={() => void clearAll()}
                  >
                    Clear all
                  </Button>
                </div>
              </div>
              <div className="notification-journal-feed" role="feed" aria-label="Notifications">
                {newestFirst.length === 0 ? (
                  <p className="notification-journal-empty">No notifications yet</p>
                ) : (
                  newestFirst.map((entry) => (
                    <article
                      key={entry.id}
                      className={`notification-journal-item${entry.read ? "" : " is-unread"}`}
                    >
                      <div className="notification-journal-item-heading">
                        {!entry.read ? (
                          <span className="notification-journal-item-dot" aria-hidden="true" />
                        ) : null}
                        <strong>{entry.title}</strong>
                        <time
                          className="notification-journal-item-time"
                          dateTime={new Date(entry.createdAt).toISOString()}
                        >
                          {formatShortRelativeTime(entry.createdAt, now)}
                        </time>
                        <Button
                          variant="icon"
                          className="notification-journal-clear"
                          aria-label={`Clear ${entry.title}`}
                          title="Clear notification"
                          onClick={() => void clearEntry(entry)}
                        >
                          <X size={13} aria-hidden="true" />
                        </Button>
                      </div>
                      <p className="notification-journal-item-body">{entry.body}</p>
                      {entry.paneId || !entry.read ? (
                        <div className="notification-journal-item-actions">
                          {entry.paneId ? (
                            <button
                              type="button"
                              className="control-button"
                              onClick={() => {
                                onOpenPane(entry.paneId!);
                                if (!entry.read) {
                                  onMarkRead(entry.id);
                                }
                                setOpen(false);
                              }}
                            >
                              Open pane
                            </button>
                          ) : null}
                          {!entry.read ? (
                            <button
                              type="button"
                              className="control-button"
                              onClick={() => onMarkRead(entry.id)}
                            >
                              Mark read
                            </button>
                          ) : null}
                        </div>
                      ) : null}
                    </article>
                  ))
                )}
              </div>
            </div>,
            document.body,
          )
        : null}
      {confirmDialog}
    </div>
  );
}
