import type { SetStateAction, Dispatch } from "react";
import { SettingsGroup, SettingsRow, Switch } from "../../../components/ui";
import type { AppSettings } from "../../../lib/settings";

type AdvancedSettingsProps = {
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
};

export function AdvancedSettings({
  settings, setSettings,
}: AdvancedSettingsProps) {
  return (
    <SettingsGroup>
      <SettingsRow
        label="Show debug panel"
        labelFor="settings-debug-panel"
        searchText="diagnostics developer logs"
      >
        <Switch
          id="settings-debug-panel"
          checked={settings.showDebugPanel}
          onChange={(showDebugPanel) =>
            setSettings((current) => ({ ...current, showDebugPanel }))
          }
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
