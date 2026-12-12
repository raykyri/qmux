import type { SetStateAction, Dispatch } from "react";
import { SettingsGroup, SettingsRow, Switch, Textarea } from "../../../components/ui";
import {
  clampResearchLaunchInstruction,
  DEFAULT_RESEARCH_LAUNCH_INSTRUCTION,
  type AppSettings,
} from "../../../lib/settings";

type ResearchSettingsProps = {
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
};

export function ResearchSettings({
  settings, setSettings,
}: ResearchSettingsProps) {
  return (
    <SettingsGroup>
      <SettingsRow
        stacked
        label="Research instructions"
        labelFor="settings-research-instructions"
        hint="Included in every research task."
        searchText="prompt default"
      >
        <Textarea
          id="settings-research-instructions"
          className="settings-input settings-textarea"
          rows={3}
          placeholder={DEFAULT_RESEARCH_LAUNCH_INSTRUCTION}
          value={settings.researchLaunchInstruction}
          onChange={(event) => {
            const researchLaunchInstruction = clampResearchLaunchInstruction(
              event.currentTarget.value,
            );
            setSettings((current) => ({ ...current, researchLaunchInstruction }));
          }}
        />
      </SettingsRow>
      <SettingsRow
        label="Run Claude research without a terminal"
        labelFor="settings-research-sdk-harness"
        searchText="sdk headless background tui"
      >
        <Switch
          id="settings-research-sdk-harness"
          checked={settings.researchSdkHarness}
          onChange={(researchSdkHarness) =>
            setSettings((current) => ({ ...current, researchSdkHarness }))
          }
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
