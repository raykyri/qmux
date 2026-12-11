import { adapterDetails } from "../adapters/catalog";

export const MAX_TERMINAL_TITLE_CHARS = 160;

/** Adapters that rely on qmux's first-message title generation when launched
 * inside an existing shell pane (instead of managing their own OSC titles). */
export function usesShellFirstMessageTitle(adapterId: string): boolean {
  return adapterDetails(adapterId)?.firstMessageTitle === true;
}

/** Normalize an OSC title while removing known CLI branding. */
export function sanitizeTerminalTitle(
  rawTitle: string,
  adapterId?: string | null,
): string | null {
  let title = rawTitle
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!title) {
    return null;
  }

  if (adapterId === "opencode") {
    title = title.replace(/^OC \|\s*/, "").trimStart();
  }

  // Grok's CLI brands OSC 0/2 titles with a trailing " - grok". Keep this
  // existing normalization adapter-agnostic for compatibility with persisted
  // titles and generated-title callers that do not have adapter context.
  title = title.replace(/ - grok$/i, "").trimEnd();
  if (!title) {
    return null;
  }

  const chars = Array.from(title);
  if (chars.length <= MAX_TERMINAL_TITLE_CHARS) {
    return title;
  }
  return `${chars.slice(0, MAX_TERMINAL_TITLE_CHARS - 1).join("").trimEnd()}…`;
}
