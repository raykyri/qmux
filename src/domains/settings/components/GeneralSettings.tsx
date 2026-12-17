import { openNotificationSettings, type NotificationPermissionInfo } from "../../../lib/api";
import { GLOBAL_TASK_LAUNCHER_HOTKEY_OPTIONS } from "../launcherOptions";
import type { useShortcutCapture } from "../hooks/useShortcutCapture";
import { useState, type SetStateAction, type Dispatch } from "react";
import { Volume2, X } from "lucide-react";
import {
  Button,
  Input,
  Keycaps,
  NativeSelect,
  SettingsGroup,
  SettingsLiteral,
  SettingsRow,
  SettingsStatus,
  Switch,
  classNames,
} from "../../../components/ui";
import { unknownErrorMessage } from "../../../lib/errors";
import { COMPLETION_SOUND_OPTIONS, type CompletionSoundId } from "../../../lib/completionSounds";
import type { AppSettings } from "../../../lib/settings";
import type { GlobalTaskLauncherHotkey } from "../../../types";

type GeneralSettingsProps = {
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  notificationPermission: NotificationPermissionInfo | null;
  notificationPermissionBusy: boolean;
  testCompletionSound: (soundId: CompletionSoundId) => Promise<void>;
  enableNativeNotifications: () => Promise<void>;
  shortcutCapture: ReturnType<typeof useShortcutCapture>;
};

export function GeneralSettings({
  settings, setSettings, notificationPermission, notificationPermissionBusy,
  testCompletionSound, enableNativeNotifications, shortcutCapture,
}: GeneralSettingsProps) {
  const {
    showHideShortcutSetting, showHideShortcutSaving, globalTaskLauncherSetting,
    globalTaskLauncherHotkeySaving, showHideShortcutValue, showHideShortcutMessage,
    showHideShortcutConflictLabel, globalTaskLauncherHotkeyMessage,
    updateGlobalTaskLauncherHotkey, captureShowHideShortcut, clearShowHideShortcut,
    setShowHideShortcutCapturing,
  } = shortcutCapture;
  const [notificationSettingsError, setNotificationSettingsError] = useState<string | null>(null);
  const notificationsDenied =
    notificationPermission?.supported === true && notificationPermission.status === "Denied";

  return (
    <>
      <SettingsGroup title="Shortcuts">
        <SettingsRow
          label="Show and hide qmux"
          labelFor="settings-show-hide-shortcut"
          hintId="settings-show-hide-shortcut-hint"
          searchText="hotkey global keyboard toggle window"
          hint={
            showHideShortcutSaving ? (
              "Saving shortcut…"
            ) : showHideShortcutMessage ? (
              <span className="settings-hint-error">{showHideShortcutMessage}</span>
            ) : showHideShortcutConflictLabel ? (
              <span className="settings-hint-warning">
                {`qmux also uses this shortcut to ${showHideShortcutConflictLabel}. This setting makes it show and hide qmux instead.`}
              </span>
            ) : showHideShortcutSetting.captureActive ? (
              "Press a shortcut that includes a modifier such as ⌥ or ⌘."
            ) : (
              "Works from any app."
            )
          }
        >
          <div
            className={classNames(
              "settings-shortcut-field",
              showHideShortcutSetting.captureActive && "is-capturing",
            )}
          >
            <Input
              id="settings-show-hide-shortcut"
              className="settings-shortcut-input"
              data-shortcut-capture="show-hide"
              value={showHideShortcutValue}
              placeholder="Record shortcut"
              readOnly
              aria-invalid={showHideShortcutMessage ? true : undefined}
              aria-describedby="settings-show-hide-shortcut-hint"
              onPointerDown={() => setShowHideShortcutCapturing(true)}
              onFocus={() => setShowHideShortcutCapturing(true)}
              onBlur={() => setShowHideShortcutCapturing(false)}
              onKeyDown={captureShowHideShortcut}
            />
            <span className="settings-shortcut-display" aria-hidden="true">
              {showHideShortcutSetting.captureActive ? (
                <span className="settings-shortcut-prompt">Press keys…</span>
              ) : showHideShortcutValue ? (
                <Keycaps accelerator={showHideShortcutValue} />
              ) : (
                <span className="settings-shortcut-placeholder">Record shortcut</span>
              )}
            </span>
            {showHideShortcutValue && !showHideShortcutSetting.captureActive ? (
              <button
                type="button"
                className="settings-shortcut-clear"
                aria-label="Clear show and hide shortcut"
                title="Clear"
                disabled={showHideShortcutSaving}
                onClick={clearShowHideShortcut}
              >
                <X size={13} aria-hidden="true" />
              </button>
            ) : null}
          </div>
        </SettingsRow>
        <SettingsRow
          label="Open task launcher"
          labelFor="settings-global-task-launcher-hotkey"
          hintId="settings-global-task-launcher-hotkey-hint"
          searchText="quick launch hotkey global keyboard"
          hint={
            globalTaskLauncherHotkeySaving ? (
              "Saving hotkey…"
            ) : globalTaskLauncherHotkeyMessage ? (
              <span className="settings-hint-error">{globalTaskLauncherHotkeyMessage}</span>
            ) : (
              "Starts a new agent task from any app."
            )
          }
        >
          <NativeSelect
            id="settings-global-task-launcher-hotkey"
            className="settings-select"
            value={globalTaskLauncherSetting.hotkey ?? ""}
            disabled={globalTaskLauncherHotkeySaving}
            aria-invalid={globalTaskLauncherHotkeyMessage ? true : undefined}
            aria-describedby="settings-global-task-launcher-hotkey-hint"
            onChange={(event) =>
              void updateGlobalTaskLauncherHotkey(
                event.currentTarget.value
                  ? (event.currentTarget.value as GlobalTaskLauncherHotkey)
                  : null,
              )
            }
          >
            <option value="">Off</option>
            {GLOBAL_TASK_LAUNCHER_HOTKEY_OPTIONS.map((option) => (
              <option
                key={option.value}
                value={option.value}
                disabled={Boolean(
                  option.accelerator && option.accelerator === showHideShortcutValue,
                )}
              >
                {option.label}
                {option.accelerator === showHideShortcutValue
                  ? " (used by show and hide)"
                  : ""}
              </option>
            ))}
          </NativeSelect>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="System">
        <SettingsRow
          label="Show menu bar icon"
          labelFor="settings-menu-bar-icon"
          searchText="tray status"
        >
          <Switch
            id="settings-menu-bar-icon"
            checked={settings.showMenuBarIcon}
            onChange={(showMenuBarIcon) =>
              setSettings((current) => ({ ...current, showMenuBarIcon }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="Keep Mac awake while agents run"
          labelFor="settings-prevent-sleep"
          hint="Only while the battery is above 10%."
          searchText="sleep caffeinate power"
        >
          <Switch
            id="settings-prevent-sleep"
            checked={settings.preventSleep}
            onChange={(preventSleep) =>
              setSettings((current) => ({ ...current, preventSleep }))
            }
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Alerts">
        <SettingsRow
          label="Completion sound"
          labelFor="settings-completion-sound"
          hint="Plays when an agent finishes its queued work."
          searchText="audio chime done"
        >
          <NativeSelect
            id="settings-completion-sound"
            className="settings-select settings-completion-sound-select"
            value={settings.completionSound}
            onChange={(event) => {
              const completionSound = event.currentTarget.value as CompletionSoundId;
              setSettings((current) => ({ ...current, completionSound }));
              void testCompletionSound(completionSound);
            }}
          >
            {COMPLETION_SOUND_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
          <button
            type="button"
            className="control-button settings-icon-button"
            aria-label="Play completion sound"
            title="Play"
            onClick={() => void testCompletionSound(settings.completionSound)}
          >
            <Volume2 size={14} aria-hidden="true" />
          </button>
        </SettingsRow>
        <SettingsRow
          label="Notifications"
          searchText="native alerts permission system settings qmux notify qmux send"
          status={
            notificationPermission === null ? (
              <SettingsStatus tone="neutral">Checking…</SettingsStatus>
            ) : !notificationPermission.supported ? (
              <SettingsStatus tone="neutral">Unavailable</SettingsStatus>
            ) : notificationPermission.status === "Authorized" ||
              notificationPermission.status === "Provisional" ||
              notificationPermission.status === "Ephemeral" ? (
              <SettingsStatus tone="ok">Allowed</SettingsStatus>
            ) : notificationPermission.status === "Denied" ? (
              <SettingsStatus tone="attention">Off in System Settings</SettingsStatus>
            ) : (
              <SettingsStatus tone="neutral">Not enabled</SettingsStatus>
            )
          }
          hint={
            <>
              Shows notifications from <SettingsLiteral>qmux notify</SettingsLiteral> and <SettingsLiteral>qmux send</SettingsLiteral> while
              qmux is in the background.
              {notificationsDenied ? (
                <>
                  {" "}
                  Enable notifications for qmux in{" "}
                  <Button
                    variant="link"
                    className="settings-hint-link"
                    onClick={() => {
                      setNotificationSettingsError(null);
                      void openNotificationSettings().catch((err: unknown) => {
                        setNotificationSettingsError(unknownErrorMessage(err));
                      });
                    }}
                  >
                    System Settings › Notifications
                  </Button>
                  .
                </>
              ) : null}
              {notificationSettingsError ? (
                <span className="settings-hint-error">{` ${notificationSettingsError}`}</span>
              ) : null}
            </>
          }
        >
          {notificationPermission?.supported &&
          notificationPermission.status !== "Denied" &&
          notificationPermission.status !== "Authorized" &&
          notificationPermission.status !== "Provisional" &&
          notificationPermission.status !== "Ephemeral" ? (
            <button
              type="button"
              className="control-button"
              disabled={notificationPermissionBusy}
              onClick={() => void enableNativeNotifications()}
            >
              {notificationPermissionBusy ? "Enabling…" : "Enable"}
            </button>
          ) : null}
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}
