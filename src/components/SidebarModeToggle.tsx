import { useRef } from "react";
import { BookOpen, LoaderCircle, SquareTerminal } from "lucide-react";
import { IS_MAC } from "../lib/appHelpers";
import type { SidebarMode } from "../lib/sidebarMode";

interface SidebarModeToggleProps {
  mode: SidebarMode;
  shortcutHintsShown: boolean;
  runningResearchCount: number;
  unseenResearchCount: number;
  failedResearchCount: number;
  variant?: "sidebar" | "titlebar";
  onChange: (mode: SidebarMode) => void;
}

export default function SidebarModeToggle({
  mode,
  shortcutHintsShown,
  runningResearchCount,
  unseenResearchCount,
  failedResearchCount,
  variant = "sidebar",
  onChange,
}: SidebarModeToggleProps) {
  const terminalTabRef = useRef<HTMLButtonElement | null>(null);
  const researchTabRef = useRef<HTMLButtonElement | null>(null);
  const shortcutLabel = IS_MAC ? "⇧⌘R" : null;

  function selectWithFocus(next: SidebarMode) {
    onChange(next);
    (next === "terminal" ? terminalTabRef : researchTabRef).current?.focus();
  }

  return (
    <div
      className={`sidebar-mode-toggle${variant === "titlebar" ? " is-titlebar" : ""}`}
      role="tablist"
      aria-label="Workspace mode"
      onKeyDown={(event) => {
        if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) {
          return;
        }
        if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
          event.preventDefault();
          selectWithFocus(mode === "terminal" ? "research" : "terminal");
        } else if (event.key === "Home") {
          event.preventDefault();
          selectWithFocus("terminal");
        } else if (event.key === "End") {
          event.preventDefault();
          selectWithFocus("research");
        }
      }}
    >
      <button
        ref={terminalTabRef}
        type="button"
        role="tab"
        tabIndex={mode === "terminal" ? 0 : -1}
        aria-selected={mode === "terminal"}
        className={`control-button${mode === "terminal" ? " is-selected" : ""}`}
        onClick={() => onChange("terminal")}
      >
        <SquareTerminal size={14} aria-hidden="true" />
        <span>Terminal</span>
        {shortcutHintsShown && shortcutLabel && mode !== "terminal" ? (
          <span
            className="pane-tab-shortcut-hint sidebar-mode-shortcut-hint"
            aria-hidden="true"
          >
            {shortcutLabel}
          </span>
        ) : null}
      </button>
      <button
        ref={researchTabRef}
        type="button"
        role="tab"
        tabIndex={mode === "research" ? 0 : -1}
        aria-selected={mode === "research"}
        className={`control-button${mode === "research" ? " is-selected" : ""}`}
        onClick={() => onChange("research")}
      >
        <BookOpen size={14} aria-hidden="true" />
        <span>Research</span>
        {shortcutHintsShown && shortcutLabel && mode !== "research" ? (
          <span
            className="pane-tab-shortcut-hint sidebar-mode-shortcut-hint"
            aria-hidden="true"
          >
            {shortcutLabel}
          </span>
        ) : null}
        {runningResearchCount > 0 ? (
          <span
            className="research-inline-spinner"
            role="status"
            title={`${runningResearchCount} research run${runningResearchCount === 1 ? "" : "s"} in progress`}
            aria-label={`${runningResearchCount} research run${runningResearchCount === 1 ? "" : "s"} in progress`}
          >
            <LoaderCircle size={12} aria-hidden="true" />
          </span>
        ) : null}
        {failedResearchCount > 0 ? (
          <span
            className="sidebar-mode-attention is-failed"
            role="img"
            title={`${failedResearchCount} research item${failedResearchCount === 1 ? "" : "s"} with new failures`}
            aria-label={`${failedResearchCount} research item${failedResearchCount === 1 ? "" : "s"} with new failures`}
          >
            !
          </span>
        ) : null}
        {runningResearchCount === 0 && unseenResearchCount > 0 ? (
          <span
            className="sidebar-mode-dot is-unseen"
            role="img"
            title={`${unseenResearchCount} research item${unseenResearchCount === 1 ? " has" : "s have"} unseen results`}
            aria-label={`${unseenResearchCount} research item${unseenResearchCount === 1 ? " has" : "s have"} unseen results`}
          />
        ) : null}
      </button>
    </div>
  );
}
