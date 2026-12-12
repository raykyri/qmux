import { unknownErrorMessage } from "../../../lib/errors";
import { useEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";
import { showHideShortcutConflict } from "../../../lib/appShortcuts";
import {
  getGlobalTaskLauncherHotkey,
  getShowHideShortcut,
  setGlobalTaskLauncherHotkey,
  setShowHideShortcut,
  setShowHideShortcutCaptureActive,
} from "../../../lib/api";
import type { GlobalTaskLauncherHotkey, GlobalTaskLauncherSetting } from "../../../types";
import type { ShowHideShortcutSetting } from "../../../lib/api";

function shortcutKeyLabel(event: KeyboardEvent | ReactKeyboardEvent): string | null {
  if (
    event.key === "Shift" ||
    event.key === "Control" ||
    event.key === "Alt" ||
    event.key === "Meta"
  ) {
    return null;
  }

  const code = event.code;
  if (/^Key[A-Z]$/.test(code)) {
    return code.slice(3);
  }
  if (/^Digit[0-9]$/.test(code)) {
    return code.slice(5);
  }
  if (/^F(?:[1-9]|1[0-9]|2[0-4])$/.test(code)) {
    return code;
  }
  if (/^Numpad[0-9]$/.test(code)) {
    return code;
  }

  switch (code) {
    case "Space":
    case "Enter":
    case "Tab":
    case "Backspace":
    case "Delete":
    case "Home":
    case "End":
    case "PageUp":
    case "PageDown":
    case "Insert":
    case "CapsLock":
      return code;
    case "Escape":
      return "Escape";
    case "ArrowUp":
      return "Up";
    case "ArrowDown":
      return "Down";
    case "ArrowLeft":
      return "Left";
    case "ArrowRight":
      return "Right";
    case "Minus":
      return "-";
    case "Equal":
      return "=";
    case "BracketLeft":
      return "[";
    case "BracketRight":
      return "]";
    case "Backslash":
      return "\\";
    case "Semicolon":
      return ";";
    case "Quote":
      return "'";
    case "Comma":
      return ",";
    case "Period":
      return ".";
    case "Slash":
      return "/";
    case "Backquote":
      return "`";
    case "NumpadAdd":
    case "NumpadDecimal":
    case "NumpadDivide":
    case "NumpadEnter":
    case "NumpadEqual":
    case "NumpadMultiply":
    case "NumpadSubtract":
      return code;
    case "AudioVolumeDown":
      return "VolumeDown";
    case "AudioVolumeUp":
      return "VolumeUp";
    case "AudioVolumeMute":
      return "VolumeMute";
    case "MediaPlayPause":
    case "MediaStop":
    case "MediaTrackNext":
    case "MediaTrackPrevious":
      return code;
    default:
      return null;
  }
}

function shortcutFromKeyboardEvent(
  event: KeyboardEvent | ReactKeyboardEvent,
): { accelerator: string | null; error: string | null } {
  const key = shortcutKeyLabel(event);
  if (!key) {
    return { accelerator: null, error: null };
  }

  const modifiers: string[] = [];
  if (event.ctrlKey) {
    modifiers.push("Control");
  }
  if (event.altKey) {
    modifiers.push("Option");
  }
  if (event.shiftKey) {
    modifiers.push("Shift");
  }
  if (event.metaKey) {
    modifiers.push("Command");
  }
  if (modifiers.length === 0) {
    return {
      accelerator: null,
      error: "Use at least one modifier, such as Option or Command.",
    };
  }

  return { accelerator: [...modifiers, key].join("+"), error: null };
}

type ShortcutCaptureOptions = {
  settingsOpen: boolean;
};

export function useShortcutCapture({
  settingsOpen,
}: ShortcutCaptureOptions) {
  const [showHideShortcutSetting, setShowHideShortcutSetting] =
    useState<ShowHideShortcutSetting>({
      accelerator: null,
      registered: false,
      error: null,
      captureActive: false,
    });
  const [showHideShortcutSaving, setShowHideShortcutSaving] = useState(false);
  const showHideShortcutRequestRef = useRef(0);
  const [globalTaskLauncherSetting, setGlobalTaskLauncherSetting] =
    useState<GlobalTaskLauncherSetting>({
      hotkey: null,
      registered: false,
      error: null,
    });
  const [globalTaskLauncherHotkeySaving, setGlobalTaskLauncherHotkeySaving] =
    useState(false);
  const globalTaskLauncherHotkeyRequestRef = useRef(0);
  const showHideShortcutValue = showHideShortcutSetting.accelerator ?? "";
  const showHideShortcutMessage =
    showHideShortcutSetting.error ??
    (showHideShortcutValue &&
    !showHideShortcutSetting.registered &&
    !showHideShortcutSetting.captureActive
      ? "Shortcut is saved but not active."
      : null);
  // A system-wide hotkey consumes its chord before the app sees any key event,
  // so a registration that collides with an in-app shortcut silently disables
  // that command everywhere. Warn, don't block: the collision may be wanted.
  const showHideShortcutConflictLabel = showHideShortcutConflict(
    showHideShortcutValue || null,
  );
  const globalTaskLauncherHotkeyMessage =
    globalTaskLauncherSetting.error ??
    (globalTaskLauncherSetting.hotkey && !globalTaskLauncherSetting.registered
      ? "Global quick launch hotkey is not active."
      : null);

  useEffect(() => {
    let disposed = false;
    void getGlobalTaskLauncherHotkey()
      .then((setting) => {
        if (!disposed) setGlobalTaskLauncherSetting(setting);
      })
      .catch((err) => {
        if (!disposed) {
          setGlobalTaskLauncherSetting((current) => ({
            ...current,
            registered: false,
            error: unknownErrorMessage(err),
          }));
        }
      });
    return () => {
      disposed = true;
    };
  }, []);

  useEffect(() => {
    let disposed = false;
    void getShowHideShortcut()
      .then((setting) => {
        if (!disposed) {
          setShowHideShortcutSetting(setting);
        }
      })
      .catch((err) => {
        if (!disposed) {
          setShowHideShortcutSetting({
            accelerator: null,
            registered: false,
            error: unknownErrorMessage(err),
            captureActive: false,
          });
        }
      });
    return () => {
      disposed = true;
    };
  }, []);

  // Closing Settings can unmount the focused capture input without a reliable
  // blur event. Always restore the configured global shortcut in that case.
  useEffect(() => {
    if (!settingsOpen && showHideShortcutSetting.captureActive) {
      setShowHideShortcutCapturing(false);
    }
  }, [settingsOpen, showHideShortcutSetting.captureActive]);

  async function updateShowHideShortcut(accelerator: string | null) {
    const request = ++showHideShortcutRequestRef.current;
    setShowHideShortcutSaving(true);
    setShowHideShortcutSetting((current) => ({
      ...current,
      accelerator,
      error: null,
    }));
    try {
      const setting = await setShowHideShortcut(accelerator);
      if (showHideShortcutRequestRef.current === request) {
        setShowHideShortcutSetting(setting);
      }
    } catch (err) {
      if (showHideShortcutRequestRef.current === request) {
        setShowHideShortcutSetting((current) => ({
          ...current,
          error: unknownErrorMessage(err),
        }));
      }
    } finally {
      setShowHideShortcutSaving(false);
    }
  }

  async function updateGlobalTaskLauncherHotkey(hotkey: GlobalTaskLauncherHotkey | null) {
    const request = ++globalTaskLauncherHotkeyRequestRef.current;
    setGlobalTaskLauncherHotkeySaving(true);
    setGlobalTaskLauncherSetting((current) => ({ ...current, hotkey, error: null }));
    try {
      const setting = await setGlobalTaskLauncherHotkey(hotkey);
      if (globalTaskLauncherHotkeyRequestRef.current === request) {
        setGlobalTaskLauncherSetting(setting);
      }
    } catch (err) {
      if (globalTaskLauncherHotkeyRequestRef.current === request) {
        setGlobalTaskLauncherSetting((current) => ({
          ...current,
          error: unknownErrorMessage(err),
        }));
      }
    } finally {
      if (globalTaskLauncherHotkeyRequestRef.current === request) {
        setGlobalTaskLauncherHotkeySaving(false);
      }
    }
  }

  function captureShowHideShortcut(event: ReactKeyboardEvent<HTMLInputElement>) {
    event.preventDefault();
    event.stopPropagation();

    const { accelerator, error } = shortcutFromKeyboardEvent(event);
    if (error) {
      setShowHideShortcutSetting((current) => ({ ...current, error }));
      return;
    }
    if (!accelerator) {
      return;
    }
    void updateShowHideShortcut(accelerator);
  }

  function clearShowHideShortcut() {
    void updateShowHideShortcut(null);
  }

  function setShowHideShortcutCapturing(active: boolean) {
    const request = ++showHideShortcutRequestRef.current;
    setShowHideShortcutSetting((current) => ({ ...current, captureActive: active }));
    void setShowHideShortcutCaptureActive(active)
      .then((setting) => {
        if (showHideShortcutRequestRef.current === request) {
          setShowHideShortcutSetting(setting);
        }
      })
      .catch((err) => {
        if (showHideShortcutRequestRef.current === request) {
          setShowHideShortcutSetting((current) => ({
            ...current,
            captureActive: false,
            error: unknownErrorMessage(err),
          }));
        }
      });
  }

  return {
    showHideShortcutSetting, showHideShortcutSaving, globalTaskLauncherSetting,
    globalTaskLauncherHotkeySaving, showHideShortcutValue, showHideShortcutMessage,
    showHideShortcutConflictLabel, globalTaskLauncherHotkeyMessage,
    updateGlobalTaskLauncherHotkey, captureShowHideShortcut, clearShowHideShortcut,
    setShowHideShortcutCapturing,
  };
}
