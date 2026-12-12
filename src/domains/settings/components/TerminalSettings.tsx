import { themeCssColor } from "../themeColors";
import type { SetStateAction, RefObject, Dispatch, ReactElement } from "react";
import { Minus, Plus } from "lucide-react";
import {
  Button,
  Input,
  NativeSelect,
  SegmentedControl,
  SettingsGroup,
  SettingsRow,
  SettingsSearchable,
  Switch,
  classNames,
} from "../../../components/ui";
import {
  builtInTerminalThemePreview,
  terminalPreviewLineHeight,
} from "../../../lib/terminalThemeName";
import { TERMINAL_FONT_SIZE_MAX, TERMINAL_FONT_SIZE_MIN } from "../../../lib/terminalFont";
import {
  clampConfirmPasteOverChars,
  clampFontSize,
  clampLineHeight,
  clampScrollbackRows,
  CONFIRM_PASTE_OVER_CHARS_MAX,
  CONFIRM_PASTE_OVER_CHARS_MIN,
  CURSOR_STYLE_OPTIONS,
  DEFAULT_THEME_ID,
  FONT_OPTIONS,
  LINE_HEIGHT_MAX,
  LINE_HEIGHT_MIN,
  LINE_HEIGHT_STEP,
  MOUSE_WHEEL_SENSITIVITY_OPTIONS,
  SCROLLBACK_ROWS_MAX,
  SCROLLBACK_ROWS_MIN,
  type Appearance,
  type AppSettings,
} from "../../../lib/settings";
import type { NativeTerminalTheme } from "../../../lib/api";

type TerminalSettingsProps = {
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  openThemePicker: Appearance | null;
  setPreviewTheme: Dispatch<SetStateAction<{ appearance: Appearance; themeId: string; } | null>>;
  themePickerFieldRefs: RefObject<Record<Appearance, HTMLDivElement | null>>;
  themePickerTriggerRefs: RefObject<Record<Appearance, HTMLButtonElement | null>>;
  closeThemePicker: () => void;
  themeCatalog: NativeTerminalTheme[] | null;
  themeGroups: { dark: NativeTerminalTheme[]; light: NativeTerminalTheme[]; };
  openThemePickerFor: (pickerAppearance: Appearance) => void;
  renderThemeOption: (pickerAppearance: Appearance, themeId: string, label: string, theme: NativeTerminalTheme | null) => ReactElement;
  previewTheme: { appearance: Appearance; themeId: string; } | null;
  terminalFontSize: number;
  terminalFontFamily: string;
};

export function TerminalSettings({
  settings, setSettings, openThemePicker, setPreviewTheme, themePickerFieldRefs,
  themePickerTriggerRefs, closeThemePicker, themeCatalog, themeGroups, openThemePickerFor,
  renderThemeOption, previewTheme, terminalFontSize, terminalFontFamily,
}: TerminalSettingsProps) {
  function renderSettingsTerminalPreview() {
    const previewAppearance = previewTheme?.appearance ?? openThemePicker ?? settings.appearance;
    const previewSelectedId =
      previewTheme?.themeId ??
      (previewAppearance === "light" ? settings.lightThemeId : settings.darkThemeId);
    const builtInFallback = builtInTerminalThemePreview({
      colorTheme: settings.colorTheme,
      appearance: previewAppearance,
    });
    const theme =
      previewSelectedId === DEFAULT_THEME_ID
        ? builtInFallback
        : (themeCatalog?.find((candidate) => candidate.name === previewSelectedId) ??
          builtInFallback);
    const color = (hex: string | undefined, fallback: string) =>
      (hex ? themeCssColor(hex) : null) ?? fallback;
    const palette = theme.palette ?? [];
    const fallbackPalette = builtInFallback.palette;
    const red = color(palette[1], fallbackPalette[1]);
    const green = color(palette[2], fallbackPalette[2]);
    const yellow = color(palette[3], fallbackPalette[3]);
    const blue = color(palette[4], fallbackPalette[4]);
    const cyan = color(palette[6], fallbackPalette[6]);
    const prompt = (
      <>
        <span style={{ color: blue }}>~/code/qmux</span>{" "}
        <span style={{ color: cyan }}>main</span> ❯{" "}
      </>
    );
    return (
      <div
        className="settings-terminal-preview"
        role="img"
        aria-label="Terminal preview"
        style={{
          background: color(theme.background, builtInFallback.background),
          color: color(theme.foreground, builtInFallback.foreground),
          fontFamily: terminalFontFamily,
          fontSize: `${terminalFontSize}px`,
          lineHeight: terminalPreviewLineHeight(settings.lineHeight),
        }}
      >
        {prompt}cargo test{"\n"}
        {"   "}
        <span style={{ color: green }}>Compiling</span> qmux-core v0.1.0{"\n"}
        {"    "}
        <span style={{ color: green }}>Finished</span> test profile in 4.21s{"\n"}
        test result: <span style={{ color: green }}>ok</span>. 214 passed;{" "}
        <span style={{ color: red }}>0 failed</span>;{" "}
        <span style={{ color: yellow }}>2 ignored</span>
        {"\n"}
        {prompt}
        <span
          className={classNames(
            "settings-terminal-cursor",
            `is-${settings.cursorStyle}`,
            settings.cursorBlink && "is-blinking",
          )}
        />
      </div>
    );
  }

  return (
    <>
      <SettingsGroup bare>
        <SettingsSearchable searchText="preview">
          {renderSettingsTerminalPreview()}
        </SettingsSearchable>
      </SettingsGroup>

      <SettingsGroup title="Theme">
        {(["dark", "light"] as const).map((pickerAppearance) => {
          const isLight = pickerAppearance === "light";
          const isOpen = openThemePicker === pickerAppearance;
          const selectedId = isLight ? settings.lightThemeId : settings.darkThemeId;
          const selectedInCatalog =
            themeCatalog?.some((theme) => theme.name === selectedId) ?? false;
          const primaryGroup = isLight
            ? { id: "light", label: "Light", themes: themeGroups.light }
            : { id: "dark", label: "Dark", themes: themeGroups.dark };
          const secondaryGroup = isLight
            ? { id: "dark", label: "Dark", themes: themeGroups.dark }
            : { id: "light", label: "Light", themes: themeGroups.light };
          const triggerId = `settings-${pickerAppearance}-theme`;
          const optionsId = `settings-${pickerAppearance}-theme-options`;
          return (
            <SettingsRow
              key={pickerAppearance}
              label={isLight ? "Light theme" : "Dark theme"}
              labelFor={triggerId}
              searchText={`terminal theme ghostty colors palette ${pickerAppearance}`}
              hint={
                isLight
                  ? "Used in light mode. Default matches your app colors."
                  : "Used in dark mode. Default matches your app colors."
              }
            >
              <div
                className="settings-theme-field"
                ref={(node) => {
                  themePickerFieldRefs.current[pickerAppearance] = node;
                }}
                onBlur={(event) => {
                  if (isOpen && !event.currentTarget.contains(event.relatedTarget)) {
                    closeThemePicker();
                  }
                }}
              >
                <Button
                  id={triggerId}
                  ref={(node) => {
                    themePickerTriggerRefs.current[pickerAppearance] = node;
                  }}
                  variant="unstyled"
                  type="button"
                  className="form-field settings-select settings-theme-trigger"
                  role="combobox"
                  aria-haspopup="listbox"
                  aria-expanded={isOpen}
                  aria-controls={isOpen ? optionsId : undefined}
                  onClick={() => {
                    if (isOpen) {
                      closeThemePicker();
                    } else {
                      openThemePickerFor(pickerAppearance);
                    }
                  }}
                  onKeyDown={(event) => {
                    if (!isOpen && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
                      event.preventDefault();
                      openThemePickerFor(pickerAppearance);
                    }
                  }}
                >
                  <span>
                    {selectedId === DEFAULT_THEME_ID ? "qmux (default)" : selectedId}
                  </span>
                </Button>
                {isOpen ? (
                  <div
                    id={optionsId}
                    className="settings-theme-options"
                    role="listbox"
                    aria-label={isLight ? "Light terminal themes" : "Dark terminal themes"}
                    onMouseLeave={() => setPreviewTheme(null)}
                  >
                    {renderThemeOption(
                      pickerAppearance,
                      DEFAULT_THEME_ID,
                      "qmux (default)",
                      builtInTerminalThemePreview({
                        colorTheme: settings.colorTheme,
                        appearance: pickerAppearance,
                      }),
                    )}
                    {!selectedInCatalog && selectedId !== DEFAULT_THEME_ID
                      ? // A stored theme the catalog doesn't have (or the catalog
                        // is still loading): keep it available without silently
                        // jumping the visible selection to the default.
                        renderThemeOption(pickerAppearance, selectedId, selectedId, null)
                      : null}
                    {[primaryGroup, secondaryGroup].map((group) =>
                      group.themes.length > 0 ? (
                        <div
                          key={group.id}
                          role="group"
                          aria-labelledby={`${optionsId}-${group.id}-label`}
                        >
                          <div
                            id={`${optionsId}-${group.id}-label`}
                            className="settings-theme-group-label"
                          >
                            {group.label}
                          </div>
                          {group.themes.map((theme) =>
                            renderThemeOption(pickerAppearance, theme.name, theme.name, theme),
                          )}
                        </div>
                      ) : null,
                    )}
                  </div>
                ) : null}
              </div>
            </SettingsRow>
          );
        })}
      </SettingsGroup>

      <SettingsGroup title="Text">
        <SettingsRow label="Font" labelFor="settings-font" searchText="typeface monospace">
          <NativeSelect
            id="settings-font"
            className="settings-select"
            value={settings.fontId}
            onChange={(event) => {
              // Read the value synchronously: the setSettings updater runs
              // during render, by which point React has reset currentTarget
              // to null, so it must close over the value, not the event.
              const fontId = event.currentTarget.value;
              setSettings((current) => ({ ...current, fontId }));
            }}
          >
            {FONT_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
        </SettingsRow>
        <SettingsRow label="Font size" labelId="settings-font-size-label" searchText="zoom">
          <div
            className="settings-stepper"
            role="group"
            aria-labelledby="settings-font-size-label"
          >
            <button
              className="control-button"
              type="button"
              aria-label="Decrease font size"
              disabled={settings.fontSize <= TERMINAL_FONT_SIZE_MIN}
              onClick={() =>
                setSettings((current) => ({
                  ...current,
                  fontSize: clampFontSize(current.fontSize - 1),
                }))
              }
            >
              <Minus size={14} aria-hidden="true" />
            </button>
            <span className="settings-stepper-value" aria-live="polite">
              {settings.fontSize}px
            </span>
            <button
              className="control-button"
              type="button"
              aria-label="Increase font size"
              disabled={settings.fontSize >= TERMINAL_FONT_SIZE_MAX}
              onClick={() =>
                setSettings((current) => ({
                  ...current,
                  fontSize: clampFontSize(current.fontSize + 1),
                }))
              }
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>
        </SettingsRow>
        <SettingsRow
          label="Line height"
          labelId="settings-line-height-label"
          searchText="spacing leading"
        >
          <div
            className="settings-stepper"
            role="group"
            aria-labelledby="settings-line-height-label"
          >
            <button
              className="control-button"
              type="button"
              aria-label="Decrease line height"
              disabled={settings.lineHeight <= LINE_HEIGHT_MIN}
              onClick={() =>
                setSettings((current) => ({
                  ...current,
                  lineHeight: clampLineHeight(current.lineHeight - LINE_HEIGHT_STEP),
                }))
              }
            >
              <Minus size={14} aria-hidden="true" />
            </button>
            <span className="settings-stepper-value" aria-live="polite">
              {settings.lineHeight.toFixed(1)}×
            </span>
            <button
              className="control-button"
              type="button"
              aria-label="Increase line height"
              disabled={settings.lineHeight >= LINE_HEIGHT_MAX}
              onClick={() =>
                setSettings((current) => ({
                  ...current,
                  lineHeight: clampLineHeight(current.lineHeight + LINE_HEIGHT_STEP),
                }))
              }
            >
              <Plus size={14} aria-hidden="true" />
            </button>
          </div>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Cursor">
        <SettingsRow
          label="Cursor style"
          labelId="settings-cursor-style-label"
          searchText="caret shape block bar underline"
        >
          <SegmentedControl
            name="settings-cursor-style"
            className="settings-segmented"
            aria-labelledby="settings-cursor-style-label"
            value={settings.cursorStyle}
            options={CURSOR_STYLE_OPTIONS.map((option) => ({
              value: option.id,
              label: option.label,
            }))}
            onChange={(cursorStyle) =>
              setSettings((current) => ({ ...current, cursorStyle }))
            }
          />
        </SettingsRow>
        <SettingsRow label="Blink cursor" labelFor="settings-cursor-blink" searchText="caret">
          <Switch
            id="settings-cursor-blink"
            checked={settings.cursorBlink}
            onChange={(cursorBlink) =>
              setSettings((current) => ({ ...current, cursorBlink }))
            }
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Scrolling">
        <SettingsRow
          label="Scrollback lines"
          labelFor="settings-scrollback-rows"
          hint="Applies to new tabs."
          searchText="history buffer rows"
        >
          <Input
            id="settings-scrollback-rows"
            className="settings-input settings-number-input"
            type="number"
            min={SCROLLBACK_ROWS_MIN}
            max={SCROLLBACK_ROWS_MAX}
            step={1000}
            value={settings.scrollbackRows}
            onChange={(event) => {
              const scrollbackRows = clampScrollbackRows(Number(event.currentTarget.value));
              setSettings((current) => ({ ...current, scrollbackRows }));
            }}
          />
        </SettingsRow>
        <SettingsRow
          label="Jump to bottom when typing"
          labelFor="settings-scroll-on-input"
          searchText="scroll on user input"
        >
          <Switch
            id="settings-scroll-on-input"
            checked={settings.scrollOnUserInput}
            onChange={(scrollOnUserInput) =>
              setSettings((current) => ({ ...current, scrollOnUserInput }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="Mouse wheel sensitivity"
          labelFor="settings-mouse-wheel-sensitivity"
          searchText="scroll speed"
        >
          <NativeSelect
            id="settings-mouse-wheel-sensitivity"
            className="settings-select"
            value={settings.mouseWheelSensitivity}
            onChange={(event) => {
              const mouseWheelSensitivity = event.currentTarget
                .value as AppSettings["mouseWheelSensitivity"];
              setSettings((current) => ({ ...current, mouseWheelSensitivity }));
            }}
          >
            {MOUSE_WHEEL_SENSITIVITY_OPTIONS.map((option) => (
              <option key={option.id} value={option.id}>
                {option.label}
              </option>
            ))}
          </NativeSelect>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Copy and paste">
        <SettingsRow
          label="Copy on select"
          labelFor="settings-copy-on-select"
          searchText="clipboard selection"
        >
          <Switch
            id="settings-copy-on-select"
            checked={settings.copyOnSelect}
            onChange={(copyOnSelect) =>
              setSettings((current) => ({ ...current, copyOnSelect }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="Clear selection after copying"
          labelFor="settings-selection-clear-on-copy"
          searchText="clipboard"
        >
          <Switch
            id="settings-selection-clear-on-copy"
            checked={settings.selectionClearOnCopy}
            onChange={(selectionClearOnCopy) =>
              setSettings((current) => ({ ...current, selectionClearOnCopy }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="Confirm multi-line paste"
          labelFor="settings-confirm-multi-line-paste"
          searchText="clipboard"
        >
          <Switch
            id="settings-confirm-multi-line-paste"
            checked={settings.confirmMultiLinePaste}
            onChange={(confirmMultiLinePaste) =>
              setSettings((current) => ({ ...current, confirmMultiLinePaste }))
            }
          />
        </SettingsRow>
        <SettingsRow
          label="Confirm pastes over this many characters"
          labelFor="settings-confirm-paste-over"
          searchText="clipboard large paste chars"
        >
          <Input
            id="settings-confirm-paste-over"
            className="settings-input settings-number-input"
            type="number"
            min={CONFIRM_PASTE_OVER_CHARS_MIN}
            max={CONFIRM_PASTE_OVER_CHARS_MAX}
            step={1000}
            value={settings.confirmPasteOverChars}
            onChange={(event) => {
              const confirmPasteOverChars = clampConfirmPasteOverChars(
                Number(event.currentTarget.value),
              );
              setSettings((current) => ({ ...current, confirmPasteOverChars }));
            }}
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="Shell">
        <SettingsRow
          label="Use login shell"
          labelFor="settings-login-shell"
          hint="Loads your shell profile in new tabs."
          searchText="zsh bash profile"
        >
          <Switch
            id="settings-login-shell"
            checked={settings.useLoginShell}
            onChange={(useLoginShell) =>
              setSettings((current) => ({ ...current, useLoginShell }))
            }
          />
        </SettingsRow>
      </SettingsGroup>
    </>
  );
}
