import type { SetStateAction, Dispatch } from "react";
import {
  NativeSelect,
  SegmentedControl,
  SettingsGroup,
  SettingsRow,
  Switch,
} from "../../../components/ui";
import {
  APPEARANCE_OPTIONS,
  COLOR_THEME_OPTIONS,
  type AppSettings,
  type BodyFontOption,
} from "../../../lib/settings";

type AppearanceSettingsProps = {
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  availableBodyFonts: BodyFontOption[] | null;
};

export function AppearanceSettings({
  settings, setSettings, availableBodyFonts,
}: AppearanceSettingsProps) {
  return (
    <>
      <SettingsGroup title="Theme">
        <SettingsRow
          label="Color theme"
          labelId="settings-color-theme-label"
          hint="Sets the background and accent colors."
          searchText="cool warm accent palette"
        >
          <SegmentedControl
            name="settings-color-theme"
            className="settings-segmented"
            aria-labelledby="settings-color-theme-label"
            value={settings.colorTheme}
            options={COLOR_THEME_OPTIONS.map((option) => ({
              value: option.id,
              label: option.label,
            }))}
            onChange={(colorTheme) => setSettings((current) => ({ ...current, colorTheme }))}
          />
        </SettingsRow>
        <SettingsRow
          label="Appearance"
          labelId="settings-appearance-label"
          searchText="dark mode light mode"
        >
          <SegmentedControl
            name="settings-appearance"
            className="settings-segmented"
            aria-labelledby="settings-appearance-label"
            value={settings.appearance}
            options={APPEARANCE_OPTIONS.map((option) => ({
              value: option.id,
              label: option.label,
            }))}
            onChange={(appearance) => setSettings((current) => ({ ...current, appearance }))}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Interface">
        <SettingsRow
          label="Interface font"
          labelFor="settings-body-font"
          searchText="body typeface"
        >
          <NativeSelect
            id="settings-body-font"
            className="settings-select"
            value={availableBodyFonts === null ? "" : settings.bodyFontId}
            disabled={availableBodyFonts === null}
            onChange={(event) => {
              const bodyFontId = event.currentTarget.value;
              setSettings((current) => ({ ...current, bodyFontId }));
            }}
          >
            {availableBodyFonts === null ? (
              <option value="">Detecting installed fonts…</option>
            ) : (
              availableBodyFonts.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.label}
                </option>
              ))
            )}
          </NativeSelect>
        </SettingsRow>
        <SettingsRow
          label="Show shortcut hints"
          labelFor="settings-shortcut-hints"
          hint="Shows sidebar shortcuts while you hold ⌘."
          searchText="keyboard command badges"
        >
          <Switch
            id="settings-shortcut-hints"
            checked={settings.showShortcutHints}
            onChange={(showShortcutHints) =>
              setSettings((current) => ({ ...current, showShortcutHints }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="Reduce motion"
          labelFor="settings-reduce-motion"
          searchText="animation accessibility"
        >
          <Switch
            id="settings-reduce-motion"
            checked={settings.reduceMotion}
            onChange={(reduceMotion) =>
              setSettings((current) => ({ ...current, reduceMotion }))
            }
          />
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}
