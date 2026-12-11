import { adapterDefaults } from "./catalog";
import type { LauncherSelectOption } from "../components/LauncherSelect";
import { LauncherOption } from "./LauncherOption";
import type { AgentUiAdapter, LauncherOptionsProps } from ".";

export const CURSOR_ADAPTER_ID = "cursor";

// Mirrors CursorLaunchOptions in src-tauri/src/adapters/cursor.rs. Empty is
// Cursor's default agent mode; plan/ask are the only extra modes qmux offers.
const CURSOR_MODE_OPTIONS: LauncherSelectOption[] = [
  { value: "", label: "Agent mode" },
  { value: "plan", label: "Plan mode", dividerBefore: true },
  { value: "ask", label: "Ask mode" },
];

export const cursorUiAdapter = {
  ...adapterDefaults(CURSOR_ADAPTER_ID),
  LauncherOptions: CursorLauncherOptions,
} satisfies AgentUiAdapter;

function CursorLauncherOptions(props: LauncherOptionsProps) {
  return (
    <LauncherOption
      {...props}
      name="mode"
      label="Cursor mode"
      options={CURSOR_MODE_OPTIONS}
    />
  );
}
