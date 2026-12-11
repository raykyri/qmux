import { adapterDefaults } from "./catalog";
import type { LauncherSelectOption } from "../components/LauncherSelect";
import { LauncherOption } from "./LauncherOption";
import type { AgentUiAdapter, LauncherOptionsProps } from ".";

export const DEVIN_ADAPTER_ID = "devin";

// Mirrors DEVIN_PERMISSION_MODES in src-tauri/src/adapters/devin.rs. Empty is
// Devin's default (`auto`). `autonomous` requires `--sandbox` and is omitted.
const DEVIN_PERMISSION_OPTIONS: LauncherSelectOption[] = [
  { value: "", label: "Default permissions" },
  { value: "auto", label: "Auto (ask for writes)", dividerBefore: true },
  { value: "accept-edits", label: "Accept edits" },
  { value: "smart", label: "Smart" },
  { value: "dangerous", label: "Bypass permissions", tone: "danger" },
];

export const devinUiAdapter = {
  ...adapterDefaults(DEVIN_ADAPTER_ID),
  LauncherOptions: DevinLauncherOptions,
} satisfies AgentUiAdapter;

function DevinLauncherOptions(props: LauncherOptionsProps) {
  return (
    <LauncherOption
      {...props}
      name="permissionMode"
      label="Permission mode"
      options={DEVIN_PERMISSION_OPTIONS}
    />
  );
}
