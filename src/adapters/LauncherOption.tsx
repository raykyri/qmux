import { LauncherSelect, type LauncherSelectOption } from "../components/LauncherSelect";
import type { LauncherOptionsProps } from ".";

/** An empty selection restores the CLI default by omitting the flag. */
export function LauncherOption({
  value,
  onChange,
  name,
  label,
  options,
  fallback = "",
}: LauncherOptionsProps & {
  name: string;
  label: string;
  options: LauncherSelectOption[];
  fallback?: string;
}) {
  const selected = value[name];
  return (
    <LauncherSelect
      ariaLabel={label}
      value={typeof selected === "string" && selected !== "" ? selected : fallback}
      options={options}
      onChange={(next) => {
        const updated = { ...value };
        if (next) updated[name] = next;
        else delete updated[name];
        onChange(updated);
      }}
    />
  );
}
