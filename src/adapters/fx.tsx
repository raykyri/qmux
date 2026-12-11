import { LauncherSelect } from "../components/LauncherSelect";
import type { LauncherSelectOption } from "../components/LauncherSelect";
import type { AgentUiAdapter, ComposerPolicy, LauncherOptionsProps } from ".";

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

const fxComposerPolicy: ComposerPolicy = {
  readyStatuses: ["awaitingInput", "done", "idle"],
  queueStatuses: ["starting", "running", "awaitingPermission"],
  steerStatuses: ["starting", "running"],
  permissionActions: [],
};

export const fxUiAdapter: AgentUiAdapter = {
  id: FX_ADAPTER_ID,
  label: "fx",
  LauncherOptions: FxLauncherOptions,
  composerPolicy: () => fxComposerPolicy,
  supportsFork: true,
};

function FxLauncherOptions({ value, onChange }: LauncherOptionsProps) {
  const permissionMode = typeof value.permissionMode === "string" ? value.permissionMode : "";
  const effort = typeof value.effort === "string" ? value.effort : "";

  return (
    <>
      <LauncherSelect
        ariaLabel="Permission mode"
        value={permissionMode}
        options={FX_PERMISSION_OPTIONS}
        onChange={(next) => {
          const updated = { ...value };
          if (next) {
            updated.permissionMode = next;
          } else {
            delete updated.permissionMode;
          }
          onChange(updated);
        }}
      />
      <LauncherSelect
        ariaLabel="Reasoning level"
        value={effort}
        options={FX_EFFORT_OPTIONS}
        onChange={(next) => {
          const updated = { ...value };
          if (next) {
            updated.effort = next;
          } else {
            delete updated.effort;
          }
          onChange(updated);
        }}
      />
    </>
  );
}
