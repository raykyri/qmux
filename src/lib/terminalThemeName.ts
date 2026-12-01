import type { NativeTerminalTheme } from "./api";
import { DEFAULT_THEME_ID, type Appearance, type ColorTheme } from "./settings";

/** Warm variant of the built-in qmux palette, for the Warm blob color theme. */
export const WARM_QMUX_TERMINAL_THEME_ID = "qmux-warm";
/** Light variant of the built-in qmux palette. */
export const LIGHT_QMUX_TERMINAL_THEME_ID = "qmux-light";
/** Warm light variant of the built-in qmux palette. */
export const WARM_LIGHT_QMUX_TERMINAL_THEME_ID = "qmux-warm-light";

/**
 * Ghostty interprets `settings.lineHeight` as an `adjust-cell-height` factor
 * relative to the font's natural cell metrics (~1.4em for bundled mono faces),
 * whereas CSS `line-height` multiplies `font-size` directly. Multiply by this
 * baseline in the settings preview so 1.0x matches the real terminal instead
 * of crushing lines together.
 */
export const TERMINAL_PREVIEW_BASE_LINE_HEIGHT = 1.4;

export function terminalPreviewLineHeight(lineHeight: number): number {
  return Number((lineHeight * TERMINAL_PREVIEW_BASE_LINE_HEIGHT).toFixed(3));
}

/**
 * Picks the Ghostty theme name the panes should run.
 *
 * The application color theme and the light/dark appearance only adjust qmux's
 * own built-in terminal palette: an explicitly selected Ghostty theme keeps its
 * authored background in every appearance, which is why the 2x2 map below
 * applies only while the default theme is selected.
 *
 * The backgrounds of the four built-in variants must stay in step with
 * `--terminal-pane-bg` in src/styles/tokens.css and with QmuxTerminalTheme on
 * the Swift side; tests/terminalThemeName.test.ts holds that table.
 */
export function terminalThemeNameFor({
  themeId,
  colorTheme,
  appearance,
}: {
  themeId: string;
  colorTheme: ColorTheme;
  appearance: Appearance;
}): string {
  if (themeId !== DEFAULT_THEME_ID) return themeId;
  if (appearance === "light") {
    return colorTheme === "orange-blob"
      ? WARM_LIGHT_QMUX_TERMINAL_THEME_ID
      : LIGHT_QMUX_TERMINAL_THEME_ID;
  }
  return colorTheme === "orange-blob" ? WARM_QMUX_TERMINAL_THEME_ID : DEFAULT_THEME_ID;
}

/**
 * Preview palette for the built-in qmux terminal theme in the requested
 * appearance and color theme. The user-facing native catalog only exports the
 * dark cool default entry, so the settings preview and swatches resolve the
 * four built-in variants here.
 */
export function builtInTerminalThemePreview({
  colorTheme,
  appearance,
}: {
  colorTheme: ColorTheme;
  appearance: Appearance;
}): NativeTerminalTheme {
  const name = terminalThemeNameFor({
    themeId: DEFAULT_THEME_ID,
    colorTheme,
    appearance,
  });
  if (appearance === "light") {
    return {
      name,
      background: colorTheme === "orange-blob" ? "#f8f6f3" : "#f7f8f7",
      foreground: "#23282a",
      isDark: false,
      palette: [
        "",
        "#c0563f",
        "#2f8a4d",
        "#9a6f16",
        "#2a6fc0",
        "#7b5ea7",
        colorTheme === "orange-blob" ? "#0b7fd1" : "#1f8a6f",
      ],
    };
  }
  return {
    name,
    background: colorTheme === "orange-blob" ? "#161514" : "#111315",
    foreground: "#e7e7e2",
    isDark: true,
    palette: [
      "",
      "#e0796d",
      "#81c784",
      "#d8b878",
      "#6da7ec",
      "#b99ad8",
      colorTheme === "orange-blob" ? "#33adff" : "#8fd6c7",
    ],
  };
}
