// Copy for the marketing page. Kept apart from the markup so the wording can be
// edited without touching layout.

export const GITHUB_URL = "https://github.com/raykyri/qmux";
export const RELEASES_URL = `${GITHUB_URL}/releases`;

export const SITE_TITLE = "qmux — The queueing terminal multiplexer";
export const SITE_DESCRIPTION =
  "A macOS terminal for coding and research agents, with visual transcripts, cross-agent queues, worktrees, and local artifact previews.";

export interface SupportedAgent {
  id: "claude" | "codex" | "opencode" | "grok" | "muse" | "pi" | "cursor" | "devin" | "antigravity" | "fx";
  label: string;
}

// Product adapters represented in the marketing-page icon row.
export const SUPPORTED_AGENTS: SupportedAgent[] = [
  { id: "claude", label: "Claude Code" },
  { id: "codex", label: "Codex" },
  { id: "opencode", label: "OpenCode" },
  { id: "grok", label: "Grok" },
  { id: "muse", label: "Muse" },
  { id: "pi", label: "Pi" },
  { id: "cursor", label: "Cursor" },
  { id: "devin", label: "Devin" },
  { id: "antigravity", label: "Antigravity" },
  { id: "fx", label: "fx" },
];
