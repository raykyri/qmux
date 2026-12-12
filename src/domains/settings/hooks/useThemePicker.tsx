import { themePreviewColors } from "../themeColors";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, SetStateAction, RefObject, Dispatch } from "react";
import { Check } from "lucide-react";
import { DEFAULT_THEME_ID, type Appearance, type AppSettings } from "../../../lib/settings";
import type { NativeTerminalTheme } from "../../../lib/api";

type ThemePickerOptions = {
  settings: AppSettings;
  setSettings: Dispatch<SetStateAction<AppSettings>>;
  settingsRef: RefObject<AppSettings>;
  themeCatalog: NativeTerminalTheme[] | null;
};

export function useThemePicker({
  settings, setSettings, settingsRef, themeCatalog,
}: ThemePickerOptions) {
  const [openThemePicker, setOpenThemePicker] = useState<Appearance | null>(null);
  const [previewTheme, setPreviewTheme] = useState<{
    appearance: Appearance;
    themeId: string;
  } | null>(null);
  const themePickerFieldRefs = useRef<Record<Appearance, HTMLDivElement | null>>({
    dark: null,
    light: null,
  });
  const themePickerTriggerRefs = useRef<Record<Appearance, HTMLButtonElement | null>>({
    dark: null,
    light: null,
  });
  const themeOptionRefs = useRef(new Map<string, HTMLButtonElement>());
  const closeThemePicker = useCallback(() => {
    setOpenThemePicker(null);
    setPreviewTheme(null);
  }, []);

  const themeGroups = useMemo(() => {
    const named = (themeCatalog ?? []).filter((theme) => theme.name !== DEFAULT_THEME_ID);
    return {
      dark: named.filter((theme) => theme.isDark),
      light: named.filter((theme) => !theme.isDark),
    };
  }, [themeCatalog]);
  const themeOptionNamesFor = useCallback(
    (pickerAppearance: Appearance) => {
      const selectedId =
        pickerAppearance === "light" ? settings.lightThemeId : settings.darkThemeId;
      const inCatalog = themeCatalog?.some((theme) => theme.name === selectedId) ?? false;
      const names = [DEFAULT_THEME_ID];
      if (!inCatalog && selectedId !== DEFAULT_THEME_ID) {
        names.push(selectedId);
      }
      const primary = pickerAppearance === "light" ? themeGroups.light : themeGroups.dark;
      const secondary = pickerAppearance === "light" ? themeGroups.dark : themeGroups.light;
      names.push(...primary.map((theme) => theme.name));
      names.push(...secondary.map((theme) => theme.name));
      return names;
    },
    [settings.darkThemeId, settings.lightThemeId, themeCatalog, themeGroups],
  );

  const focusThemeOption = useCallback((themeId: string) => {
    themeOptionRefs.current.get(themeId)?.focus();
  }, []);

  const openThemePickerFor = useCallback(
    (pickerAppearance: Appearance) => {
      setOpenThemePicker(pickerAppearance);
      setPreviewTheme(null);
      const selectedId =
        pickerAppearance === "light"
          ? settingsRef.current.lightThemeId
          : settingsRef.current.darkThemeId;
      requestAnimationFrame(() => focusThemeOption(selectedId));
    },
    [focusThemeOption],
  );

  const chooseTheme = useCallback((pickerAppearance: Appearance, themeId: string) => {
    setSettings((current) =>
      pickerAppearance === "light"
        ? { ...current, lightThemeId: themeId }
        : { ...current, darkThemeId: themeId },
    );
    setOpenThemePicker(null);
    setPreviewTheme(null);
    requestAnimationFrame(() => themePickerTriggerRefs.current[pickerAppearance]?.focus());
  }, []);

  const handleThemeOptionKeyDown = useCallback(
    (
      event: ReactKeyboardEvent<HTMLButtonElement>,
      pickerAppearance: Appearance,
      themeId: string,
    ) => {
      const optionNames = themeOptionNamesFor(pickerAppearance);
      let nextIndex: number | null = null;
      const currentIndex = optionNames.indexOf(themeId);
      if (event.key === "ArrowDown") {
        nextIndex = Math.min(currentIndex + 1, optionNames.length - 1);
      } else if (event.key === "ArrowUp") {
        nextIndex = Math.max(currentIndex - 1, 0);
      } else if (event.key === "Home") {
        nextIndex = 0;
      } else if (event.key === "End") {
        nextIndex = optionNames.length - 1;
      } else if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeThemePicker();
        requestAnimationFrame(() => themePickerTriggerRefs.current[pickerAppearance]?.focus());
        return;
      } else {
        return;
      }

      event.preventDefault();
      const nextThemeId = optionNames[nextIndex];
      if (nextThemeId) {
        focusThemeOption(nextThemeId);
      }
    },
    [closeThemePicker, focusThemeOption, themeOptionNamesFor],
  );

  function renderThemeOption(
    pickerAppearance: Appearance,
    themeId: string,
    label: string,
    theme: NativeTerminalTheme | null,
  ) {
    const selectedId =
      pickerAppearance === "light" ? settings.lightThemeId : settings.darkThemeId;
    const selected = selectedId === themeId;
    const previewed =
      previewTheme?.appearance === pickerAppearance
        ? previewTheme.themeId === themeId
        : selected;
    return (
      <button
        key={themeId}
        ref={(node) => {
          if (node) {
            themeOptionRefs.current.set(themeId, node);
          } else {
            themeOptionRefs.current.delete(themeId);
          }
        }}
        type="button"
        role="option"
        aria-selected={selected}
        className={`settings-theme-option${previewed ? " is-previewed" : ""}`}
        onMouseEnter={() => setPreviewTheme({ appearance: pickerAppearance, themeId })}
        onFocus={() => setPreviewTheme({ appearance: pickerAppearance, themeId })}
        // macOS WebKit does not focus buttons on mouse-down. Without keeping
        // focus on the trigger, the field's blur handler sees relatedTarget as
        // null and unmounts this list before the ensuing click can select it.
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => chooseTheme(pickerAppearance, themeId)}
        onKeyDown={(event) => handleThemeOptionKeyDown(event, pickerAppearance, themeId)}
      >
        <span className="settings-theme-option-name">{label}</span>
        <span className="settings-theme-option-preview" aria-hidden="true">
          {theme
            ? themePreviewColors(theme).map((color, index) => (
                <span key={index} style={{ background: color }} />
              ))
            : null}
        </span>
        <Check
          size={13}
          className="settings-theme-option-check"
          aria-hidden="true"
        />
      </button>
    );
  }

  useEffect(() => {
    if (!openThemePicker) {
      return;
    }
    const handlePointerDown = (event: MouseEvent) => {
      const field = themePickerFieldRefs.current[openThemePicker];
      if (!field?.contains(event.target as Node)) {
        closeThemePicker();
      }
    };
    window.addEventListener("mousedown", handlePointerDown, true);
    return () => window.removeEventListener("mousedown", handlePointerDown, true);
  }, [closeThemePicker, openThemePicker]);

  return {
    openThemePicker, previewTheme, setPreviewTheme, themePickerFieldRefs,
    themePickerTriggerRefs, closeThemePicker, themeGroups, openThemePickerFor,
    renderThemeOption,
  };
}
