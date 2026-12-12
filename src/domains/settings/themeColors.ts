import type { NativeTerminalTheme } from "../../lib/api";

/** Catalog colors are bare RRGGBB hex; CSS needs the leading '#'. */
export function themeCssColor(hex: string): string | null {
  if (!/^#?[0-9a-fA-F]{6}$/.test(hex)) {
    return null;
  }
  return hex.startsWith("#") ? hex : `#${hex}`;
}

/**
 * The swatch strip shown next to the theme select: background, foreground,
 * then the six primary ANSI accents (red through cyan) when the scheme
 * defines them.
 */
export function themePreviewColors(theme: NativeTerminalTheme): string[] {
  const swatches = [theme.background, theme.foreground, ...theme.palette.slice(1, 7)];
  return swatches
    .map((color) => themeCssColor(color))
    .filter((color): color is string => color !== null);
}
