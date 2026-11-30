import type { ReactNode, RefObject } from "react";
import {
  History,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Settings,
  Sun,
} from "lucide-react";
import type { SidebarMode } from "../lib/sidebarMode";
import SidebarModeToggle from "./SidebarModeToggle";
import { Button } from "./ui";

interface AppTitlebarProps {
  isMac: boolean;
  mode: SidebarMode;
  appearance: "dark" | "light";
  leftSidebarCollapsed: boolean;
  leftSidebarToggleShortcutLabel: string;
  shortcutHintsShown: boolean;
  runningResearchCount: number;
  unseenResearchCount: number;
  failedResearchCount: number;
  newMenuOpen: boolean;
  newMenuTriggerRef: RefObject<HTMLButtonElement | null>;
  settingsMenuOpen: boolean;
  onToggleNewMenu: () => void;
  onToggleAppearance: () => void;
  onToggleHistory: () => void;
  onToggleLeftSidebar: () => void;
  onOpenSettings: () => void;
  onChangeMode: (mode: SidebarMode) => void;
  leftExtra?: ReactNode;
  rightSlot?: ReactNode;
}

export default function AppTitlebar({
  isMac,
  mode,
  appearance,
  leftSidebarCollapsed,
  leftSidebarToggleShortcutLabel,
  shortcutHintsShown,
  runningResearchCount,
  unseenResearchCount,
  failedResearchCount,
  newMenuOpen,
  newMenuTriggerRef,
  settingsMenuOpen,
  onToggleNewMenu,
  onToggleAppearance,
  onToggleHistory,
  onToggleLeftSidebar,
  onOpenSettings,
  onChangeMode,
  leftExtra,
  rightSlot,
}: AppTitlebarProps) {
  return (
    <header
      className={`app-titlebar${isMac ? " is-mac" : ""}`}
      data-tauri-drag-region
    >
      <div className="app-titlebar-left" data-tauri-drag-region>
        <div className="app-titlebar-actions">
          <Button
            ref={newMenuTriggerRef}
            variant="icon"
            className={`app-titlebar-icon-link${newMenuOpen ? " is-active" : ""}`}
            aria-label="New"
            title="New"
            aria-haspopup="menu"
            aria-expanded={newMenuOpen}
            aria-controls={newMenuOpen ? "sidebar-new-menu" : undefined}
            onClick={onToggleNewMenu}
          >
            <Plus size={14} aria-hidden="true" />
          </Button>
          <Button
            variant="icon"
            className="app-titlebar-icon-link"
            aria-label="Conversation history"
            title="Conversation history (⇧⌘H)"
            onClick={onToggleHistory}
          >
            <History size={14} aria-hidden="true" />
          </Button>
          <Button
            variant="icon"
            className="app-titlebar-icon-link"
            aria-label={
              appearance === "light" ? "Switch to dark mode" : "Switch to light mode"
            }
            aria-pressed={appearance === "light"}
            title={appearance === "light" ? "Dark mode" : "Light mode"}
            onClick={onToggleAppearance}
          >
            {appearance === "light" ? (
              <Moon size={14} aria-hidden="true" />
            ) : (
              <Sun size={14} aria-hidden="true" />
            )}
          </Button>
          {mode === "terminal" ? (
            <Button
              variant="icon"
              className={`app-titlebar-icon-link${leftSidebarCollapsed ? " is-active" : ""}`}
              title={`${leftSidebarCollapsed ? "Show" : "Collapse"} left sidebar (${leftSidebarToggleShortcutLabel})`}
              aria-label={
                leftSidebarCollapsed ? "Show left sidebar" : "Collapse left sidebar"
              }
              aria-pressed={leftSidebarCollapsed}
              onClick={onToggleLeftSidebar}
            >
              {leftSidebarCollapsed ? (
                <PanelLeftOpen size={14} aria-hidden="true" />
              ) : (
                <PanelLeftClose size={14} aria-hidden="true" />
              )}
            </Button>
          ) : (
            <Button
              variant="icon"
              className={`app-titlebar-icon-link${settingsMenuOpen ? " is-active" : ""}`}
              aria-label="Settings"
              title={`Settings (${isMac ? "⌘," : "Ctrl+,"})`}
              onClick={onOpenSettings}
            >
              <Settings size={14} aria-hidden="true" />
            </Button>
          )}
        </div>
        {leftExtra}
      </div>

      <div className="app-titlebar-center">
        <SidebarModeToggle
          mode={mode}
          variant="titlebar"
          shortcutHintsShown={shortcutHintsShown}
          runningResearchCount={runningResearchCount}
          unseenResearchCount={unseenResearchCount}
          failedResearchCount={failedResearchCount}
          onChange={onChangeMode}
        />
      </div>

      <div className="app-titlebar-right" data-tauri-drag-region>
        {rightSlot}
      </div>
    </header>
  );
}
