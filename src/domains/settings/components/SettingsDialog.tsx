import type { useShortcutCapture } from "../hooks/useShortcutCapture";
import { useEffect } from "react";
import type { SetStateAction, RefObject, Dispatch, ReactElement } from "react";
import { X } from "lucide-react";
import {
  SettingsScope,
  SettingsSearchProvider,
  settingsQueryTokens,
} from "../../../components/ui";
import {
  SETTINGS_PAGE_ID,
  SETTINGS_SECTIONS,
  SettingsSidebar,
  settingsSectionInfo,
} from "../../../components/settings/SettingsNav";
import type { SettingsSectionId } from "../../../components/settings/SettingsNav";
import type { GeminiConfigStatus } from "../../../lib/sideBranches";
import type { RuntimeConfig } from "../../../types";

type SettingsDialogProps = {
  settingsTab: SettingsSectionId;
  setSettingsTab: Dispatch<SetStateAction<SettingsSectionId>>;
  settingsQuery: string;
  setSettingsQuery: Dispatch<SetStateAction<string>>;
  settingsSearchRef: RefObject<HTMLInputElement | null>;
  settingsScrollRef: RefObject<HTMLDivElement | null>;
  config: RuntimeConfig | null;
  sideBranchGeminiStatus: GeminiConfigStatus | null;
  shortcutCapture: ReturnType<typeof useShortcutCapture>;
  renderSettingsSection: (section: SettingsSectionId) => ReactElement;
  onClose: () => void;
};

export function SettingsDialog({
  settingsTab, setSettingsTab, settingsQuery, setSettingsQuery, settingsSearchRef,
  settingsScrollRef, config, sideBranchGeminiStatus, shortcutCapture, renderSettingsSection,
  onClose,
}: SettingsDialogProps) {
  // Search renders all sections. SettingsRow filters rows by the query.
  const settingsSearching = settingsQueryTokens(settingsQuery).length > 0;
  const settingsAttention: Partial<Record<SettingsSectionId, "warning" | "attention">> = {};
  if (shortcutCapture.showHideShortcutMessage || shortcutCapture.globalTaskLauncherHotkeyMessage) {
    settingsAttention.general = "attention";
  }
  if (sideBranchGeminiStatus?.lastAuthError) {
    settingsAttention.workspace = "attention";
  }
  if (
    (config?.adapters ?? []).some(
      (adapter) =>
        adapter.readiness === "needsAuth" ||
        adapter.readiness === "unsupportedVersion" ||
        adapter.readiness === "error",
    )
  ) {
    settingsAttention.agents = "warning";
  }

  // Scroll to the top when switching sections or entering or leaving search.
  const settingsSearchActive = settingsQuery.trim().length > 0;
  useEffect(() => {
    settingsScrollRef.current?.scrollTo({ top: 0 });
  }, [settingsSearchActive, settingsTab, settingsScrollRef]);


  return (
    <div
      className="settings-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <div
        className="settings-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Settings"
      >
        <SettingsSidebar
          ref={settingsSearchRef}
          section={settingsTab}
          searching={settingsSearching}
          query={settingsQuery}
          onQueryChange={setSettingsQuery}
          onSectionChange={(section) => {
            setSettingsQuery("");
            setSettingsTab(section);
          }}
          attention={settingsAttention}
        />
        <section
          id={SETTINGS_PAGE_ID}
          className="settings-page"
          role="tabpanel"
          aria-labelledby="settings-title"
        >
          <header className="settings-page-header">
            <div>
              <h2 id="settings-title">
                {settingsSearching ? "Search results" : settingsSectionInfo(settingsTab).label}
              </h2>
              <p>
                {settingsSearching
                  ? `Settings matching “${settingsQuery.trim()}”.`
                  : settingsSectionInfo(settingsTab).description}
              </p>
            </div>
            <button
              type="button"
              className="control-button settings-close"
              aria-label="Close settings"
              onClick={onClose}
            >
              <X size={16} aria-hidden="true" />
            </button>
          </header>
          <div className="settings-page-scroll" ref={settingsScrollRef}>
            <SettingsSearchProvider query={settingsQuery}>
              {settingsSearching ? (
                <>
                  {SETTINGS_SECTIONS.map((section) => {
                    const SectionIcon = section.icon;
                    return (
                      <SettingsScope key={section.id} text={section.label}>
                        <div className="settings-result-section">
                          <h3 className="settings-result-heading">
                            <button
                              type="button"
                              onClick={() => {
                                setSettingsQuery("");
                                setSettingsTab(section.id);
                              }}
                            >
                              <SectionIcon size={14} aria-hidden="true" />
                              {section.label}
                            </button>
                          </h3>
                          {renderSettingsSection(section.id)}
                        </div>
                      </SettingsScope>
                    );
                  })}
                  <div className="settings-no-results" role="status">
                    <strong>No settings found</strong>
                    <span>Try “font” or “shortcut”.</span>
                  </div>
                </>
              ) : (
                renderSettingsSection(settingsTab)
              )}
            </SettingsSearchProvider>
          </div>
        </section>
      </div>
    </div>
  );
}
