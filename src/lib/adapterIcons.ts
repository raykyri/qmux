import antigravityModelIconUrl from "../assets/model-icons/antigravity.svg";
import claudeModelIconUrl from "../assets/model-icons/claude-ai.svg";
import cursorModelIconUrl from "../assets/model-icons/cursor.svg";
import devinModelIconUrl from "../assets/model-icons/devin.svg";
import fxModelIconUrl from "../assets/model-icons/fx.svg";
import metaModelIconUrl from "../assets/model-icons/meta.svg";
import openAiModelIconUrl from "../assets/model-icons/openai.svg";
import openCodeModelIconUrl from "../assets/model-icons/opencode-dark.svg";
import grokModelIconUrl from "../assets/model-icons/grok.svg";
import piModelIconUrl from "../assets/model-icons/pi.svg";
import type { AdapterId } from "../adapters/catalog";

/* Adapter icons for LauncherSelect chips — shared by the Home launcher and the
   new-research composer so every agent picker renders the same marks. */
export const ADAPTER_ICON_BY_ID: Record<string, string> = {
  claude: claudeModelIconUrl,
  codex: openAiModelIconUrl,
  opencode: openCodeModelIconUrl,
  grok: grokModelIconUrl,
  muse: metaModelIconUrl,
  pi: piModelIconUrl,
  cursor: cursorModelIconUrl,
  devin: devinModelIconUrl,
  antigravity: antigravityModelIconUrl,
  fx: fxModelIconUrl,
} satisfies Record<AdapterId, string>;

// Codex's mark is dark-on-transparent, so invert it for the launcher's dark surface.
export function adapterIconClassName(adapterId: string): string | undefined {
  if (adapterId === "codex") {
    return "is-mono-light";
  }
  return undefined;
}

/** Icon source and class for an adapter's mark, or undefined when the adapter
 * has none. App passes this lookup to research pages as a prop, keeping image
 * imports out of the modules that unit tests load. */
export function adapterIconFor(
  adapterId: string,
): { src: string; className?: string } | undefined {
  const src = ADAPTER_ICON_BY_ID[adapterId];
  return src ? { src, className: adapterIconClassName(adapterId) } : undefined;
}
