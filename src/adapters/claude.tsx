import { adapterDefaults, standardComposerPolicy } from "./catalog";
import type { LauncherSelectOption } from "../components/LauncherSelect";
import { LauncherOption } from "./LauncherOption";
import type { AgentUiAdapter, LauncherOptionsProps } from ".";
import { normalizeClaudeTurns } from "./claudeTurns";

const CLAUDE_PERMISSION_OPTIONS: LauncherSelectOption[] = [
  { value: "auto", label: "Auto mode" },
  { value: "manual", label: "Ask for approval" },
  { value: "acceptEdits", label: "Only accept edits" },
  { value: "plan", label: "Plan mode" },
  { value: "dontAsk", label: "Block approval requests" },
  { value: "bypassPermissions", label: "Bypass permissions", tone: "danger" },
];

// Mirrors CLAUDE_EFFORT_LEVELS in src-tauri/src/adapters/claude.rs. Every
// current Claude model (Opus, Fable, Sonnet) supports the full range.
export const CLAUDE_EFFORT_OPTIONS: LauncherSelectOption[] = [
  { value: "", label: "Default effort" },
  { value: "low", label: "Low effort", dividerBefore: true },
  { value: "medium", label: "Medium effort" },
  { value: "high", label: "High effort" },
  { value: "xhigh", label: "Extra effort" },
  { value: "max", label: "Max effort" },
  { value: "ultracode", label: "Ultracode effort" },
];

export const CLAUDE_ADAPTER_ID = "claude";

export const claudeUiAdapter = {
  ...adapterDefaults(CLAUDE_ADAPTER_ID),
  LauncherOptions: ClaudeLauncherOptions,
  normalizeTurns: normalizeClaudeTurns,
  researchEfforts: () => CLAUDE_EFFORT_OPTIONS,
  composerPolicy: {
    ...standardComposerPolicy,
    permissionActions: [
      { id: "approve", label: "Approve", input: "y" },
      { id: "deny", label: "Deny", input: "n" },
    ],
  },
} satisfies AgentUiAdapter;

function ClaudeLauncherOptions(props: LauncherOptionsProps) {
  return (
    <>
      <LauncherOption
        {...props}
        name="permissionMode"
        label="Permission mode"
        options={CLAUDE_PERMISSION_OPTIONS}
        fallback="auto"
      />
      <LauncherOption
        {...props}
        name="effort"
        label="Effort level"
        options={CLAUDE_EFFORT_OPTIONS}
      />
    </>
  );
}
