import { unknownErrorMessage } from "../../lib/errors";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type UserNotificationItem,
  type UserNotificationTone,
} from "../../components/UserNotificationStack";
import { normalizeNotificationLog, type NotificationLogEntry } from "../../lib/notificationLog";
import { type CompletionSoundId } from "../../lib/completionSounds";
import { type AppSettings } from "../../lib/settings";
import {
  markNotificationRead,
  markAllNotificationsRead,
  clearAllNotifications,
  clearNotificationLogEntry,
  playCompletionSound,
  getNotificationPermission,
  requestNotificationPermission,
  type NotificationPermissionInfo,
} from "../../lib/api";
import type { PaneInfo, QmuxEvent } from "../../types";

import type { RefObject } from "react";

type NotificationsOptions = {
  panesRef: RefObject<PaneInfo[]>;
  settingsRef: RefObject<AppSettings>;
  settingsOpen: boolean;
  showAppToast: (message: string, tone?: "normal" | "warning") => void;
  focusPaneTab: (paneId: string) => void;
};

export function useNotifications({
  panesRef, settingsRef, settingsOpen, showAppToast, focusPaneTab,
}: NotificationsOptions) {
  const [userNotifications, setUserNotifications] = useState<UserNotificationItem[]>([]);
  const [notificationLog, setNotificationLog] = useState<NotificationLogEntry[]>([]);
  const notificationLogRevisionRef = useRef(0);
  const [notificationPermission, setNotificationPermission] =
    useState<NotificationPermissionInfo | null>(null);
  const [notificationPermissionBusy, setNotificationPermissionBusy] = useState(false);
  useEffect(() => {
    if (!settingsOpen) return;
    let disposed = false;
    void getNotificationPermission()
      .then((permission) => {
        if (!disposed) setNotificationPermission(permission);
      })
      .catch(() => {
        if (!disposed) {
          setNotificationPermission({ supported: false, status: "Unavailable" });
        }
      });
    return () => {
      disposed = true;
    };
  }, [settingsOpen]);

  const testCompletionSound = useCallback(async (soundId: CompletionSoundId) => {
    try {
      await playCompletionSound(soundId);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      showAppToast(`Couldn't play completion sound: ${message}`, "warning");
    }
  }, []);

  const enableNativeNotifications = useCallback(async () => {
    setNotificationPermissionBusy(true);
    try {
      setNotificationPermission(await requestNotificationPermission());
    } catch (err) {
      showAppToast(
        `Couldn't enable native notifications: ${unknownErrorMessage(err)}`,
        "warning",
      );
    } finally {
      setNotificationPermissionBusy(false);
    }
  }, []);

  const handleUserNotificationRequested = useCallback((event: QmuxEvent) => {
    const { id, title, body, tone, timeoutMs, sound, createdAt } = event.payload;
    if (
      typeof id !== "string" ||
      typeof title !== "string" ||
      typeof body !== "string" ||
      typeof timeoutMs !== "number" ||
      !Number.isFinite(timeoutMs)
    ) {
      return;
    }
    const normalizedTone: UserNotificationTone =
      tone === "success" || tone === "warning" || tone === "error" ? tone : "info";
    setUserNotifications((current) =>
      [
        ...current.filter((notification) => notification.id !== id),
        {
          id,
          title,
          body,
          tone: normalizedTone,
          timeoutMs: Math.min(30_000, Math.max(1_000, timeoutMs)),
          paneId: event.paneId ?? null,
          createdAt:
            typeof createdAt === "number" && Number.isFinite(createdAt)
              ? createdAt
              : Date.now(),
        },
      ].slice(-20),
    );
    if (sound === true) {
      void playCompletionSound(settingsRef.current.completionSound).catch(() => undefined);
    }
  }, []);

  const handleNotificationLogChanged = useCallback((event: QmuxEvent) => {
    notificationLogRevisionRef.current += 1;
    setNotificationLog(normalizeNotificationLog(event.payload));
  }, []);

  const notificationOpenPaneRef = useRef<(paneId: string) => void>(() => undefined);
  notificationOpenPaneRef.current = (paneId) => {
    if (panesRef.current.some((pane) => pane.id === paneId)) {
      focusPaneTab(paneId);
    }
  };
  const handleNotificationOpenPane = useCallback(
    (paneId: string) => notificationOpenPaneRef.current(paneId),
    [],
  );
  const dismissUserNotification = useCallback((id: string) => {
    setUserNotifications((current) =>
      current.filter((notification) => notification.id !== id),
    );
  }, []);
  const adoptNotificationLog = useCallback((value: unknown) => {
    notificationLogRevisionRef.current += 1;
    setNotificationLog(normalizeNotificationLog(value));
  }, []);
  const handleMarkNotificationRead = useCallback((id: string) => {
    void markNotificationRead(id).then(adoptNotificationLog).catch(() => undefined);
  }, [adoptNotificationLog]);
  const handleMarkAllNotificationsRead = useCallback(() => {
    void markAllNotificationsRead().then(adoptNotificationLog).catch(() => undefined);
  }, [adoptNotificationLog]);
  const handleClearAllNotifications = useCallback(() => {
    setUserNotifications([]);
    void clearAllNotifications().then(adoptNotificationLog).catch(() => undefined);
  }, [adoptNotificationLog]);
  const handleClearNotification = useCallback((id: string) => {
    dismissUserNotification(id);
    void clearNotificationLogEntry(id).then(adoptNotificationLog).catch(() => undefined);
  }, [adoptNotificationLog, dismissUserNotification]);

  function notificationRevision() {
    return notificationLogRevisionRef.current;
  }

  function hydrateNotificationLog(log: unknown, revision: number) {
    if (notificationLogRevisionRef.current === revision) {
      setNotificationLog(normalizeNotificationLog(log));
    }
  }

  return {
    userNotifications, notificationLog, notificationPermission, notificationPermissionBusy,
    testCompletionSound, enableNativeNotifications, handleUserNotificationRequested,
    handleNotificationLogChanged, handleNotificationOpenPane, dismissUserNotification,
    handleMarkNotificationRead, handleMarkAllNotificationsRead, handleClearAllNotifications,
    handleClearNotification, notificationRevision, hydrateNotificationLog,
  };
}
