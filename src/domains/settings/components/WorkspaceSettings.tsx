import type { TitleGenerationTestState } from "../../titles/generation";
import type { SetStateAction, Dispatch } from "react";
import { Eye, EyeOff, LoaderCircle, MessageSquareText } from "lucide-react";
import {
  Input,
  NativeSelect,
  SettingsGroup,
  SettingsLiteral,
  SettingsRow,
  Switch,
  classNames,
} from "../../../components/ui";
import SideBranchSettingsGroup from "../../../components/settings/SideBranchSettingsGroup";
import type { GeminiConfigStatus } from "../../../lib/sideBranches";
import {
  TAB_TITLE_PROVIDER_OPTIONS,
  WORKTREE_LOCATION_OPTIONS,
  type AppSettings,
} from "../../../lib/settings";

type WorkspaceSettingsProps = {
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  openRouterKeyVisible: boolean;
  setOpenRouterKeyVisible: Dispatch<SetStateAction<boolean>>;
  sideBranchGeminiStatus: GeminiConfigStatus | null;
  setSideBranchGeminiStatus: Dispatch<SetStateAction<GeminiConfigStatus | null>>;
  titleGenerationTest: TitleGenerationTestState | null;
  testFirstMessageTitleGeneration: () => Promise<void>;
  appleFoundationTitleAvailable: boolean;
  titleGenerationTestVisible: boolean;
  titleGenerationTestRunning: boolean;
};

export function WorkspaceSettings({
  settings, setSettings, openRouterKeyVisible, setOpenRouterKeyVisible, sideBranchGeminiStatus,
  setSideBranchGeminiStatus, titleGenerationTest, testFirstMessageTitleGeneration,
  appleFoundationTitleAvailable, titleGenerationTestVisible, titleGenerationTestRunning,
}: WorkspaceSettingsProps) {
  return (
    <>
      <SettingsGroup title="Code mode">
        <SettingsRow
          label="Code mode"
          labelFor="settings-code-mode"
          hint="Enables worktrees and shell controls. Also turns the three options below on or off."
          searchText="coding developer preset"
        >
          <Switch
            id="settings-code-mode"
            checked={settings.codeMode}
            onChange={(codeMode) =>
              setSettings((current) => ({
                ...current,
                codeMode,
                showTabDirectories: codeMode,
                showToolCalls: codeMode,
                requireCmdEnterToSend: codeMode,
              }))
            }
          />
        </SettingsRow>
        <SettingsRow
          indent
          label="Show tab directories"
          labelFor="settings-show-tab-directories"
          disabled={!settings.codeMode}
          hint={settings.codeMode ? undefined : "Requires Code mode."}
          searchText="cwd path folder"
        >
          <Switch
            id="settings-show-tab-directories"
            checked={settings.showTabDirectories}
            disabled={!settings.codeMode}
            onChange={(showTabDirectories) =>
              setSettings((current) => ({ ...current, showTabDirectories }))
            }
          />
        </SettingsRow>
        <SettingsRow
          indent
          label="Show tool calls in transcripts"
          labelFor="settings-show-tool-calls"
        >
          <Switch
            id="settings-show-tool-calls"
            checked={settings.showToolCalls}
            onChange={(showToolCalls) =>
              setSettings((current) => ({ ...current, showToolCalls }))
            }
          />
        </SettingsRow>
        <SettingsRow
          indent
          label="Require ⌘↵ to send"
          labelFor="settings-require-cmd-enter"
          hint="When on, ↵ adds a new line."
          searchText="enter return submit composer command"
        >
          <Switch
            id="settings-require-cmd-enter"
            checked={settings.requireCmdEnterToSend}
            onChange={(requireCmdEnterToSend) =>
              setSettings((current) => ({ ...current, requireCmdEnterToSend }))
            }
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Transcripts">
        <SettingsRow
          label="Show assistant message timestamps"
          labelFor="settings-assistant-timestamps"
          searchText="time"
        >
          <Switch
            id="settings-assistant-timestamps"
            checked={settings.showAssistantTimestamps}
            onChange={(showAssistantTimestamps) =>
              setSettings((current) => ({ ...current, showAssistantTimestamps }))
            }
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Worktrees">
        <SettingsRow
          label="Worktree location"
          labelFor="settings-worktree-location"
          searchText="git branch checkout folder stored"
          hint={
            settings.worktreeLocation === "localQmux" ? (
              <>
                Stored in{" "}
                <SettingsLiteral>{"<project>/.qmux/worktrees/<name>"}</SettingsLiteral>.
              </>
            ) : settings.worktreeLocation === "localClaude" ? (
              <>
                Stored in{" "}
                <SettingsLiteral>{"<project>/.claude/worktrees/<name>"}</SettingsLiteral>.
              </>
            ) : (
              "Stored in qmux’s global workspace directory."
            )
          }
        >
          <NativeSelect
            id="settings-worktree-location"
            className="settings-select"
            value={settings.worktreeLocation}
            onChange={(event) => {
              const worktreeLocation =
                event.currentTarget.value as AppSettings["worktreeLocation"];
              setSettings((current) => ({ ...current, worktreeLocation }));
            }}
          >
            {WORKTREE_LOCATION_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Tab titles">
        <SettingsRow
          label="Generate tab titles with"
          labelFor="settings-tab-title-provider"
          searchText="name summarize model openrouter apple"
          hint={
            settings.tabTitleProvider === "openRouter"
              ? "Sends the first message of each new tab to OpenRouter."
              : settings.tabTitleProvider === "appleFoundationModels"
                ? "Runs on this Mac."
                : appleFoundationTitleAvailable
                  ? undefined
                  : "Apple Foundation Models are not available in this build."
          }
        >
          <NativeSelect
            id="settings-tab-title-provider"
            className="settings-select"
            value={settings.tabTitleProvider}
            onChange={(event) => {
              const tabTitleProvider =
                event.currentTarget.value as AppSettings["tabTitleProvider"];
              setSettings((current) => ({ ...current, tabTitleProvider }));
            }}
          >
            {TAB_TITLE_PROVIDER_OPTIONS.map((option) => (
              <option
                key={option.id}
                value={option.id}
                disabled={
                  option.id === "appleFoundationModels" && !appleFoundationTitleAvailable
                }
              >
                {option.id === "appleFoundationModels" && !appleFoundationTitleAvailable
                  ? `${option.label} (unavailable)`
                  : option.id === "disabled"
                    ? "Off"
                    : option.label}
              </option>
            ))}
          </NativeSelect>
        </SettingsRow>
        {settings.tabTitleProvider === "openRouter" ? (
          <>
            <SettingsRow
              label="OpenRouter key"
              labelFor="settings-openrouter-key"
              searchText="api token secret"
            >
              <div className="settings-secret-input">
                <Input
                  id="settings-openrouter-key"
                  className="settings-input"
                  type={openRouterKeyVisible ? "text" : "password"}
                  value={settings.openRouterKey}
                  placeholder="sk-or-v1-…"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    const openRouterKey = event.currentTarget.value;
                    setSettings((current) => ({ ...current, openRouterKey }));
                  }}
                />
                <button
                  type="button"
                  className="control-button settings-secret-toggle"
                  aria-label={
                    openRouterKeyVisible ? "Hide OpenRouter key" : "Show OpenRouter key"
                  }
                  aria-pressed={openRouterKeyVisible}
                  onClick={() => setOpenRouterKeyVisible((visible) => !visible)}
                >
                  {openRouterKeyVisible ? (
                    <EyeOff size={14} aria-hidden="true" />
                  ) : (
                    <Eye size={14} aria-hidden="true" />
                  )}
                </button>
              </div>
            </SettingsRow>
            <SettingsRow
              label="OpenRouter model"
              labelFor="settings-openrouter-model"
              searchText="llm"
            >
              <Input
                id="settings-openrouter-model"
                className="settings-input"
                type="text"
                value={settings.openRouterModel}
                placeholder="google/gemma-4-31b-it:free"
                autoComplete="off"
                spellCheck={false}
                onChange={(event) => {
                  const openRouterModel = event.currentTarget.value;
                  setSettings((current) => ({ ...current, openRouterModel }));
                }}
              />
            </SettingsRow>
          </>
        ) : null}
        {titleGenerationTestVisible ? (
          <SettingsRow
            label="Test title generation"
            hintId="settings-title-test-message"
            hint={
              titleGenerationTest ? (
                <span
                  className={classNames(
                    "settings-title-test-message",
                    `is-${titleGenerationTest.status}`,
                  )}
                >
                  {titleGenerationTest.status === "running"
                    ? `${titleGenerationTest.providerLabel} is generating a title…`
                    : titleGenerationTest.status === "success"
                      ? `${titleGenerationTest.providerLabel}: “${titleGenerationTest.title}”`
                      : `${titleGenerationTest.providerLabel}: ${titleGenerationTest.message}`}
                </span>
              ) : (
                "Generates a sample title using these settings."
              )
            }
          >
            <button
              type="button"
              className="control-button settings-test-button"
              disabled={titleGenerationTestRunning}
              aria-describedby="settings-title-test-message"
              onClick={() => void testFirstMessageTitleGeneration()}
            >
              {titleGenerationTestRunning ? (
                <LoaderCircle className="settings-test-spinner" size={14} aria-hidden="true" />
              ) : (
                <MessageSquareText size={14} aria-hidden="true" />
              )}
              {titleGenerationTestRunning ? "Testing…" : "Test title"}
            </button>
          </SettingsRow>
        ) : null}
      </SettingsGroup>
      <SideBranchSettingsGroup
        status={sideBranchGeminiStatus}
        onStatusChange={setSideBranchGeminiStatus}
      />
    </>
  );
}
