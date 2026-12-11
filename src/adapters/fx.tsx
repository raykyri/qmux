import { adapterDefaults } from "./catalog";
import type { LauncherSelectOption } from "../components/LauncherSelect";
import { LauncherOption } from "./LauncherOption";
import type { AgentUiAdapter, LauncherOptionsProps } from ".";

export const FX_ADAPTER_ID = "fx";

// Mirrors FX_PERMISSION_MODES in src-tauri/src/adapters/fx.rs.
const FX_PERMISSION_OPTIONS: LauncherSelectOption[] = [
  { value: "", label: "Default permissions" },
  { value: "auto", label: "Auto (safety review)", dividerBefore: true },
  { value: "ask", label: "Ask before changes" },
  { value: "full-access", label: "Full access", tone: "danger" },
];

// Mirrors FX_EFFORT_LEVELS in src-tauri/src/adapters/fx.rs.
const FX_EFFORT_OPTIONS: LauncherSelectOption[] = [
  { value: "", label: "Default reasoning" },
  { value: "auto", label: "Auto reasoning", dividerBefore: true },
  { value: "minimal", label: "Minimal reasoning" },
  { value: "low", label: "Low reasoning" },
  { value: "medium", label: "Medium reasoning" },
  { value: "high", label: "High reasoning" },
  { value: "xhigh", label: "Extra high reasoning" },
  { value: "max", label: "Max reasoning" },
];

export const fxUiAdapter = {
  ...adapterDefaults(FX_ADAPTER_ID),
  LauncherOptions: FxLauncherOptions,
} satisfies AgentUiAdapter;

function FxLauncherOptions(props: LauncherOptionsProps) {
  return (
    <>
      <LauncherOption
        {...props}
        name="permissionMode"
        label="Permission mode"
        options={FX_PERMISSION_OPTIONS}
      />
      <LauncherOption
        {...props}
        name="effort"
        label="Reasoning level"
        options={FX_EFFORT_OPTIONS}
      />
    </>
  );
}
