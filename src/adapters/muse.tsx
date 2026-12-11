import { adapterDefaults } from "./catalog";
import type { LauncherSelectOption } from "../components/LauncherSelect";
import { LauncherOption } from "./LauncherOption";
import type { AgentUiAdapter, LauncherOptionsProps } from ".";

export const MUSE_ADAPTER_ID = "muse";

// Mirrors MUSE_REASONING_EFFORTS in src-tauri/src/adapters/muse.rs, which
// validates the choice before it reaches the CLI.
const MUSE_REASONING_OPTIONS: LauncherSelectOption[] = [
  { value: "", label: "Default reasoning" },
  { value: "none", label: "No reasoning", dividerBefore: true },
  { value: "minimal", label: "Minimal reasoning" },
  { value: "low", label: "Low reasoning" },
  { value: "medium", label: "Medium reasoning" },
  { value: "high", label: "High reasoning" },
  { value: "xhigh", label: "Extra high reasoning" },
  { value: "ultra", label: "Ultra reasoning" },
];

// Mirrors MUSE_APPROVAL_MODES. Muse's own default is "on-request"; qmux does not
// offer `--yolo`, which would disable approval *and* the sandbox for the run.
const MUSE_APPROVAL_OPTIONS: LauncherSelectOption[] = [
  { value: "", label: "Default approvals" },
  {
    value: "untrusted",
    label: "Ask for untrusted commands",
    dividerBefore: true,
  },
  { value: "on-request", label: "Allow approval requests" },
  { value: "never", label: "Block approval requests" },
];

export const museUiAdapter = {
  ...adapterDefaults(MUSE_ADAPTER_ID),
  LauncherOptions: MuseLauncherOptions,
} satisfies AgentUiAdapter;

function MuseLauncherOptions(props: LauncherOptionsProps) {
  return (
    <>
      <LauncherOption
        {...props}
        name="reasoningEffort"
        label="Reasoning level"
        options={MUSE_REASONING_OPTIONS}
      />
      <LauncherOption
        {...props}
        name="approvalMode"
        label="Approval policy"
        options={MUSE_APPROVAL_OPTIONS}
      />
    </>
  );
}
