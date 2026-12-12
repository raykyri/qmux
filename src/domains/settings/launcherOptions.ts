import type { GlobalTaskLauncherHotkey } from "../../types";

export const GLOBAL_TASK_LAUNCHER_HOTKEY_OPTIONS: ReadonlyArray<{
  value: GlobalTaskLauncherHotkey;
  label: string;
  accelerator: string | null;
  /** Compact form for shortcut-hint slots (the ⌘K palette row). */
  glyph: string;
}> = [
  { value: "doubleControl", label: "Double-tap Control", accelerator: null, glyph: "⌃ ⌃" },
  { value: "doubleOption", label: "Double-tap Option", accelerator: null, glyph: "⌥ ⌥" },
  { value: "doubleCommand", label: "Double-tap Command", accelerator: null, glyph: "⌘ ⌘" },
  {
    value: "Control+Space",
    label: "Control-Space",
    accelerator: "Control+Space",
    glyph: "⌃Space",
  },
  {
    value: "Option+Space",
    label: "Option-Space",
    accelerator: "Option+Space",
    glyph: "⌥Space",
  },
  {
    value: "Command+Space",
    label: "Command-Space",
    accelerator: "Command+Space",
    glyph: "⌘Space",
  },
];
