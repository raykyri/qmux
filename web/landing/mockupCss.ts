// Styles for <AppMockup />. These are a port of the desktop app's own stylesheet
// (src/styles/tokens.css + features/{shell,terminal,turn-pane,transcript,composer}.css),
// trimmed to what a static replica needs and scoped under `.app-mockup` so the
// marketing page's own type and color rules cannot leak in — or out.
//
// The mockup renders at the app's real geometry (276px sidebar, 420px turn pane,
// 13px UI type), so it reads as a screenshot rather than a diagram. When the app's
// look changes, port the values.
export const MOCKUP_CSS = `
/* The token block is shared with .mini-mockup: the hero's miniature feature
   replicas render the same surfaces at the same type ramp. */
.app-mockup,
.mini-mockup {
  /* --- tokens.css --- */
  --font-ui-size-offset: 0.5px;
  --fs-xs: calc(11px + var(--font-ui-size-offset));
  --fs-sm: calc(12px + var(--font-ui-size-offset));
  --fs-base: calc(13px + var(--font-ui-size-offset));
  --fs-input: calc(15px + var(--font-ui-size-offset));
  --control-h-md: 30px;
  --radius-sm: 4px;
  --radius-md: 6px;
  --radius-lg: 8px;
  --font-ui: "DM Sans", ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  --font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;

  --text-primary: #e7e7e2;
  --text-strong: #f1f0e8;
  --text-secondary: #c4cbc6;
  --text-body-soft: #d9ddd9;
  --text-muted: #8a938e;
  --text-tertiary: #aab1ad;
  --text-activity: #8f9994;
  --text-faint: #6f7773;
  --text-interactive: #edf0ec;
  --text-subtle: #7f8884;
  --text-disabled: #797d80;
  --text-heading: #f4f3ec;
  --text-dim: #5a615e;
  --text-max: #ffffff;
  --text-on-accent: #0f1413;
  --placeholder-color: #6b726d;
  --control-fg: var(--text-strong);
  --control-fg-muted: #b9c0bc;
  --control-h-sm: 26px;

  --status-active-fg: #d7a84f;
  --status-active-border: rgba(215, 168, 79, 0.42);
  --status-pending-fg: #7f8884;
  --status-warning-fg: #d8b878;
  --status-info-fg: #6da7ec;
  --status-info-bg: rgba(109, 167, 236, 0.08);
  --status-success-fg: #81c784;
  --status-attention-fg: #e0796d;
  --status-failed-fg: #d98787;
  --pane-status-active-dot: #5fb89f;
  --danger-fg-strong: #ffb4a3;
  --danger-bg: #2c1a17;
  --danger-bg-hover: #3a221d;
  --danger-border: #7a3b34;
  --split-border-active: rgba(255, 220, 143, 0.78);

  --surface-border-subtle: rgba(255, 255, 255, 0.075);
  --surface-border-default: rgba(255, 255, 255, 0.12);
  --surface-border-overlay-strong: rgba(255, 255, 255, 0.16);
  --surface-border-faint: rgba(255, 255, 255, 0.06);
  --surface-fill-subtle: rgba(255, 255, 255, 0.05);
  --surface-fill-faint: rgba(255, 255, 255, 0.03);
  --surface-fill-hover: rgba(255, 255, 255, 0.06);
  --surface-fill-medium: rgba(255, 255, 255, 0.085);
  --surface-highlight: rgba(255, 255, 255, 0.05);
  --shadow-sm: 0 4px 12px rgba(0, 0, 0, 0.25);
  --shadow-inset: inset 0 1px 3px rgba(0, 0, 0, 0.45);
  --sidebar-switcher-bg: rgba(0, 0, 0, 0.18);
  --sidebar-switcher-hover-bg: rgba(255, 255, 255, 0.045);
  --sidebar-switcher-active-bg: rgba(255, 255, 255, 0.105);
  --transition-fast: 120ms ease;
  --sidebar-group-bg: rgba(255, 255, 255, 0.013);

  /* green-blob (the default application theme) */
  --left-pane-bg: #101314;
  --terminal-pane-bg: #111315;
  --right-pane-bg: #171b1d;
  --workspace-bg: #17191b;
  --research-workspace-bg: #151719;
  --research-sidebar-hover-bg: #1b1f21;
  --field-bg: #111315;
  --panel-bg: #191d1f;
  --chrome-header-bg: #14171a;
  --content-card-bg: #1d2224;
  --transcript-code-bg: #111416;
  --surface-divider: #2a2d2f;
  --surface-border-strong: #30383b;
  --chrome-control-bg: rgba(20, 24, 26, 0.9);
  --chrome-control-bg-hover: rgba(32, 38, 40, 0.95);
  --accent-color: #8fd6c7;
  --accent-shadow: rgba(143, 214, 199, 0.35);
  --accent-soft: rgba(143, 214, 199, 0.13);
  --accent-strong: #6cae9d;
  --content-inset-bg: #15191b;
  --queued-turn-border: #384246;
  --home-cascade-card-border: #2b3235;
  --home-cascade-current-bg: #171d1b;
  --control-bg: #24282b;
  --control-bg-hover: #2c3134;
  --control-border: #3a3d3f;
  --control-border-hover: #495054;
  --control-border-hover-accent: #4a5d56;
  --focus-ring: #6cae9d;
  --popover-bg: #1d2224;
  --popover-item-hover-bg: #1b1f21;
  --popover-shadow: 0 10px 28px rgba(0, 0, 0, 0.5);
  --dialog-border: #3b4447;
  --dialog-shadow: 0 22px 70px rgba(0, 0, 0, 0.5);
  --context-menu-bg: #1b1f21;
  --context-menu-shadow:
    0 0 0 0.5px rgba(0, 0, 0, 0.45),
    0 12px 32px rgba(0, 0, 0, 0.3);

  /* One hover step, shared by every control here: half the distance the app
     travels on hover. The app is a focused window where a strong hover reads as
     responsiveness; on a marketing page the same value reads as flicker. */
  --hover-bg: color-mix(in srgb, var(--control-bg-hover) 50%, var(--control-bg));
  --hover-border: color-mix(in srgb, var(--control-border-hover-accent) 50%, var(--control-border));
  --hover-chrome-bg: color-mix(in srgb, var(--chrome-control-bg-hover) 50%, var(--chrome-control-bg));
  --hover-fg: color-mix(in srgb, var(--text-heading) 50%, var(--control-fg));
  /* Header buttons rest a step dimmer than the rest, so their text gets its own
     half-step rather than jumping the whole way to the app's hover colour. */
  --hover-chrome-fg: color-mix(in srgb, var(--text-strong) 50%, var(--text-secondary));

  /* --- frame ---
     A macOS window edge: a hairline, a faint inner top bevel, and a drop shadow
     that lifts the replica off the page in either theme. */
  position: relative;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-radius: 12px;
  background: var(--workspace-bg);
  box-shadow:
    inset 0 1px 0 rgba(255, 255, 255, 0.05),
    0 1px 2px rgba(0, 0, 0, 0.12),
    0 18px 48px -18px rgba(0, 0, 0, 0.45);
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: var(--fs-base);
  font-synthesis: none;
  line-height: 1.5;
  letter-spacing: normal;
  color-scheme: dark;
  text-align: left;
  -webkit-font-smoothing: antialiased;
  user-select: none;
}

@media (prefers-color-scheme: light) {
  .app-mockup {
    border-color: rgba(0, 0, 0, 0.16);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.05),
      0 1px 2px rgba(0, 0, 0, 0.08),
      0 18px 48px -20px rgba(0, 0, 0, 0.35);
  }
}

/* On the dark site the window and the page are within a few percent of each
   other, so the frame needs a brighter edge and a ring to stay a window rather
   than dissolving into the background. */
@media (prefers-color-scheme: dark) {
  .app-mockup {
    border-color: rgba(255, 255, 255, 0.16);
    box-shadow:
      inset 0 1px 0 rgba(255, 255, 255, 0.06),
      0 0 0 1px rgba(0, 0, 0, 0.6),
      0 24px 60px -20px rgba(0, 0, 0, 0.8);
  }
}

/* Light appearance toggled from the top-left titlebar Sun/Moon icon link.
   Matches green-blob light tokens from src/styles/tokens.css. */
.app-mockup[data-appearance="light"] {
  color-scheme: light;
  --text-primary: #23282a;
  --text-strong: #15191a;
  --text-secondary: #4a5350;
  --text-body-soft: #33393b;
  --text-muted: #6b746f;
  --text-tertiary: #5c655f;
  --text-activity: #6a736e;
  --text-faint: #7d8581;
  --text-interactive: #1c2123;
  --text-subtle: #6e7772;
  --text-disabled: #8f9693;
  --text-heading: #121617;
  --text-dim: #9aa19d;
  --text-max: #000000;
  --text-on-accent: #ffffff;
  --placeholder-color: #8e958f;
  --control-fg: var(--text-strong);
  --control-fg-muted: #4e5754;

  --status-active-fg: #9a6b12;
  --status-active-border: rgba(154, 107, 18, 0.42);
  --status-pending-fg: #767f7a;
  --status-warning-fg: #9a6f16;
  --status-info-fg: #2a6fc0;
  --status-info-bg: rgba(42, 111, 192, 0.08);
  --status-success-fg: #2f8a4d;
  --status-attention-fg: #c0563f;
  --status-failed-fg: #b5484a;
  --pane-status-active-dot: #2f9c7d;
  --danger-fg-strong: #7a2418;
  --danger-bg: #fdeae6;
  --danger-bg-hover: #fbdcd5;
  --danger-border: #e3a79b;
  --split-border-active: rgba(154, 107, 18, 0.85);

  --surface-border-subtle: rgba(0, 0, 0, 0.08);
  --surface-border-default: rgba(0, 0, 0, 0.12);
  --surface-border-overlay-strong: rgba(0, 0, 0, 0.14);
  --surface-border-faint: rgba(0, 0, 0, 0.06);
  --surface-fill-subtle: rgba(0, 0, 0, 0.04);
  --surface-fill-faint: rgba(0, 0, 0, 0.025);
  --surface-fill-hover: rgba(0, 0, 0, 0.05);
  --surface-fill-medium: rgba(0, 0, 0, 0.08);
  --surface-highlight: rgba(0, 0, 0, 0.04);
  --shadow-sm: 0 4px 12px rgba(20, 24, 26, 0.12);
  --shadow-inset: inset 0 1px 3px rgba(20, 24, 26, 0.1);
  --sidebar-switcher-bg: rgba(0, 0, 0, 0.05);
  --sidebar-switcher-hover-bg: rgba(0, 0, 0, 0.045);
  --sidebar-switcher-active-bg: rgba(0, 0, 0, 0.09);
  --sidebar-group-bg: rgba(0, 0, 0, 0.015);

  --left-pane-bg: #f0f2f1;
  --terminal-pane-bg: #f7f8f7;
  --right-pane-bg: #fbfcfb;
  --workspace-bg: #f4f6f5;
  --research-workspace-bg: #f6f7f6;
  --research-sidebar-hover-bg: #eaedec;
  --field-bg: #ffffff;
  --panel-bg: #f0f2f1;
  --chrome-header-bg: #f1f3f2;
  --content-card-bg: #ffffff;
  --transcript-code-bg: #f3f5f4;
  --surface-divider: #dde2df;
  --surface-border-strong: #cfd6d3;
  --chrome-control-bg: rgba(241, 243, 242, 0.9);
  --chrome-control-bg-hover: rgba(228, 232, 230, 0.95);
  --accent-color: #1f8a6f;
  --accent-shadow: rgba(31, 138, 111, 0.3);
  --accent-soft: rgba(31, 138, 111, 0.12);
  --accent-strong: #176e58;
  --content-inset-bg: #f1f3f2;
  --queued-turn-border: #c2ccc8;
  --home-cascade-card-border: #d5dbd8;
  --home-cascade-current-bg: #eef1ef;
  --control-bg: #eef1f0;
  --control-bg-hover: #e4e8e6;
  --control-border: #cfd5d2;
  --control-border-hover: #bcc4c0;
  --control-border-hover-accent: #9fc2b6;
  --focus-ring: #1f8a6f;
  --popover-bg: #ffffff;
  --popover-item-hover-bg: #eaedec;
  --popover-shadow: 0 10px 28px rgba(20, 24, 26, 0.16);
  --dialog-border: #c6cdca;
  --dialog-shadow: 0 22px 70px rgba(20, 24, 26, 0.22);
  --context-menu-bg: #ffffff;
  --context-menu-shadow:
    0 0 0 0.5px rgba(20, 24, 26, 0.14),
    0 12px 32px rgba(20, 24, 26, 0.14);
}

.app-mockup[data-appearance="light"] .mock-terminal-screen {
  color: #23282a;
}

.app-mockup[data-appearance="light"] .mock-terminal::before {
  background: linear-gradient(to bottom, var(--terminal-pane-bg) 30%, rgba(247, 248, 247, 0));
}

.app-mockup[data-appearance="light"] .mock-terminal::after {
  background: linear-gradient(to right, rgba(247, 248, 247, 0), var(--terminal-pane-bg));
}

.app-mockup[data-appearance="light"] .tt-strong { color: #15191a; }
.app-mockup[data-appearance="light"] .tt-command { color: #1f7a44; }
.app-mockup[data-appearance="light"] .tt-argument { color: #196b85; }
.app-mockup[data-appearance="light"] .tt-string { color: #8c6412; }
.app-mockup[data-appearance="light"] .tt-path { color: #2b5c8f; }
.app-mockup[data-appearance="light"] .tt-dim { color: #6e7772; }

.app-mockup[data-appearance="light"] .pane-group-name {
  color: var(--text-strong);
}

.app-mockup[data-appearance="light"] .pane-tab-row.is-selected .pane-tab {
  --pane-tab-status-bg: #e4e8e6;
  color: var(--text-max);
}

.app-mockup[data-appearance="light"] .pane-tab {
  --pane-tab-status-bg: #e9eceb;
}

.app-mockup[data-appearance="light"] .turn-sidebar-input {
  background: linear-gradient(to top, var(--right-pane-bg) 88%, rgba(251, 252, 251, 0));
}

.app-mockup[data-appearance="light"] .prompt-library-menu,
.app-mockup[data-appearance="light"] .notification-journal-menu {
  background: var(--popover-bg);
}

.app-mockup[data-appearance="light"] .research-prompt .turn-markdown,
.app-mockup[data-appearance="light"] .research-followup-card > strong {
  color: var(--text-heading);
}

.app-mockup[data-appearance="light"] .mock-research-mark.is-saved {
  background: rgba(214, 178, 30, 0.22);
}

.app-mockup[data-appearance="light"] .mock-research-mark.is-anchor {
  background: rgba(214, 178, 30, 0.28);
}

.app-mockup *,
.app-mockup *::before,
.app-mockup *::after {
  box-sizing: border-box;
}

.app-mockup p {
  margin: 0;
}

.app-mockup .lucide {
  flex: none;
}

/* --- base.css / primitives.css ---
   These come before the feature rules on purpose: the app keeps them in lower
   cascade layers, so a feature rule like .pane-tab's grid must win over
   .control-button even though both are single-class selectors. */

/* Decorative spans become real <button>s when the enhancement runs, which is
   also when the UA's button chrome would appear. Neutralise it once here rather
   than relying on every control's class to remember; the classes below all out-
   specify this, so the ones that do want a fill and a border keep them. */
.app-mockup button {
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
}
.app-mockup .control-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-wrap: nowrap;
  gap: 2px 8px;
  min-height: var(--control-h-md);
  padding: 0 12px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-md);
  background: var(--control-bg);
  color: var(--control-fg);
  font-size: var(--fs-base);
}

.app-mockup .icon-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-secondary);
}

.app-mockup .shortcut-hint {
  color: var(--text-disabled);
  font-size: var(--fs-xs);
  line-height: 1;
  white-space: nowrap;
}

/* --- shell.css --- */
.app-mockup .app-shell {
  /* The app's sidebar defaults to 268px and is user-resizable; 276px is just
     above the 270px threshold where it drops its action-button icons. */
  --app-titlebar-height: 40px;
  --sidebar-width: 276px;
  --turn-pane-width: 420px;
  position: relative;
  display: grid;
  grid-template-rows: var(--app-titlebar-height) minmax(0, 1fr);
  grid-template-columns: var(--sidebar-width) minmax(0, 1fr) var(--turn-pane-width);
  height: 680px;
  max-height: calc(100vh - 4rem);
  min-height: 0;
  overflow: hidden;
  background: var(--workspace-bg);
}

/* Unified top titlebar spanning both Terminal and Research modes. Sits in row 1
   so the top-center Terminal / Research pill holds identical coordinates across
   switches and clears the macOS traffic lights inside the left grid track. */
.app-mockup .app-titlebar {
  grid-row: 1;
  grid-column: 1 / -1;
  position: relative;
  z-index: 10;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  align-items: center;
  gap: 12px;
  height: var(--app-titlebar-height);
  padding: 0 11px 0 12px;
  background: var(--chrome-header-bg);
  border-bottom: 1px solid var(--surface-divider);
  user-select: none;
}

.app-mockup .app-titlebar.is-mac .app-titlebar-left {
  padding-left: 64px;
}

.app-mockup .app-titlebar-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.app-mockup .app-titlebar-actions {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex: none;
}

.app-mockup .app-titlebar-icon-link {
  display: inline-flex;
  width: 26px;
  height: 26px;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--radius-md);
  color: var(--text-muted);
  background: transparent;
}

.app-mockup .app-titlebar-icon-link[hidden] {
  display: none;
}

.app-mockup .app-titlebar-icon-link.is-active {
  color: var(--text-heading);
  background: var(--sidebar-switcher-active-bg);
}

/* Sun shows in dark mode (click to switch to light); Moon shows in light mode. */
.app-mockup:not([data-appearance="light"]) [data-mock-action="toggle-appearance"] .mock-icon-dark,
.app-mockup[data-appearance="light"] [data-mock-action="toggle-appearance"] .mock-icon-light {
  display: none;
}

/* Collapse/show left sidebar icon swap. */
.app-mockup .app-shell:not(.is-sidebar-collapsed) [data-mock-action="toggle-sidebar"] .mock-icon-show-sidebar,
.app-mockup .app-shell.is-sidebar-collapsed [data-mock-action="toggle-sidebar"] .mock-icon-hide-sidebar {
  display: none;
}

.app-mockup .app-titlebar-center {
  display: flex;
  align-items: center;
  justify-content: center;
}

.app-mockup .app-titlebar-right {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  min-width: 0;
}

.app-mockup .app-titlebar-search {
  position: relative;
  display: inline-flex;
  align-items: center;
  width: clamp(148px, 18vw, 214px);
  max-width: 100%;
}

.app-mockup .app-titlebar-search[hidden] {
  display: none;
}

.app-mockup .app-titlebar-search-icon {
  position: absolute;
  left: 8px;
  color: var(--text-subtle);
  pointer-events: none;
}

.app-mockup .app-titlebar-search-placeholder,
.app-mockup .app-titlebar-search-input {
  display: flex;
  align-items: center;
  width: 100%;
  height: 26px;
  min-height: 0;
  padding: 0 24px 0 27px;
  border: 1px solid var(--surface-border-subtle);
  border-radius: var(--radius-md);
  background: var(--field-bg);
  color: var(--placeholder-color);
  font-family: var(--font-ui);
  font-size: var(--fs-sm);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.app-mockup .app-titlebar-search-input {
  display: block;
  color: var(--text-primary);
  outline: none;
  -webkit-appearance: none;
  appearance: none;
}

.app-mockup .app-titlebar-search-input::placeholder {
  color: var(--placeholder-color);
}

.app-mockup .app-titlebar-search-input:focus {
  border-color: var(--focus-ring);
}

.app-mockup .app-titlebar-search-input::-webkit-search-cancel-button {
  display: none;
}

.app-mockup .app-titlebar-search-kbd {
  position: absolute;
  right: 6px;
  padding: 0 4px;
  border: 1px solid var(--surface-border-subtle);
  border-radius: 3px;
  color: var(--text-faint);
  font-size: calc(10px + var(--font-ui-size-offset));
  line-height: 1.4;
  pointer-events: none;
}

.app-mockup .app-titlebar-search-clear {
  position: absolute;
  right: 4px;
  display: inline-flex;
  width: 18px;
  height: 18px;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 4px;
  color: var(--text-subtle);
  background: transparent;
}

.app-mockup .app-titlebar-search-clear[hidden] {
  display: none;
}

.app-mockup .sidebar {
  grid-row: 2;
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  gap: 12px;
  overflow: hidden;
  padding: 7px 6px 12px;
  /* --left-pane-bg composited over --workspace-bg: the app gets this tint from
     macOS window vibrancy, which a web page has no equivalent for. */
  background: var(--left-pane-bg);
  border-right: 1px solid var(--surface-divider);
}

/* Match the native traffic-light position. */
.app-mockup .mock-traffic-lights {
  position: absolute;
  top: 13.5px;
  left: 9px;
  z-index: 12;
  display: flex;
  gap: 8px;
}

.app-mockup .mock-traffic-light {
  width: 14px;
  height: 14px;
  border-radius: 50%;
}

.app-mockup .mock-traffic-light.is-close {
  background: #ff5f57;
}

.app-mockup .mock-traffic-light.is-minimize {
  background: #febc2e;
}

.app-mockup .mock-traffic-light.is-zoom {
  background: #28c840;
}

.app-mockup .sidebar-mode-toggle {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 2px;
  margin: 0 4px;
  padding: 3px 3px 2.5px;
  border: 1px solid var(--surface-border-subtle);
  border-radius: var(--radius-lg);
  background: var(--sidebar-switcher-bg);
}

.app-mockup .sidebar-mode-toggle.is-titlebar {
  margin: 0;
  padding: 2.5px;
  border-color: transparent;
}

/* The top-center toggle becomes a real tablist once the research feature
   runs, so every rule here has to survive the span-to-button swap. */
.app-mockup .sidebar-mode-toggle > span,
.app-mockup .sidebar-mode-toggle > button {
  display: flex;
  min-width: 0;
  min-height: 25px;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 0 11px;
  border: 0;
  border-radius: 5px;
  color: var(--text-subtle);
  font-size: calc(13px + var(--font-ui-size-offset));
  background: transparent;
  white-space: nowrap;
}

.app-mockup .sidebar-mode-toggle.is-titlebar > span,
.app-mockup .sidebar-mode-toggle.is-titlebar > button {
  min-width: 108px;
}

.app-mockup .sidebar-mode-toggle > span.is-selected,
.app-mockup .sidebar-mode-toggle > button.is-selected {
  color: var(--text-interactive);
  background: var(--sidebar-switcher-active-bg);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.25);
}


.app-mockup[data-appearance="light"] .sidebar-mode-toggle.is-titlebar > span.is-selected,
.app-mockup[data-appearance="light"] .sidebar-mode-toggle.is-titlebar > button.is-selected {
  background: var(--content-card-bg);
  box-shadow: var(--shadow-sm);
}

.app-mockup .research-inline-spinner {
  display: inline-grid;
  width: 13px;
  height: 13px;
  flex: none;
  place-items: center;
  color: var(--accent-color);
  animation: mock-research-spin 0.9s linear infinite;
  transform-origin: center;
}

.app-mockup .pane-list {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 2px;
  overflow: hidden;
}

.app-mockup .pane-group {
  position: relative;
  display: flex;
  min-width: 0;
  flex-direction: column;
  padding: 3.5px 6px;
  border: 1px solid var(--surface-border-subtle);
  border-radius: 7px;
  background: var(--sidebar-group-bg);
}

.app-mockup .pane-group + .pane-group {
  margin-top: 3px;
}

.app-mockup .pane-group-header {
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  align-items: center;
  gap: 4px;
  min-height: 25px;
  padding: 2px 4px 2px 5px;
  border-radius: 5px;
  color: var(--control-fg-muted);
  font-size: calc(12px + var(--font-ui-size-offset));
  line-height: 1.2;
}

.app-mockup .pane-group-heading {
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.app-mockup .pane-group.has-panes .pane-group-header {
  margin-bottom: 2px;
}

.app-mockup .pane-group-title {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.app-mockup .pane-group-folder {
  color: var(--text-subtle);
}

.app-mockup .pane-group-remote-icon {
  color: var(--accent-color);
}

.app-mockup .pane-group-name {
  min-width: 0;
  overflow: hidden;
  color: #d6dbd6;
  font-weight: 600;
  letter-spacing: 0.01em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .pane-group.is-active-group .pane-group-name {
  color: var(--text-interactive);
}

.app-mockup .pane-group-count {
  flex: none;
  color: #747d79;
  font-weight: 500;
}

.app-mockup .pane-group-status-icons {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 4px;
}

.app-mockup .pane-group-aux {
  display: inline-flex;
  align-items: center;
  justify-self: end;
  gap: 4px;
}

.app-mockup .pane-group-collapse-button,
.app-mockup .pane-group-menu-button {
  display: inline-flex;
  width: 18px;
  height: 18px;
  min-height: 0;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-muted);
}

.app-mockup .pane-list-body {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.app-mockup .pane-tab-row {
  position: relative;
  min-width: 0;
  --pane-tab-left-rail-width: 3px;
  --pane-tab-left-offset: 9px;
}

.app-mockup.is-interactive [data-mock-session-tab] .pane-tab {
  cursor: pointer;
}

.app-mockup .pane-tab {
  /* The app tints this chip with alpha over the vibrancy layer; here it is the
     flattened equivalent, kept opaque so a queue pill never lets the tab title
     show through from behind it. */
  --pane-tab-status-bg: #0f1112;
  position: relative;
  display: grid;
  grid-template-columns: 8px minmax(0, 1fr);
  align-items: center;
  column-gap: 6px;
  width: 100%;
  min-height: 30px;
  padding: 5px 9px 5px calc(var(--pane-tab-left-offset) - var(--pane-tab-left-rail-width));
  border: 1px solid transparent;
  border-left: var(--pane-tab-left-rail-width) solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--control-fg-muted);
  font-size: calc(13px + var(--font-ui-size-offset));
  text-align: left;
}

.app-mockup .pane-tab-row.is-selected .pane-tab {
  --pane-tab-status-bg: #2c3134;
  border-color: var(--control-border);
  border-left-color: var(--split-border-active);
  background: var(--control-bg-hover);
  color: #ffffff;
}

.app-mockup .pane-tab-content {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.app-mockup .pane-tab-gitmeta {
  overflow: hidden;
  color: var(--placeholder-color);
  font-size: calc(12px + var(--font-ui-size-offset));
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .pane-tab-row.is-selected .pane-tab-gitmeta {
  color: var(--text-secondary);
}

.app-mockup .pane-tab-title {
  display: -webkit-box;
  min-width: 0;
  overflow: hidden;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  line-height: 1.35;
  overflow-wrap: anywhere;
}

/* The status pill floats over the tab's right edge rather than taking a column,
   so a three-line title keeps its full width underneath it. */
.app-mockup .pane-tab-meta {
  position: absolute;
  top: 50%;
  right: 8px;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 6px;
  max-width: min(72%, calc(100% - 32px));
  min-width: 0;
  transform: translateY(-50%);
  pointer-events: none;
}

.app-mockup .pane-tab-status {
  display: inline-flex;
  max-width: 100%;
  align-items: center;
  overflow: hidden;
  padding: 1px 6px;
  border-radius: 999px;
  background: var(--pane-tab-status-bg);
  color: var(--text-subtle);
  font-size: 12px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .pane-tab-status[hidden] {
  display: none;
}

.app-mockup .pane-tab-meta .pane-tab-status {
  pointer-events: auto;
}

.app-mockup .pane-tab-dot {
  grid-column: 1;
  justify-self: start;
  align-self: center;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: transparent;
}

.app-mockup .pane-tab-dot.status-active {
  background: var(--status-active-fg);
  animation: mock-status-dot-pulse 1.3s ease-in-out infinite;
}

.app-mockup .pane-tab-dot.status-idle {
  border: 1px solid var(--status-pending-fg);
}

.app-mockup .pane-tab-dot.status-attention {
  background: #e0796d;
  animation: mock-status-dot-pulse 1s ease-in-out infinite;
}

.app-mockup .pane-tab-dot.status-done {
  background: #6cae9d;
}

@keyframes mock-status-dot-pulse {
  0%,
  100% {
    opacity: 0.45;
    transform: scale(0.9);
  }

  50% {
    opacity: 1;
    transform: scale(1.12);
  }
}

.app-mockup .sidebar-actions {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr) auto;
  align-items: stretch;
  gap: 6px;
  margin: 0 4px;
  --fs-base: 13.5px;
}

.app-mockup .sidebar-action-with-hint {
  position: relative;
  display: flex;
  min-width: 0;
}

.app-mockup .sidebar-action-with-hint > .control-button {
  width: 100%;
  min-width: 0;
  gap: 6px;
  padding: 0 8px;
}

.app-mockup .sidebar-settings-button {
  padding: 0 6px;
}

.app-mockup .sidebar-actions .control-button .lucide {
  opacity: 0.8;
}

/* Let the label ellipsize instead of wrapping under the icon in a narrow sidebar. */
.app-mockup .sidebar-actions .control-button > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* --- terminal --- */
.app-mockup .mock-terminal {
  grid-row: 2;
  --mock-chrome-strip: 0px;
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  padding-top: var(--mock-chrome-strip);
  background: var(--terminal-pane-bg);
}

/* The pane is pinned to the terminal's tail, so the topmost row is cut mid-glyph
   by the pane edge. Fade it out so it reads as scrollback continuing above. */
.app-mockup .mock-terminal::before {
  content: "";
  position: absolute;
  top: var(--mock-chrome-strip);
  right: 0;
  left: 0;
  z-index: 1;
  height: 34px;
  background: linear-gradient(to bottom, var(--terminal-pane-bg) 30%, rgba(17, 19, 21, 0));
  pointer-events: none;
}

/* Rows are pre-wrapped at the pane's natural column count, so a narrower pane
   clips them at the right edge; fade that edge so it reads as "more to the
   right" instead of a hard cut through a glyph. */
.app-mockup .mock-terminal::after {
  content: "";
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 1;
  width: 26px;
  background: linear-gradient(to right, rgba(17, 19, 21, 0), var(--terminal-pane-bg));
  pointer-events: none;
}

.app-mockup .mock-terminal-screen {
  display: flex;
  min-width: 0;
  flex: 1;
  flex-direction: column;
  /* A live terminal is pinned to its tail: older scrollback runs off the top. */
  justify-content: flex-end;
  overflow: hidden;
  padding: 10px 12px;
  color: #e7e7e2;
  font-family: var(--font-mono);
  font-size: 14px;
  /* Shell text should read literally; JetBrains Mono's ligatures would fuse
     glyph pairs the terminal renders separately. */
  font-variant-ligatures: none;
  line-height: 1.2;
  white-space: pre;
}

.app-mockup [data-mock-session-view][hidden] {
  display: none;
}

.app-mockup .mock-terminal-block + .mock-terminal-block {
  margin-top: 1.5em;
}

.app-mockup .mock-terminal-line {
  min-height: 1.2em;
  overflow: hidden;
  text-overflow: clip;
}

.app-mockup .mock-terminal-cursor {
  display: inline-block;
  width: 0.6em;
  height: 1.15em;
  vertical-align: text-bottom;
  background: #f2d37b;
}

.app-mockup .tt-strong {
  color: #f4f3ec;
  font-weight: 700;
}

.app-mockup .tt-command {
  color: #8fce9b;
}

.app-mockup .tt-argument {
  color: #7fc8d8;
}

.app-mockup .tt-string {
  color: #d9c07d;
}

.app-mockup .tt-path {
  color: #9fb8d9;
}

.app-mockup .tt-dim {
  color: #737f7b;
}

/* --- turn-pane.css --- */
.app-mockup .turn-pane {
  grid-row: 2;
  position: relative;
  display: flex;
  min-width: 0;
  min-height: 0;
  background: var(--right-pane-bg);
  border-left: 1px solid var(--surface-divider);
  --fs-xs: 11.5px;
  --fs-sm: 12.5px;
  --fs-base: 13.5px;
}

.app-mockup .turn-sidebar {
  position: relative;
  width: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--right-pane-bg);
}

.app-mockup .app-titlebar-right-controls,
.app-mockup .turn-pane-header-controls {
  display: inline-flex;
  align-items: center;
  gap: 1px;
  flex: none;
}

.app-mockup .turn-pane-session-control {
  position: relative;
  display: inline-flex;
}

.app-mockup .app-titlebar [data-mock-titlebar-for][hidden] {
  display: none;
}

.app-mockup .app-titlebar .lucide:not(.app-titlebar-search-icon) {
  translate: 0 -1px;
}

.app-mockup .app-titlebar .app-titlebar-icon-link svg,
.app-mockup .app-titlebar-right-controls .turn-pane-header-button svg {
  translate: 0 -0.5px;
}

.app-mockup .app-titlebar-icon-link,
.app-mockup .app-titlebar-right-controls .turn-pane-header-button {
  translate: 0 0.5px;
}

.app-mockup .app-titlebar .sidebar-mode-toggle.is-titlebar > :is(span, button) > svg {
  translate: 0 0;
}

/* The wrapper rotates: offsetting its glyph makes it orbit the center. */
.app-mockup .app-titlebar .research-inline-spinner > .lucide {
  translate: 0 0;
}

.app-mockup .turn-pane-header-button {
  position: relative;
  display: inline-flex;
  width: 28px;
  height: 28px;
  min-height: 0;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-md);
  background: var(--chrome-control-bg);
  color: var(--text-secondary);
}

.app-mockup .turn-pane-header-button.is-active {
  border-color: var(--accent-color);
  background: var(--accent-shadow);
  color: var(--text-strong);
  box-shadow: var(--shadow-inset);
}

.app-mockup .app-titlebar .turn-pane-header-button {
  width: 26px;
  height: 26px;
  min-width: 26px;
  min-height: 26px;
  border: 0;
  background: transparent;
  color: var(--text-muted);
  box-shadow: none;
}

.app-mockup .app-titlebar .turn-pane-header-button.is-active {
  background: var(--sidebar-switcher-active-bg);
  color: var(--text-heading);
}

.app-mockup.is-interactive .app-titlebar .turn-pane-header-button:hover {
  background: var(--sidebar-switcher-hover-bg);
  color: var(--text-interactive);
}
.app-mockup.is-interactive .app-titlebar .turn-pane-header-button.is-active:hover {
  background: var(--sidebar-switcher-active-bg);
  color: var(--text-heading);
}

.app-mockup .app-titlebar .artifact-tray-badge {
  top: -2px;
  right: -2px;
}

.app-mockup .artifact-tray-badge {
  position: absolute;
  top: -5px;
  right: -5px;
  display: flex;
  min-width: 14px;
  height: 14px;
  align-items: center;
  justify-content: center;
  padding: 0 3px;
  border: 2px solid var(--chrome-header-bg);
  border-radius: 7px;
  background: var(--accent-color);
  color: var(--chrome-header-bg);
  font-size: 9.5px;
  font-weight: 700;
  line-height: 1;
}

/* --- transcript.css --- */
.app-mockup .turn-timeline {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 10px 11px 132px 10px;
  overflow-x: hidden;
  overflow-y: auto;
  overscroll-behavior: auto;
  scrollbar-width: thin;
  line-height: 1.5;
}

.app-mockup .turn-card {
  border: 1px solid var(--surface-border-strong);
  border-radius: var(--radius-md);
  background: var(--content-card-bg);
  padding: 8px 9px;
}

.app-mockup .turn-card.role-assistant {
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 2px 10px;
}

.app-mockup .turn-card.role-user {
  margin: 7px 0;
}

/* Keep injected messages in the same quiet disclosure rows as the app. */
.app-mockup .turn-card.is-tagged-instruction-message {
  margin: 0;
  padding: 0 10px;
  border: 0;
  background: transparent;
}

.app-mockup .turn-card.is-tagged-instruction-message .turn-blocks {
  gap: 0;
  margin-top: 0;
}

.app-mockup .tagged-user-instruction {
  display: grid;
  gap: 7px;
  min-width: 0;
}

.app-mockup .tagged-user-instruction .turn-text {
  white-space: pre-wrap;
}

.app-mockup .tagged-user-instruction-toggle {
  display: inline;
  justify-self: start;
  min-height: 0;
  min-width: 0;
  max-width: 100%;
  border: 0;
  border-radius: 3px;
  background: transparent;
  padding: 0 1px;
  color: var(--text-activity);
  font: inherit;
  font-size: calc(14px + var(--font-ui-size-offset));
  line-height: 1.35;
  overflow: hidden;
  text-align: left;
  text-decoration: underline dotted;
  text-underline-offset: 3px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup.is-interactive .tagged-user-instruction-toggle:hover {
  color: var(--text-tertiary);
}

.app-mockup .tagged-user-instruction-toggle:focus-visible {
  outline: 1px solid var(--text-activity);
  outline-offset: 2px;
}

.app-mockup .app-shell.is-transcript-expanded
  .turn-card.is-tagged-instruction-message:has(.tagged-user-instruction.is-collapsed) {
  display: none;
}

.app-mockup .turn-card header {
  display: flex;
  align-items: center;
  gap: 8px;
  color: var(--accent-color);
  font-size: 11.5px;
  font-weight: 700;
  text-transform: uppercase;
}

.app-mockup .turn-message-menu {
  position: relative;
  margin-left: auto;
  display: inline-flex;
}

.app-mockup .turn-message-menu-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px;
  color: rgba(217, 221, 217, 0.42);
}

.app-mockup [data-mock-menu][hidden] {
  display: none;
}

/* Once the page's script enhances a menu it portals it to the mockup root, the
   way the app portals popovers to <body>: positioned against the window, no
   pane's overflow clipping can cut it, and placeMenu pins each open to its
   trigger. The static page keeps these hidden inside their triggers. */
.app-mockup > [data-mock-menu] {
  position: absolute;
}

.app-mockup .popover-surface {
  display: flex;
  min-width: 0;
  flex-direction: column;
  border: 1px solid var(--surface-divider);
  border-radius: var(--radius-lg);
  background: var(--popover-bg);
  box-shadow: var(--popover-shadow);
}

.app-mockup .popover-surface--context {
  border: 0.5px solid var(--control-border);
  background: var(--context-menu-bg);
  box-shadow: var(--context-menu-shadow);
}

.app-mockup .turn-message-menu-popover,
.app-mockup .turn-pane-session-menu,
.app-mockup .composer-menu-popover {
  z-index: 16;
  gap: 2px;
  padding: 4px;
  overflow-y: auto;
}

.app-mockup .turn-message-menu-popover {
  width: 188px;
}

.app-mockup .turn-pane-session-menu {
  width: 360px;
}

.app-mockup .turn-pane-session-menu-label {
  padding: 5px 7px 2px;
  color: var(--text-muted);
  font-size: calc(10px + var(--font-ui-size-offset));
  font-weight: 600;
  letter-spacing: 0.06em;
  line-height: 1.2;
  text-transform: uppercase;
}

.app-mockup .turn-pane-session-menu .turn-message-menu-label {
  overflow: hidden;
  text-overflow: ellipsis;
}

.app-mockup .menu-item {
  display: flex;
  align-items: center;
  justify-content: flex-start;
  width: 100%;
  min-width: 0;
  min-height: var(--control-h-md);
  padding: 6px 10px;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: var(--fs-base);
  font-weight: 400;
  line-height: 1.25;
  text-align: left;
  text-transform: none;
  white-space: nowrap;
}

.app-mockup .menu-item.is-selected {
  background: var(--popover-item-hover-bg);
}

.app-mockup [data-mock-menu-action="pin-user-message"] {
  gap: 8px;
}

.app-mockup .turn-message-menu-label {
  min-width: 0;
  flex: 1 1 auto;
}

.app-mockup .turn-message-menu-badge {
  flex: none;
  margin-left: 10px;
  color: var(--text-muted);
  font-size: var(--fs-xs);
}

.app-mockup .menu-item.is-disabled,
.app-mockup .menu-item:disabled {
  color: var(--text-disabled);
  cursor: default;
  opacity: 0.55;
}

.app-mockup .turn-blocks {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 6px;
}

.app-mockup .turn-card header + .turn-blocks {
  margin-top: 5px;
}

.app-mockup .turn-card.role-user .turn-blocks {
  margin-top: 2px;
  gap: 0;
}

.app-mockup .turn-text,
.app-mockup .turn-markdown {
  min-width: 0;
  color: var(--text-strong);
  font-size: 14px;
  overflow-wrap: anywhere;
}

.app-mockup .turn-text.is-tagged-instruction {
  color: var(--text-activity);
}

.app-mockup .turn-markdown code {
  border-radius: var(--radius-sm);
  background: var(--transcript-code-bg);
  padding: 1px 4px;
  color: var(--text-primary);
  font-family: var(--font-mono);
  font-size: 12.5px;
}

.app-mockup .turn-image-embed {
  width: fit-content;
  max-width: 100%;
  margin: 0;
}

.app-mockup .turn-image-thumb {
  display: block;
  width: fit-content;
  max-width: 100%;
  border-radius: var(--radius-md);
  line-height: 0;
}

.app-mockup.is-interactive .turn-image-thumb {
  cursor: zoom-in;
}

.app-mockup .turn-image-thumb:focus-visible {
  outline: 2px solid var(--accent-color);
  outline-offset: 2px;
}

.app-mockup .turn-image {
  display: block;
  width: auto;
  height: auto;
  max-width: min(160px, 100%);
  max-height: 96px;
  margin: 2px 0;
  border: 1px solid var(--surface-border-default);
  border-radius: 6px;
}

/* Current Codex visualization references use the desktop app's native
   attachment treatment. The landing replica opens this control into its
   existing browser overlay; it does not imply an inline iframe. */
.app-mockup .turn-visualization-attachment {
  appearance: none;
  display: grid;
  width: 100%;
  grid-template-columns: 32px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  margin: 8px 0;
  padding: 8px 11px;
  border: 1px solid var(--surface-border-subtle);
  border-radius: var(--radius-md);
  color: var(--text-primary);
  background: var(--surface-fill-subtle);
  font: inherit;
  text-align: left;
}

.app-mockup.is-interactive .turn-visualization-attachment {
  cursor: pointer;
}

.app-mockup.is-interactive .turn-visualization-attachment:hover {
  border-color: var(--surface-border-default);
  background: var(--surface-fill-hover);
}

.app-mockup .turn-visualization-attachment:focus-visible {
  outline: 2px solid var(--accent-color);
  outline-offset: 2px;
}

.app-mockup .turn-visualization-attachment-icon {
  display: grid;
  width: 32px;
  height: 32px;
  place-items: center;
  border-radius: var(--radius-sm);
  color: var(--accent-color);
  background: color-mix(in srgb, var(--accent-color) 12%, transparent);
}

.app-mockup .turn-visualization-attachment-icon svg {
  width: 16px;
  height: 16px;
}

.app-mockup .turn-visualization-attachment-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 0;
}

.app-mockup .turn-visualization-attachment-copy strong,
.app-mockup .turn-visualization-attachment-copy span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .turn-visualization-attachment-copy strong {
  font-weight: 580;
}

.app-mockup .turn-visualization-attachment-copy span,
.app-mockup .turn-visualization-attachment-action {
  font-size: 11.5px;
}

.app-mockup .turn-visualization-attachment-copy span {
  color: var(--text-subtle);
}

.app-mockup .turn-visualization-attachment-action {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  color: var(--text-muted);
}

.app-mockup .turn-visualization-attachment-action svg {
  width: 12px;
  height: 12px;
}

/* The app's image lightbox, constrained to the replica's window rather than
   covering the marketing page. The thumbnail and expanded view share the
   original 2704×1704 source, so CSS downsizing never limits the opened image. */
.app-mockup [data-mock-image-lightbox][hidden] {
  display: none;
}

.app-mockup .mock-image-lightbox {
  position: absolute;
  inset: 0;
  z-index: 21;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 32px;
  background: rgba(0, 0, 0, 0.72);
  cursor: zoom-out;
}

.app-mockup .mock-image-lightbox-img {
  width: auto;
  max-width: 100%;
  height: auto;
  max-height: 100%;
  border-radius: var(--radius-md);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.5);
  cursor: default;
  object-fit: contain;
}

.app-mockup .mock-image-lightbox-close {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 1;
  display: inline-flex;
  width: 28px;
  height: 28px;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-md);
  background: var(--chrome-control-bg);
  color: var(--text-secondary);
  backdrop-filter: blur(6px);
}

.app-mockup.is-interactive .mock-image-lightbox-close:hover {
  background: var(--chrome-control-bg-hover);
  color: var(--text-strong);
}

.app-mockup .activity-group-block {
  color: var(--text-body-soft);
  font-size: 13px;
}

.app-mockup .activity-summary {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  align-items: center;
  border-radius: var(--radius-md);
  padding: 4px 10px;
}

.app-mockup .activity-group-label {
  color: var(--text-activity);
}

.app-mockup .turn-thinking {
  display: flex;
  align-items: center;
  gap: 7px;
  padding: 4px 10px 2px;
  color: var(--text-activity);
  font-size: 13px;
}

.app-mockup .turn-thinking-dot {
  flex: 0 0 auto;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  animation: mock-status-dot-pulse 1.3s ease-in-out infinite;
}

.app-mockup .turn-thinking-label {
  font-style: italic;
}

/* --- composer --- */
.app-mockup .turn-sidebar-input {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  display: flex;
  flex-direction: column;
  min-width: 0;
  max-height: 100%;
  overflow: hidden;
  padding: 10px 13px 10px 12px;
  background: linear-gradient(to top, var(--right-pane-bg) 88%, rgba(23, 27, 29, 0));
}

.app-mockup .native-input {
  display: flex;
  flex-direction: column;
  gap: 8px;
  justify-content: flex-end;
  min-width: 0;
}

.app-mockup .mock-textarea {
  min-height: 40px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-md);
  background: var(--field-bg);
  color: var(--placeholder-color);
  font-size: calc(var(--fs-base) + 1px);
  padding: 8px 9px;
}

.app-mockup .native-input-submit-actions {
  display: flex;
  align-items: center;
  flex-wrap: nowrap;
  justify-content: flex-end;
  gap: 6px;
}

.app-mockup .native-input-submit-actions .control-button {
  flex-wrap: nowrap;
  gap: 6px;
  min-height: var(--control-h-md);
  padding: 0 8px;
}

.app-mockup .composer-menu {
  position: relative;
  display: flex;
  flex: 0 0 auto;
  margin-left: auto;
  margin-right: 2px;
}

.app-mockup .composer-menu-trigger {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  color: var(--control-fg-muted);
}

.app-mockup .composer-menu-popover {
  width: 220px;
}

.app-mockup .composer-menu-popover .menu-item {
  gap: 10px;
}

.app-mockup .composer-menu-popover .menu-item > svg {
  flex-shrink: 0;
}

.app-mockup .queue-button-group {
  display: inline-flex;
  align-items: center;
}

.app-mockup .queue-button {
  column-gap: 7px;
}

.app-mockup .queue-button-group .queue-button-main {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

.app-mockup .queue-menu-button {
  flex: 0 0 auto;
  min-width: 22px;
  margin-left: -1px;
  padding: 0 4px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

.app-mockup .queue-menu-button .lucide {
  opacity: 0.82;
}

/* ------------------------------------------------------------------ */
/* Collapsed panes. A collapsed pane keeps its grid track and zeroes it rather
   than leaving the grid, so every combination of collapsed/expanded resolves
   against one template — including the narrow layouts where the terminal has
   already dropped out. The panes clip their own overflow, so nothing leaks out
   of a zero-width track.

   Specificity is deliberately one class above the container-query rules below,
   which set the same custom properties. */
.app-mockup .app-shell.is-sidebar-collapsed {
  --sidebar-width: 0px;
}

.app-mockup .app-shell.is-right-collapsed {
  --turn-pane-width: 0px;
}

.app-mockup .app-shell.is-sidebar-collapsed .sidebar,
.app-mockup .app-shell.is-right-collapsed .turn-pane {
  border: 0;
}

/* A border-box element cannot narrow past its own padding, so the collapsed
   sidebar sheds its horizontal padding to reach zero. */
.app-mockup .app-shell.is-sidebar-collapsed .sidebar {
  padding-inline: 0;
}

.app-mockup .turn-pane {
  overflow: hidden;
}

.app-mockup .terminal-pane-toolbar {
  position: absolute;
  top: 8px;
  right: 12px;
  z-index: 2;
  display: flex;
}

.app-mockup .terminal-pane-toolbar > :not(:last-child) {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}
.app-mockup .terminal-pane-toolbar > :not(:first-child) {
  margin-left: -1px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}
.app-mockup .app-shell:not(.is-right-collapsed) [data-mock-action="show-right"],
.app-mockup .app-shell.is-right-collapsed [data-mock-action="hide-right"],
.app-mockup .app-shell:not(.is-terminal-expanded) [data-mock-action="expand-terminal"] .mock-icon-collapse,
.app-mockup .app-shell.is-terminal-expanded [data-mock-action="expand-terminal"] .mock-icon-expand {
  display: none;
}
.app-mockup .app-shell.is-terminal-expanded .mock-terminal {
  grid-row: 1 / -1;
  position: absolute;
  top: var(--app-titlebar-height);
  left: var(--sidebar-width);
  right: 0;
  bottom: 0;
  z-index: 8;
}
/* Pin the user's prompt, never injected instructions or skill disclosures.
   Expanded transcripts keep every message in normal reading order. */
.app-mockup .app-shell:not(.is-transcript-expanded)
  .turn-timeline[data-mock-pinned-user="true"] > .role-user:not(.is-tagged-instruction-message) {
  position: sticky;
  top: 0;
  z-index: 2;
}

/* Cover the scroller's 10px top padding so text cannot peek over the card.
   End at the outer border rather than painting over its rounded corners. */
.app-mockup .app-shell:not(.is-transcript-expanded)
  .turn-timeline[data-mock-pinned-user="true"] > .role-user:not(.is-tagged-instruction-message)::before {
  content: "";
  position: absolute;
  top: -11px;
  left: -11px;
  right: -12px;
  height: 10px;
  z-index: -1;
  background: var(--right-pane-bg);
}

/* ------------------------------------------------------------------ */
/* The expanded transcript. It leaves the grid and covers everything right of
   the sidebar beneath the unified titlebar, exactly as the app does, and the
   timeline collapses to a centred reading column rather than running full width. */
.app-mockup .app-shell.is-transcript-expanded .turn-pane {
  /* The absolute inset already clears the titlebar; row 2 would add it twice. */
  grid-row: 1 / -1;
  position: absolute;
  top: var(--app-titlebar-height);
  right: 0;
  bottom: 0;
  left: var(--sidebar-width);
  z-index: 7;
  width: auto;
  box-shadow: inset 1px 0 0 var(--surface-divider);
}

.app-mockup .app-shell.is-transcript-expanded .turn-timeline {
  align-items: center;
  /* DRIFT GUARD: Keep in sync with src/styles/features/transcript.css
     turn-timeline padding (24+24=48) — single-pane table bleed is
     calc(100% - 48px) via the mock's container width. */
  padding-right: 24px;
  padding-left: 24px;
}

.app-mockup .app-shell.is-transcript-expanded .turn-timeline > * {
  /* DRIFT GUARD: Table bleed +320/-160 math depends on this 700. */
  width: min(700px, 100%);
}

/* Table-only bleed for the static mock: prose stays 700, tables bleed to
   1020. Single-pane uses the timeline content box; the mock has no viewport
   sidebar variable so use 100% of the pane instead of 100vw - sidebar. The
   real app's transcript.css uses 100vw - var(--sidebar-width) - 48px. */
.app-mockup .app-shell.is-transcript-expanded .turn-markdown-table-wrap {
  max-width: 100%;
}
.app-mockup .app-shell.is-transcript-expanded .turn-markdown-table-wrap {
  width: min(1020px, calc(100% + 320px));
  margin-left: -160px;
  max-width: none;
}

.app-mockup .app-shell.is-transcript-expanded .native-input {
  width: 100%;
  max-width: 700px;
  margin: 0 auto;
}

/* Same icon convention as the sidebar groups: -expand shows the action, and
   -collapse shows the way back. */
.app-mockup .app-shell:not(.is-transcript-expanded) [data-mock-action="expand-transcript"] .mock-icon-collapse,
.app-mockup .app-shell.is-transcript-expanded [data-mock-action="expand-transcript"] .mock-icon-expand {
  display: none;
}

/* A header button that is holding a mode open reads as pushed in, not as a
   different icon on the same neutral chip. */
.app-mockup .turn-pane-header-button.is-active {
  border-color: var(--accent-color);
  background: var(--accent-shadow);
  color: var(--text-strong);
  box-shadow: inset 0 1px 3px rgba(0, 0, 0, 0.45);
}

.app-mockup.is-interactive .turn-pane-header-button.is-active:hover {
  background: var(--accent-shadow);
  color: var(--text-strong);
}

/* ------------------------------------------------------------------ */
/* The five panels the header opens. Each ships hidden; the script only flips
   the hidden attribute and the button's pressed state. */
.app-mockup [data-mock-panel][hidden] {
  display: none;
}

/* Prompt library (turn-pane.css). Anchored under its trigger rather than
   portaled — inside the replica there is nothing to escape. */
.app-mockup .prompt-library-menu,
.app-mockup .notification-journal-menu {
  position: absolute;
  top: 6px;
  right: 10px;
  z-index: 13;
  display: flex;
  width: min(300px, calc(100% - 20px));
  max-height: 280px;
  flex-direction: column;
  gap: 6px;
  padding: 8px;
  overflow: hidden;
  border: 1px solid var(--surface-divider);
  border-radius: var(--radius-lg);
  /* Keep the transcript completely occluded. This is intentionally a literal
     opaque fill rather than a translucent panel or inherited surface token. */
  background: #1d2224;
  opacity: 1;
  isolation: isolate;
  box-shadow: var(--popover-shadow);
}

.app-mockup .notification-journal-menu {
  width: min(340px, calc(100% - 20px));
  gap: 8px;
}

.app-mockup .notification-journal {
  position: relative;
  display: flex;
}

.app-mockup .notification-journal .turn-pane-header-button {
  position: relative;
}

.app-mockup .notification-journal-unread-dot {
  position: absolute;
  top: 4px;
  right: 4px;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-info-fg);
  pointer-events: none;
}

.app-mockup .notification-journal-unread-dot[hidden] {
  display: none;
}

.app-mockup .notification-journal-toolbar {
  display: flex;
  flex: none;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.app-mockup .notification-journal-toggle {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
  border: 0;
  padding: 2px 4px 2px 2px;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--fs-sm);
  cursor: pointer;
}

.app-mockup.is-interactive .notification-journal-toggle:hover {
  background: color-mix(in srgb, var(--text-primary) 6%, transparent);
  color: var(--text-primary);
}

.app-mockup .notification-journal-checkbox {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 13px;
  height: 13px;
  flex: 0 0 auto;
  border: 1px solid var(--accent-strong);
  border-radius: 4px;
  background: var(--accent-strong);
  color: var(--text-on-accent);
}

.app-mockup .notification-journal-toggle.is-off .notification-journal-checkbox {
  border-color: var(--surface-border-default);
  background: transparent;
  color: transparent;
}

.app-mockup .notification-journal-mark-all {
  flex: none;
  min-height: 0;
  padding: 4px 8px;
  font-size: var(--fs-xs);
}

.app-mockup .notification-journal-mark-all:disabled {
  opacity: 0.45;
  cursor: default;
}

.app-mockup .notification-journal-feed {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  gap: 8px;
  overflow: auto;
}

.app-mockup .notification-journal-empty {
  margin: 12px 4px;
  color: var(--text-subtle);
  font-size: var(--fs-sm);
}

.app-mockup .notification-journal-item {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 8px 10px;
  border: 1px solid var(--surface-divider);
  border-radius: 10px;
  background: color-mix(in srgb, var(--text-primary) 3%, transparent);
}

.app-mockup .notification-journal-item.is-unread {
  border-color: color-mix(in srgb, var(--status-info-fg) 40%, var(--surface-divider));
  background: var(--status-info-bg);
}

.app-mockup .notification-journal-item-heading {
  display: flex;
  min-width: 0;
  align-items: baseline;
  gap: 6px;
}

.app-mockup .notification-journal-item-dot {
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--status-info-fg);
}

.app-mockup .notification-journal-item-heading strong {
  min-width: 0;
  overflow: hidden;
  font-size: var(--fs-sm);
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .notification-journal-item-time {
  flex: none;
  margin-left: auto;
  color: var(--text-subtle);
  font-size: var(--fs-xs);
  font-weight: 450;
}

.app-mockup .notification-journal-item-body {
  margin: 0;
  overflow-wrap: anywhere;
  color: var(--text-secondary);
  font-size: var(--fs-sm);
  white-space: pre-wrap;
}

.app-mockup .notification-journal-item-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 2px;
}

.app-mockup .notification-journal-item-actions .control-button {
  min-height: 0;
  padding: 3px 8px;
  font-size: var(--fs-xs);
}

.app-mockup .notification-journal-clear {
  margin-left: auto;
}

.app-mockup .prompt-library-search {
  width: 100%;
  min-height: var(--control-h-md);
  padding: 0 10px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-md);
  background: var(--field-bg);
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: var(--fs-base);
  outline: none;
}

.app-mockup .prompt-library-list {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  flex-direction: column;
  gap: 1px;
  overflow-y: auto;
  overscroll-behavior: auto;
}

.app-mockup .prompt-library-section {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 3px;
  border: 1px dashed transparent;
  border-radius: var(--radius-md);
}

.app-mockup .prompt-library-section-header {
  display: flex;
  align-items: center;
  gap: 2px;
  padding: 2px 5px 1px;
}

.app-mockup .prompt-library-section-heading {
  display: flex;
  align-items: baseline;
  flex: 1 1 auto;
  min-width: 0;
  gap: 5px;
}

.app-mockup .prompt-library-section-label {
  min-width: 0;
  overflow: hidden;
  color: var(--text-muted);
  font-size: var(--fs-xs);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .prompt-library-section-path {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--text-faint);
  font-size: calc(10px + var(--font-ui-size-offset));
  font-weight: 400;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .prompt-library-icon-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  align-self: center;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-muted);
}

.app-mockup .prompt-library-divider {
  height: 1px;
  flex: none;
  margin: 7px 5px;
  background: var(--surface-divider);
}

.app-mockup .prompt-library-item {
  position: relative;
  display: flex;
  align-items: stretch;
  min-width: 0;
}

.app-mockup .prompt-library-item-main {
  display: flex;
  align-items: flex-start;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 30px;
  flex-direction: column;
  gap: 2px;
  padding: 5px 30px 5px 9px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: var(--fs-base);
  text-align: left;
}

.app-mockup .prompt-library-item-name {
  max-width: 100%;
  overflow: hidden;
  color: var(--text-primary);
  font-size: var(--fs-base);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup.is-interactive .prompt-library-item-main:hover {
  background: var(--popover-item-hover-bg);
}

.app-mockup .prompt-library-item-text {
  display: -webkit-box;
  overflow: hidden;
  color: var(--text-secondary);
  font-size: var(--fs-base);
  line-height: 1.35;
  text-overflow: ellipsis;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 3;
  line-clamp: 3;
}

.app-mockup .prompt-library-empty {
  padding: 10px;
  color: var(--text-muted);
  font-size: var(--fs-base);
  text-align: center;
}

/* Artifact tray (artifact-tray.css): a small card under the header's paperclip. */
.app-mockup .artifact-tray {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 12;
  display: flex;
  width: 216px;
  max-width: calc(100% - 16px);
  flex-direction: column;
  border: 1px solid var(--control-border);
  border-radius: 10px;
  background: var(--right-pane-bg);
  box-shadow: 0 14px 38px rgb(0 0 0 / 38%);
}

.app-mockup .artifact-tray-titlebar {
  display: flex;
  height: 26px;
  flex: 0 0 26px;
  align-items: center;
  gap: 6px;
  padding: 0 9px;
  border-bottom: 1px solid var(--surface-divider);
  border-radius: 9px 9px 0 0;
  background: var(--chrome-header-bg);
}

.app-mockup .artifact-tray-clip,
.app-mockup .artifact-tray-label {
  color: var(--accent-color);
}

.app-mockup .artifact-tray-label {
  flex: 1;
  font-size: 10px;
  font-weight: 750;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.app-mockup .artifact-tray-chrome-button {
  display: inline-flex;
  width: 16px;
  height: 16px;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: transparent;
  color: var(--text-faint, #6f7773);
}

.app-mockup.is-interactive .artifact-tray-chrome-button:hover {
  background: var(--hover-chrome-bg);
  color: var(--text-strong);
}

.app-mockup .artifact-tray-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  max-height: 244px;
  padding: 3px;
  overflow-y: auto;
  overscroll-behavior: auto;
}

.app-mockup .artifact-tray-row {
  display: flex;
  align-items: center;
  gap: 7px;
  width: 100%;
  min-height: 26px;
  padding: 3px 6px;
  border: 1px solid transparent;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: 12px;
  text-align: left;
}

.app-mockup.is-interactive .artifact-tray-row:hover {
  background: var(--popover-item-hover-bg);
}

.app-mockup .artifact-tray-thumb {
  display: flex;
  flex: none;
  width: 18px;
  height: 18px;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border: 1px solid var(--surface-divider);
  border-radius: 4px;
  background: var(--popover-bg);
  color: var(--text-muted);
}

.app-mockup .artifact-tray-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.app-mockup .artifact-tray-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .artifact-tray-meta {
  flex: none;
  color: var(--text-faint, #6f7773);
  font-size: 10px;
}

/* Browser overlay (browser.css): floats over the terminal beneath the 40px
   titlebar, inset from the window and clear of the turn pane. */
.app-mockup .browser-overlay {
  position: absolute;
  top: calc(var(--app-titlebar-height) + 12px);
  right: calc(var(--turn-pane-width) + 20px);
  height: calc(100% - var(--app-titlebar-height) - 32px);
  left: 64px;
  z-index: 13;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  border: 1px solid var(--surface-divider);
  border-radius: 12px;
  background: #0e1011;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.5);
}

.app-mockup .app-shell.is-transcript-expanded .browser-overlay {
  right: 20px;
}

.app-mockup .browser-overlay-nav {
  flex: 0 0 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  height: 40px;
  padding: 0 10px;
  border-bottom: 1px solid var(--surface-divider);
  background: var(--chrome-header-bg);
}

.app-mockup .browser-overlay-button,
.app-mockup .browser-overlay-close-button {
  display: inline-flex;
  width: 28px;
  height: 28px;
  flex: none;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-md);
  background: var(--chrome-control-bg);
  color: var(--text-secondary);
}

.app-mockup.is-interactive .browser-overlay-button:hover {
  background: var(--hover-chrome-bg);
  color: var(--text-strong);
}

.app-mockup .browser-overlay-history-controls,
.app-mockup .browser-overlay-nav-controls {
  display: flex;
  flex: none;
  gap: 4px;
}

.app-mockup .browser-overlay-nav-controls {
  gap: 6px;
}

.app-mockup .browser-preview-mode-label {
  align-self: center;
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: 12px;
}

.app-mockup .browser-overlay-nav-form {
  display: flex;
  flex: 1;
  min-width: 0;
  align-items: center;
}

.app-mockup .browser-overlay-url {
  flex: 1;
  width: 100%;
  min-width: 0;
  height: 30px;
  padding: 7px 10px;
  border: 1px solid var(--control-border);
  border-radius: var(--radius-md);
  background: var(--field-bg);
  color: var(--text-strong);
  font-family: var(--font-ui);
  font-size: var(--fs-base);
  outline: none;
}

.app-mockup .browser-overlay-page {
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
  padding: 22px 26px;
  background: #f7f7f4;
}

.app-mockup .browser-overlay-page[data-mock-browser-kind="visualization"] {
  background: #101314;
}

.app-mockup .browser-overlay-page[data-mock-browser-kind="default"] {
  padding: 16px 20px;
  background: #0f0f0f;
  overflow-y: auto;
}
.app-mockup .mock-youtube { color: #f1f1f1; font-family: Arial, sans-serif; font-size: 12px; }
.app-mockup .mock-youtube svg { flex-shrink: 0; }
.app-mockup .mock-youtube-header { display: flex; align-items: center; gap: 14px; margin-bottom: 18px; }
.app-mockup .mock-youtube-brand { display: flex; align-items: center; gap: 3px; font-size: 18px; font-weight: 700; letter-spacing: -1px; white-space: nowrap; }
.app-mockup .mock-youtube-brand > span { display: grid; place-items: center; width: 27px; height: 19px; border-radius: 6px; background: #f03; color: white; font-size: 12px; }
.app-mockup .mock-youtube-search { display: flex; align-items: center; flex: 1; min-width: 0; border: 1px solid #303030; border-radius: 20px; color: #ccc; overflow: hidden; }
.app-mockup .mock-youtube-search > span { flex: 1; padding: 8px 12px; overflow: hidden; white-space: nowrap; }
.app-mockup .mock-youtube-search > svg { box-sizing: content-box; padding: 7px 12px; background: #222; border-left: 1px solid #303030; }
.app-mockup .mock-youtube-round, .app-mockup .mock-youtube-account { display: grid; place-items: center; flex-shrink: 0; width: 29px; height: 29px; border-radius: 50%; background: #272727; }
.app-mockup .mock-youtube-account { background: #7250a0; color: white; }
.app-mockup .mock-youtube-player { position: relative; overflow: hidden; border-radius: 10px; background: black; }
.app-mockup .mock-youtube-video { display: block; width: 100%; height: auto; aspect-ratio: 16 / 9; object-fit: contain; }
.app-mockup .mock-youtube-player-chrome { position: absolute; bottom: 0; left: 0; right: 0; padding: 24px 12px 10px; background: linear-gradient(transparent, #000b); pointer-events: none; }
.app-mockup .mock-youtube-progress { height: 3px; background: #ffffff60; margin-bottom: 10px; }
.app-mockup .mock-youtube-progress > span { display: block; width: 20%; height: 100%; background: #f03; }
.app-mockup .mock-youtube-player-tools { display: flex; align-items: center; gap: 14px; font-size: 10px; }
.app-mockup .mock-youtube-player-spacer { flex: 1; }
.app-mockup .mock-youtube h4 { margin: 12px 0; font-size: 16px; line-height: 1.4; font-weight: 700; }
.app-mockup .mock-youtube-channel { display: flex; align-items: center; gap: 9px; }
.app-mockup .mock-youtube-avatar { display: grid; place-items: center; flex-shrink: 0; width: 33px; height: 33px; border-radius: 50%; object-fit: cover; font-size: 15px; }
.app-mockup .mock-youtube-channel-name { display: flex; flex-direction: column; gap: 4px; }
.app-mockup .mock-youtube-channel-name strong { display: flex; align-items: center; gap: 5px; }
.app-mockup .mock-youtube-channel-name small { color: #aaa; font-size: 10px; }
.app-mockup .mock-youtube-subscribe { margin-left: 9px; padding: 9px 13px; border-radius: 20px; background: #f1f1f1; color: #0f0f0f; font-weight: 600; }
.app-mockup .mock-youtube-actions { display: flex; gap: 7px; margin: 12px 0; }
.app-mockup .mock-youtube-pill { display: flex; align-items: center; gap: 9px; padding: 8px 12px; background: #272727; border-radius: 20px; font-weight: 600; }
.app-mockup .mock-youtube-pill i { width: 1px; height: 17px; background: #555; margin: 0 2px; }
.app-mockup .mock-youtube-description { display: flex; flex-direction: column; gap: 5px; padding: 12px; border-radius: 10px; background: #272727; font-size: 11px; line-height: 1.5; }
.app-mockup .mock-youtube-tags { color: #3ea6ff; overflow-wrap: anywhere; }
.app-mockup .mock-youtube-comments { margin-top: 20px; }
.app-mockup .mock-youtube-comments-heading { display: flex; align-items: center; gap: 24px; margin-bottom: 20px; }
.app-mockup .mock-youtube-comments-heading > strong { font-size: 16px; }
.app-mockup .mock-youtube-comments-heading > span { display: flex; align-items: center; gap: 7px; }
.app-mockup .mock-youtube-add-comment { display: flex; align-items: center; gap: 12px; margin-bottom: 22px; }
.app-mockup .mock-youtube-add-comment > span:last-child { flex: 1; color: #aaa; border-bottom: 1px solid #444; padding-bottom: 7px; }
.app-mockup .mock-youtube-comment { display: flex; gap: 11px; margin-bottom: 20px; }
.app-mockup .mock-youtube-comment-body { flex: 1; min-width: 0; }
.app-mockup .mock-youtube-comment-author { display: flex; align-items: center; gap: 6px; font-size: 10px; }
.app-mockup .mock-youtube-comment-author > span { color: #aaa; }
.app-mockup .mock-youtube-comment-author > svg { margin-left: auto; }
.app-mockup .mock-youtube-comment p { margin: 6px 0 9px; font-size: 12px; line-height: 1.5; }
.app-mockup .mock-youtube-comment-actions { display: flex; align-items: center; gap: 10px; font-size: 10px; }
.app-mockup .mock-youtube-comment-actions > strong { margin-left: 6px; }
.app-mockup .mock-youtube-replies { display: flex; align-items: center; gap: 8px; margin-top: 12px; color: #3ea6ff; font-weight: 600; font-size: 11px; }

/* A stand-in for the dev server's page: enough structure to read as a rendered
   document, with none of it pretending to be live. */
.app-mockup .mock-preview {
  display: flex;
  max-width: 340px;
  flex-direction: column;
  gap: 10px;
  color: #1c2022;
}

.app-mockup .mock-youtube[hidden],
.app-mockup .mock-preview[hidden] {
  display: none;
}

.app-mockup .mock-visualization-preview {
  color: #e7e7e2;
}

.app-mockup .mock-visualization-preview .mock-preview-eyebrow,
.app-mockup .mock-visualization-preview .mock-preview-name {
  color: #8a938e;
}

.app-mockup .mock-visualization-preview .mock-preview-row {
  border-top-color: #2a2d2f;
}

.app-mockup .mock-preview-eyebrow {
  margin: 0;
  color: #6f7773;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.14em;
  text-transform: uppercase;
}

.app-mockup .mock-preview h4 {
  margin: 0;
  font-size: 20px;
  font-weight: 500;
  letter-spacing: -0.02em;
}

.app-mockup .mock-preview-figure {
  margin: 0;
  color: #2c7a65;
  font-size: 13px;
  font-variant-numeric: tabular-nums;
}

.app-mockup .mock-preview-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  padding-top: 8px;
  border-top: 1px solid #e2e2dd;
  font-family: var(--font-mono);
  font-size: 10.5px;
}

.app-mockup .mock-preview-name {
  min-width: 0;
  overflow: hidden;
  color: #4a4f4d;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .mock-preview-fail {
  flex: none;
  color: #b4433a;
}

.app-mockup .mock-preview-pass {
  flex: none;
  color: #3f7a5f;
}

/* Queue split (transcript.css): the queue stops floating over the transcript
   and takes its own region below it. The transcript is genuinely shortened
   rather than covered, which is the point of the split. */
.app-mockup .turn-sidebar-input.is-split {
  height: 45%;
  overflow: hidden;
  padding-top: 0;
  border-top: 1px solid var(--surface-divider);
  background: var(--right-pane-bg);
}

.app-mockup .turn-sidebar:has(.turn-sidebar-input.is-split) .turn-timeline {
  bottom: 45%;
  padding-bottom: 10px;
}

.app-mockup .turn-sidebar-input.is-split .native-input {
  flex: 1 1 auto;
  min-height: 0;
  justify-content: flex-end;
}

.app-mockup .turn-sidebar-input.is-split .queued-turn-stack {
  flex: 1 1 auto;
  align-content: start;
}

.app-mockup .turn-sidebar-input.is-split .queue-empty-state + .queued-turn-stack {
  /* The empty stack would otherwise claim half the flexible queue area, which
     centers the placeholder in only the upper half instead of the full region. */
  display: none;
}

.app-mockup .queue-empty-state {
  flex: 1 1 auto;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 100%;
  color: var(--text-tertiary);
  font-size: calc(14px + var(--font-ui-size-offset));
  line-height: 1.4;
  text-align: center;
}

/* ------------------------------------------------------------------ */
/* Collapsible groups. Every group ships its panes; collapsing is a class,
   so the static page and the enhanced one render from the same markup. */
.app-mockup .pane-group.is-collapsed .pane-list-body {
  display: none;
}

.app-mockup .pane-group.has-panes.is-collapsed .pane-group-header {
  margin-bottom: 0;
}

/* The count is a collapsed-group affordance in the app; expanding hides it. */
.app-mockup .pane-group:not(.is-collapsed) .pane-group-count,
.app-mockup .pane-group:not(.is-collapsed) .pane-group-status-icons,
.app-mockup .pane-group:not(.is-collapsed) .mock-icon-expand,
.app-mockup .pane-group.is-collapsed .mock-icon-collapse {
  display: none;
}

/* ------------------------------------------------------------------ */
/* Replay. The tiny blocking bootstrap activates server-rendered staging hints
   before first paint; the deferred enhancement atomically replaces them with
   its runtime classes. If either script is unavailable, the hints do nothing
   and the complete static session remains visible. */
html.mock-replay-boot .app-mockup [data-replay-pending],
.app-mockup [data-step].is-pending,
.app-mockup .mock-terminal-line.is-pending {
  display: none;
}

.app-mockup .is-revealed {
  animation: mock-reveal 260ms ease-out both;
}

.app-mockup .mock-terminal-line.is-revealed {
  animation-duration: 120ms;
}

@keyframes mock-reveal {
  from {
    opacity: 0;
    transform: translateY(3px);
  }

  to {
    opacity: 1;
    transform: none;
  }
}

/* ------------------------------------------------------------------ */
/* Queue demo (composer.css). The stack grows upward from the composer as
   turns are queued, exactly as it does in the app. */
.app-mockup .queued-turn-stack {
  display: grid;
  align-content: end;
  gap: 6px;
  min-width: 0;
  min-height: 0;
  flex: 0 1 auto;
  overflow: auto;
  overscroll-behavior: auto;
  padding-block: 4px;
}

.app-mockup .queued-turn {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto;
  gap: 4px 8px;
  align-items: start;
  min-width: 0;
  border: 1px solid var(--queued-turn-border);
  border-radius: var(--radius-md);
  background: var(--content-inset-bg);
  color: var(--text-body-soft);
  padding: 7px 8px;
  font-size: var(--fs-base);
  line-height: 1.4;
}

.app-mockup .queued-turn-text {
  display: block;
  min-width: 0;
  align-self: center;
  overflow-wrap: anywhere;
  white-space: pre-wrap;
}

.app-mockup .queued-turn-actions {
  display: flex;
  gap: 4px;
}

.app-mockup .queued-turn-actions > button {
  min-height: var(--control-h-sm);
  padding: 2px 6px;
  font-size: var(--fs-sm);
}

.app-mockup .queued-turn-remove svg {
  width: 13px;
  height: 13px;
  opacity: 0.85;
}

/* The sidebar tab mirrors the queue depth, the way it does in the app. */
.app-mockup .pane-tab-status-queued {
  background: color-mix(in srgb, var(--status-active-fg) 8%, var(--pane-tab-status-bg));
  color: color-mix(in srgb, var(--status-active-fg) 70%, var(--text-subtle));
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--status-active-fg) 18%, transparent);
}

/* ------------------------------------------------------------------ */
/* Confirm dialogs (shell.css). The notification journal's clear action
   opens one over the replica window. */

.app-mockup .confirm-dialog-backdrop {
  position: absolute;
  inset: 0;
  z-index: 19;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 18px;
  background: rgba(8, 10, 12, 0.58);
}

.app-mockup .confirm-dialog-backdrop[hidden] {
  display: none;
}

.app-mockup .confirm-dialog {
  display: flex;
  flex-direction: column;
  width: min(440px, 100%);
  gap: 10px;
  border: 1px solid var(--dialog-border);
  border-radius: 10px;
  background: var(--content-card-bg);
  box-shadow: var(--dialog-shadow);
  padding: 16px;
}

.app-mockup .confirm-dialog p {
  margin: 0;
  font-size: var(--fs-base);
  line-height: 1.5;
  color: var(--text-secondary);
}

.app-mockup .confirm-dialog-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 4px;
}

.app-mockup .confirm-dialog-actions .control-button {
  min-height: var(--control-h-md);
  padding: 0 12px;
  font-size: var(--fs-base);
}

/* ------------------------------------------------------------------ */
/* Sidebar context menus (shell.css). Right-clicking a terminal tab opens
   its details menu; a group's … button or a right-click on its background
   opens the group menu. The script positions them against the window and
   clamps them inside it, as the app clamps to the viewport. */
.app-mockup [data-mock-tab-menu][hidden],
.app-mockup [data-mock-group-menu][hidden] {
  display: none;
}

.app-mockup .pane-context-menu {
  position: absolute;
  top: 0;
  left: 0;
  z-index: 17;
  width: min(320px, calc(100% - 16px));
  max-height: calc(100% - 16px);
  overflow: auto;
  padding: 6px;
  color: var(--text-body-soft);
  font-size: 13.5px;
  user-select: text;
}

.app-mockup .pane-context-details {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  column-gap: 10px;
  row-gap: 1px;
  margin: 0;
  font-size: var(--fs-sm);
}

.app-mockup .pane-context-details div {
  display: contents;
}

.app-mockup .pane-context-details dt {
  min-width: 0;
  padding: 3px 0 3px 6px;
  white-space: nowrap;
  color: var(--text-muted);
}

.app-mockup .pane-context-details dd {
  min-width: 0;
  margin: 0;
  padding: 3px 6px 3px 0;
  color: var(--text-strong);
  overflow-wrap: anywhere;
}

/* Agent status is just another row; a small status dot sits before its value. */
.app-mockup .pane-context-status-row dd {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.app-mockup .pane-context-status-row dd::before {
  content: "";
  flex: none;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--text-muted);
}

.app-mockup .pane-context-status-row.status-active dd::before {
  background: var(--pane-status-active-dot);
}

.app-mockup .pane-context-status-row.status-attention dd::before {
  background: #e0a96d;
}

.app-mockup .pane-context-status-row.status-done dd::before {
  background: var(--accent-strong);
}

.app-mockup .pane-context-actions,
.app-mockup .group-context-actions {
  display: grid;
  gap: 1px;
}

.app-mockup .pane-context-actions {
  margin-top: 6px;
  padding-top: 4px;
  border-top: 0.5px solid var(--surface-border-default);
  user-select: none;
}

.app-mockup .group-context-actions {
  margin: 0;
  padding: 0;
}

.app-mockup .pane-context-actions button,
.app-mockup .group-context-actions button {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr);
  align-items: center;
  justify-content: start;
  gap: 8px;
  width: 100%;
  min-height: 28px;
  min-width: 0;
  padding: 5px 8px;
  border: 0;
  border-radius: 5px;
  background: transparent;
  color: var(--text-body-soft);
  font-size: inherit;
  line-height: 1.2;
  text-align: left;
}

.app-mockup .pane-context-actions button.context-menu-has-shortcut,
.app-mockup .group-context-actions button.context-menu-has-shortcut {
  grid-template-columns: 16px minmax(0, 1fr) auto;
}

.app-mockup .pane-context-actions svg,
.app-mockup .group-context-actions svg {
  justify-self: center;
}

.app-mockup .pane-context-actions span,
.app-mockup .group-context-actions span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .context-menu-shortcut {
  min-width: 0;
  color: var(--text-muted);
  font: inherit;
  white-space: nowrap;
}

.app-mockup .context-menu-shortcut.is-keycap {
  display: inline-grid;
  min-width: 17px;
  height: 17px;
  place-items: center;
  justify-self: end;
  padding: 0 4px;
  border: 1px solid var(--surface-border-default);
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  background: var(--surface-fill-faint);
  box-shadow: inset 0 -1px 0 var(--surface-border-faint);
}

/* The collapse item ships both shortcut variants and toggles them via the
   hidden attribute; these display rules would otherwise out-rank the UA's
   own [hidden] rule and leave both variants showing. */
.app-mockup .context-menu-shortcut.is-keycap[hidden],
.app-mockup .context-menu-shortcut-options[hidden] {
  display: none;
}

.app-mockup .context-menu-shortcut-options {
  display: inline-flex;
  align-items: center;
  justify-self: end;
  gap: 3px;
  overflow: visible;
}

.app-mockup .context-menu-shortcut-options > span {
  overflow: visible;
  color: #68716d;
  font-size: 9px;
}

.app-mockup .context-menu-divider {
  height: 1px;
  margin: 4px 6px;
  background: var(--surface-border-default);
}

/* The action-only group menu tightens the chrome and drops text selection. */
.app-mockup .group-context-menu {
  width: min(220px, calc(100% - 16px));
  padding: 4px;
  user-select: none;
}

/* ------------------------------------------------------------------ */
/* Research mode (research.css + journal.css). Research mode is a full-canvas
   sidebar-free editorial stream of questions with a responsive Right Pinned
   Rail (collapsing to a horizontal top dock on compact widths) plus the full
   document and Recent Activity views behind it. Both Terminal and Research
   stages ship inside the same window behind the unified top titlebar. */
.app-mockup .research-folder-switcher.is-titlebar {
  display: inline-flex;
  align-items: center;
  position: relative;
  margin: 0;
  min-width: 0;
  max-width: 100%;
}

.app-mockup .research-folder-switcher.is-titlebar[hidden] {
  display: none;
}

.app-mockup .research-folder-switcher.is-titlebar .research-folder-trigger {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  width: auto;
  max-width: min(190px, 100%);
  min-height: 26px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-md);
  color: var(--text-secondary);
  background: transparent;
  font-size: var(--fs-sm);
  text-align: left;
}

.app-mockup .research-folder-switcher.is-titlebar .research-folder-trigger-name {
  min-width: 0;
  overflow: hidden;
  color: var(--text-interactive);
  font-weight: 500;
  letter-spacing: 0.01em;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .research-folder-switcher.is-titlebar .research-folder-trigger > svg {
  flex: none;
  color: var(--text-subtle);
}

/* Research mode takes the full row-2 canvas: no sidebar, terminal, or turn pane. */
.app-mockup .app-shell.is-research-mode {
  grid-template-columns: minmax(0, 1fr);
  background: var(--research-workspace-bg);
}

.app-mockup .app-shell.is-research-mode > .sidebar,
.app-mockup .app-shell.is-research-mode > .mock-terminal,
.app-mockup .app-shell.is-research-mode > .turn-pane,
.app-mockup .app-shell.is-research-mode > .browser-overlay {
  display: none;
}

@keyframes mock-research-spin {
  to {
    transform: rotate(360deg);
  }
}

/* --- research workspace & editorial stream feed --- */
.app-mockup .research-workspace {
  grid-row: 2;
  grid-column: 1 / -1;
  display: none;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  color: var(--text-body-soft);
  background: var(--research-workspace-bg);
  --research-meta-font-size: calc(13px + var(--font-ui-size-offset));
}

.app-mockup .app-shell.is-research-mode > .research-workspace {
  display: flex;
  flex-direction: column;
}

.app-mockup .research-feed-scroll {
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  /* Matches .research-document-scroll's inline padding and content box, so a
     question keeps its left edge when the visitor opens its page. */
  padding: 0 clamp(24px, 5vw, 72px);
  overflow: hidden auto;
  /* Let scrolling continue onto the landing page at either edge. */
  overscroll-behavior: auto;
  scrollbar-width: thin;
}

.app-mockup .research-feed-scroll[hidden] {
  display: none;
}

/* The shared spine: the page's 640px answer column and 240px rail. */
.app-mockup .research-feed-column {
  display: grid;
  grid-template-columns: minmax(0, 640px) 240px;
  grid-template-rows: auto 1fr;
  grid-template-areas:
    "composer rail"
    "stream rail";
  column-gap: 48px;
  width: min(100%, 928px);
  margin: 0 auto;
  padding: 32px 0 64px;
}

.app-mockup .research-feed-composer-wrap {
  grid-area: composer;
  min-width: 0;
  margin-bottom: 28px;
}

.app-mockup .command-launcher.new-research-launcher {
  position: relative;
  width: 100%;
  border: 1px solid var(--control-border);
  border-radius: 14px;
  background: var(--panel-bg);
  box-shadow: inset 0 1px 0 var(--surface-highlight);
  overflow: hidden;
}

.app-mockup .new-research-composer {
  position: relative;
  display: flex;
  flex-direction: column;
}

.app-mockup .command-launcher-input,
.app-mockup textarea.command-launcher-input {
  display: block;
  width: 100%;
  min-height: 98px;
  max-height: 170px;
  margin: 0;
  padding: 14px 16px 46px 16px;
  border: 0;
  background: transparent;
  color: var(--placeholder-color);
  font-family: var(--font-ui);
  font-size: var(--fs-input);
  line-height: 1.5;
  resize: none;
}

.app-mockup textarea.command-launcher-input {
  color: var(--text-strong);
  outline: none;
  cursor: text;
}

.app-mockup textarea.command-launcher-input::placeholder {
  color: var(--placeholder-color);
  opacity: 1;
}

.app-mockup .command-launcher-overlay {
  position: absolute;
  right: 10px;
  bottom: 10px;
  left: 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  pointer-events: none;
  user-select: none;
}

.app-mockup .command-launcher-overlay-group,
.app-mockup .command-launcher-controls {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  pointer-events: auto;
}

.app-mockup .launcher-select-trigger {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 7px;
  border-radius: var(--radius-lg);
  color: var(--text-secondary);
  font-size: calc(12.5px + var(--font-ui-size-offset));
}

.app-mockup .launcher-select-trigger svg {
  color: var(--text-subtle);
}

.app-mockup .command-launcher-send.new-research-send {
  display: inline-flex;
  align-items: center;
  gap: 7px;
  min-height: var(--control-h-md);
  padding: 0 13px;
  border: 1px solid var(--control-border);
  border-radius: 999px;
  background: var(--control-bg);
  color: var(--accent-color);
  font-size: var(--fs-base);
  font-weight: 600;
  white-space: nowrap;
}

/* The rail holds filters, Activity, and pins, and sticks beside the stream. */
.app-mockup .research-feed-rail {
  grid-area: rail;
  position: sticky;
  top: 32px;
  display: flex;
  flex-direction: column;
  gap: 26px;
  align-self: start;
  min-width: 0;
}

.app-mockup .research-feed-stream {
  grid-area: stream;
  min-width: 0;
}

.app-mockup .research-feed-toolbar {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: 8px;
}

.app-mockup .research-feed-filters {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.app-mockup .research-feed-filter-pill {
  display: inline-flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  height: 28px;
  padding: 0 8px;
  border: 0;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  background: transparent;
  font-size: calc(14px + var(--font-ui-size-offset));
  font-weight: 500;
  cursor: pointer;
  transition:
    background-color var(--transition-fast),
    color var(--transition-fast);
}

.app-mockup .research-feed-filter-pill:hover {
  color: var(--text-interactive);
  background: var(--surface-fill-subtle);
}

.app-mockup .research-feed-filter-pill.is-active {
  color: var(--text-strong);
  background: var(--surface-fill-medium);
}

.app-mockup .research-feed-filter-count {
  color: var(--text-subtle);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
}

.app-mockup .research-feed-filter-pill.is-active .research-feed-filter-count {
  color: var(--text-secondary);
}

.app-mockup .research-feed-pins[hidden] {
  display: none;
}

.app-mockup .research-feed-rail-heading {
  margin: 0 0 6px;
  padding: 0 8px;
  color: var(--text-subtle);
  font-size: calc(14px + var(--font-ui-size-offset));
  font-weight: 400;
}

.app-mockup .research-feed-pins ul {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin: 0;
  padding: 0;
  list-style: none;
}

.app-mockup .research-feed-pin {
  display: -webkit-box;
  width: 100%;
  padding: 5px 8px;
  overflow: hidden;
  border: 0;
  border-radius: var(--radius-sm);
  color: var(--text-body-soft);
  background: transparent;
  font: inherit;
  font-size: calc(14px + var(--font-ui-size-offset));
  line-height: 1.35;
  text-align: left;
  cursor: pointer;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.app-mockup .research-feed-pin:hover {
  color: var(--text-interactive);
  background: var(--surface-fill-subtle);
}

.app-mockup .research-feed-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

/* Each item previews the top of its page in the page's type: the 15.25px
   question, two lines of the 15px answer, and the 14px meta line. */
.app-mockup .research-feed-item {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 22px 0;
  cursor: pointer;
}

.app-mockup .research-feed-item[hidden] {
  display: none;
}

.app-mockup .research-feed-item + .research-feed-item::before {
  content: "";
  position: absolute;
  top: -1px;
  right: 0;
  left: 0;
  height: 1px;
  background: var(--surface-border-faint);
}

.app-mockup .research-feed-item:focus-visible {
  outline: 2px solid var(--focus-ring);
  outline-offset: 6px;
}

.app-mockup .research-feed-item.is-archived {
  opacity: 0.78;
}

/* Status markers hang in the left gutter beside the question's first line. */
.app-mockup .research-feed-item-status {
  position: absolute;
  top: 22px;
  right: calc(100% + 8px);
  display: flex;
  height: calc((15.25px + var(--font-ui-size-offset)) * 1.4);
  align-items: center;
  gap: 4px;
}

.app-mockup .research-feed-item-status:empty {
  display: none;
}

.app-mockup .research-feed-status-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  flex: none;
}

.app-mockup .research-feed-status-dot.is-unseen {
  background: var(--status-info-fg);
}

/* The item menu sits in the gap between stream and rail. */
.app-mockup .research-feed-item-actions {
  position: absolute;
  top: 22px;
  right: -36px;
  display: inline-flex;
}

.app-mockup .research-feed-action-btn {
  display: inline-flex;
  width: 24px;
  height: 24px;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: 6px;
  color: var(--text-subtle);
  background: transparent;
}

.app-mockup .research-feed-action-btn:hover {
  color: var(--text-interactive);
  background: var(--surface-fill-hover);
}

.app-mockup .research-feed-question {
  margin: 0;
  color: var(--text-strong);
  font-size: calc(15.25px + var(--font-ui-size-offset));
  font-weight: 560;
  line-height: 1.4;
  letter-spacing: -0.012em;
  overflow-wrap: anywhere;
}

.app-mockup .research-feed-item .research-feed-preview {
  display: -webkit-box;
  margin: 0;
  overflow: hidden;
  color: var(--text-tertiary);
  font-size: calc(15px + var(--font-ui-size-offset));
  line-height: 1.5;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.app-mockup .research-feed-item-meta {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  color: var(--text-subtle);
  font-size: calc(14px + var(--font-ui-size-offset));
  line-height: 1.3;
}

.app-mockup .research-feed-workspace-tag {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.app-mockup .research-feed-time {
  flex: none;
}

/* Agent mark and model name, leading the meta line in the feed and on pages. */
.app-mockup .research-model-label {
  display: inline-flex;
  min-width: 0;
  align-items: center;
  gap: 5px;
  color: var(--text-muted);
  font-weight: 500;
}

.app-mockup .research-model-icon {
  flex: none;
}

.app-mockup .research-model-kind-icon {
  color: var(--text-activity);
  flex: none;
}

.app-mockup .research-feed-empty {
  padding: 44px 24px;
  border: 1px dashed var(--surface-border-default);
  border-radius: 12px;
  color: var(--text-subtle);
  font-size: var(--fs-base);
  text-align: center;
}

.app-mockup .research-feed-empty[hidden] {
  display: none;
}

/* --- research document --- */
.app-mockup .research-document {
  position: relative;
  display: grid;
  grid-template-rows: minmax(0, 1fr);
  grid-template-columns: minmax(0, 1fr);
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.app-mockup .research-document[hidden] {
  display: none;
}

/* Page navigation and actions. The app portals both into the titlebar. */
.app-mockup .app-titlebar-research-slot {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.app-mockup .app-titlebar-research-slot[hidden] {
  display: none;
}

.app-mockup .app-titlebar-research-slot.is-left {
  /* A zero basis keeps the breadcrumb from squeezing the folder switcher. */
  flex: 1 1 0;
  font-size: var(--fs-sm);
}

.app-mockup .app-titlebar-research-slot .research-breadcrumb-root {
  flex: none;
}

/* Browser-style back/forward, left of the breadcrumb. Link styling rather than
   button chrome, so they read as quiet affordances beside the path. */
.app-mockup .research-history-nav {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 2px;
}

.app-mockup .research-history-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: 0;
  min-height: 24px;
  padding: 0 3px;
  border: 0;
  color: var(--text-tertiary);
  background: transparent;
}

.app-mockup .research-history-button.is-disabled,
.app-mockup .research-history-button:disabled {
  color: var(--text-dim);
  cursor: default;
}

.app-mockup .research-breadcrumb {
  display: flex;
  min-width: 0;
  flex: 1;
  align-items: center;
  overflow: hidden;
  white-space: nowrap;
}

.app-mockup .research-breadcrumb > span {
  display: inline-flex;
  min-width: 0;
  align-items: center;
}

.app-mockup .research-breadcrumb .control-button {
  display: block;
  min-width: 0;
  height: 24px;
  min-height: 24px;
  padding: 0 3px;
  overflow: hidden;
  border: 0;
  line-height: 24px;
  appearance: none;
  -webkit-appearance: none;
  color: var(--text-tertiary);
  text-overflow: ellipsis;
  white-space: nowrap;
  background: transparent;
}

.app-mockup .research-breadcrumb-separator {
  margin: 0 5px;
  color: var(--text-dim);
}

.app-mockup .research-document-followup-count {
  flex: 0 0 auto;
  margin-right: 4px;
  color: var(--text-subtle);
  font-size: var(--fs-sm);
  line-height: 1.3;
  white-space: nowrap;
}

.app-mockup .research-trace-toggle {
  display: inline-flex;
  flex: none;
  width: 26px;
  height: 26px;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--radius-md);
  color: var(--text-subtle);
  background: transparent;
}

.app-mockup .research-trace-toggle[hidden] {
  display: none;
}

.app-mockup .research-trace-toggle.is-active {
  color: var(--accent-color);
  background: var(--accent-soft);
}

.app-mockup .research-document-scroll {
  width: 100%;
  min-height: 0;
  padding: 32px clamp(24px, 5vw, 72px) 40px;
  /* Vertical only: wide content scrolls inside its own container, so this one
     never scrolls sideways legitimately. */
  overflow: hidden auto;
  overscroll-behavior: auto;
}

.app-mockup .research-document-scroll[hidden] {
  display: none;
}

.app-mockup .research-document-content {
  /* 640 answer + 48 gap + 240 rail, centered: the shared spine. */
  width: min(100%, 928px);
  min-width: 0;
  margin: 0 auto;
  --research-content-column-gap: 48px;
}

/* The question, kept visually distinct from the answer below it. */
.app-mockup .research-prompt {
  width: fit-content;
  max-width: min(100%, 640px);
  margin: 0 0 26px -14px;
  padding: 10px 14px;
  border-radius: 10px;
  background: var(--content-card-bg);
}

.app-mockup .research-prompt > * {
  max-width: 100%;
}

/* The first question serves as the page title and matches the feed headline. */
.app-mockup .research-prompt.is-title {
  width: auto;
  margin: 0 0 12px;
  padding: 0;
  border-radius: 0;
  background: none;
}

.app-mockup .research-prompt.is-title .turn-markdown {
  color: var(--text-strong);
  font-size: calc(15.25px + var(--font-ui-size-offset));
  font-weight: 560;
  line-height: 1.4;
  letter-spacing: -0.012em;
}

.app-mockup .research-prompt .turn-markdown {
  color: #f0f2ef;
  font-size: 14.5px;
  line-height: 1.5;
}

/* The passage a targeted follow-up was asked about, above its question. */
.app-mockup .research-prompt-quote {
  margin: 0 0 8px;
  padding-left: 10px;
  border-left: 3px solid var(--accent-color);
  color: #a6aea9;
  font-size: 13.5px;
  font-style: italic;
  line-height: 1.45;
}

/* The answer column is capped at 640px with the follow-up rail beside it. Both
   caps are spelled literally in the app because the Tauri webview has dropped
   var() substitution here; they stay literal so the two stay in step. */
.app-mockup .research-response-grid {
  position: relative;
  display: grid;
  grid-template-columns: minmax(0, 640px) 240px;
  align-items: start;
  gap: var(--research-content-column-gap);
  min-width: 0;
  max-width: 100%;
}

.app-mockup .research-response {
  min-width: 0;
  max-width: 640px;
}

.app-mockup .research-response-content-root {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 9px;
  line-height: 1.62;
  overflow-wrap: anywhere;
}

.app-mockup .research-response-item,
.app-mockup .research-response-message {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 7px;
  min-width: 0;
}

.app-mockup .research-response-content-root .turn-markdown {
  display: grid;
  gap: 12px;
  font-size: calc(15px + var(--font-ui-size-offset));
  /* In the app, .research-response-message overrides the root's 1.62 with 1.5. */
  line-height: 1.5;
}

.app-mockup .research-response-content-root ul {
  display: grid;
  gap: 5px;
  margin: 0;
  padding-left: 20px;
}

/* The app paints saved highlights and follow-up anchors with the Custom
   Highlight API, which needs live ranges. The replica marks the runs in the
   markup instead and uses the same two gold washes: an anchored passage sits a
   step stronger than a plain highlight, so the passage that owns a margin card
   reads as distinct from an ordinary one. */
.app-mockup .mock-research-mark.is-saved {
  background: rgba(216, 196, 95, 0.14);
}

.app-mockup .mock-research-mark.is-anchor {
  background: rgba(216, 196, 95, 0.17);
}

/* The meta line under an answer lists model, folder, time, words, and duration. */
.app-mockup .research-answer-meta {
  display: flex;
  min-height: 24px;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px 10px;
  margin-top: 20px;
  color: var(--text-subtle);
  font-size: calc(14px + var(--font-ui-size-offset));
  line-height: 1.3;
}

.app-mockup .research-answer-menu-trigger {
  display: inline-flex;
  min-width: 22px;
  min-height: 22px;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 0;
  border-radius: 5px;
  color: #7d8782;
  background: transparent;
}

/* Terminal and cancel controls for a run that is still streaming. */
.app-mockup .research-segment-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-left: auto;
}

.app-mockup .research-answer-meta .research-segment-action {
  min-height: 0;
  padding: 1px 8px;
  font-size: calc(var(--research-meta-font-size) - 1px);
}

/* The follow-up rail stays in the document's flow beside the answer, and is the
   positioning context for anchored cards. */
.app-mockup .research-followups {
  position: relative;
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 16px;
  margin-top: 2px;
  padding-right: 2px;
}

.app-mockup .research-followup-cards {
  display: flex;
  flex-direction: column;
  gap: 20px;
}

.app-mockup .research-followup-card {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  min-height: 0;
  padding: 0;
  border: 0;
  border-radius: 0;
  text-align: left;
  background: transparent;
}

/* A targeted follow-up sits beside the passage it was asked about. The app
   resolves that offset from the live range; the replica ships the settled
   position, because it does no layout of its own. */
.app-mockup .research-followup-card.is-anchored {
  position: absolute;
  z-index: 1;
  right: 2px;
  left: 0;
  padding: 9px 11px;
  border: 1px solid var(--surface-border-subtle);
  border-radius: 10px;
  background: var(--content-card-bg);
}

/* An answer that settled while the reader was elsewhere, still unopened. */
.app-mockup .research-followup-unread {
  position: absolute;
  top: 3px;
  right: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent-color);
}

.app-mockup .research-followup-card.is-anchored .research-followup-unread {
  top: 11px;
  right: 11px;
}

.app-mockup .research-followup-card > strong,
.app-mockup .research-followup-card .research-followup-preview,
.app-mockup .research-followup-card small {
  display: block;
  width: 100%;
  overflow-wrap: anywhere;
}

.app-mockup .research-followup-card > strong {
  display: -webkit-box;
  overflow: hidden;
  color: #e6e9e5;
  font-size: var(--research-meta-font-size);
  font-weight: 400;
  line-height: 1.42;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 6;
}

/* Dimmer than the question above it, so a card keeps two clear tiers rather
   than two lines at nearly the same tone. */
.app-mockup .research-followup-card .research-followup-preview {
  display: -webkit-box;
  margin-top: 4px;
  overflow: hidden;
  color: #767e79;
  font-size: var(--research-meta-font-size);
  line-height: 1.42;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.app-mockup .research-followup-card small {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  margin-top: 8px;
  color: #767e79;
}

.app-mockup .research-followup-status-spinner {
  flex: none;
  animation: mock-research-spin 0.9s linear infinite;
}

/* The thread composer is the conversation's next turn, so it sits at the end
   of the thread in the answer column rather than in the rail. */
.app-mockup .research-thread-composer-row {
  margin-top: 30px;
}

.app-mockup .research-thread-composer-cell {
  min-width: 0;
  max-width: 640px;
}

.app-mockup .research-followup-composer {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin: 0 0 8px;
  font-size: var(--research-meta-font-size);
}

.app-mockup .research-followup-composer.is-thread {
  position: relative;
  padding: 10px 12px;
  border: 1px solid var(--surface-border-default);
  border-radius: 10px;
  background: var(--content-card-bg);
}

.app-mockup .research-followup-send-group {
  display: inline-flex;
  align-items: center;
  gap: 0;
}

.app-mockup .research-followup-send-group .research-followup-send {
  border-top-right-radius: 0;
  border-bottom-right-radius: 0;
}

/* Scoped past the group-wide .control-button sizing rule below, which sets
   the Send button's padding for the whole submit row. */
.app-mockup
  .research-followup-composer
  .native-input-submit-actions
  .control-button.research-followup-mode-trigger {
  flex: 0 0 auto;
  min-width: 20px;
  margin-left: -1px;
  padding: 0 3px;
  border-top-left-radius: 0;
  border-bottom-left-radius: 0;
}

.app-mockup .research-followup-mode-trigger svg {
  opacity: 0.82;
}

.app-mockup .research-followup-composer .mock-textarea {
  min-height: 96px;
  font-size: calc(var(--research-meta-font-size) + 0.5px);
}

.app-mockup .research-answer-copy {
  display: inline-flex;
  align-items: center;
  padding: 2px 0;
  border: 0;
  color: var(--text-subtle);
  background: transparent;
}

.app-mockup .research-followup-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.app-mockup .research-followup-hint-row {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  align-items: center;
  gap: 10px;
}

.app-mockup .research-followup-composer small {
  color: #737c77;
  font-size: 11.5px;
  line-height: 1.35;
}

.app-mockup .research-followup-footer .native-input-submit-actions {
  flex: 0 0 auto;
  margin-left: auto;
}

.app-mockup .research-followup-composer .native-input-submit-actions .control-button {
  min-height: 26px;
  padding: 2px 8px 0;
  font-size: calc(var(--research-meta-font-size) - 0.5px);
}

/* The research row and journal entry menus, both action-only. */
.app-mockup .research-sidebar-menu {
  width: min(200px, calc(100% - 16px));
  padding: 4px;
  user-select: none;
}

.app-mockup .journal-entry-menu {
  width: min(180px, calc(100% - 16px));
  padding: 4px;
  user-select: none;
}

.app-mockup [data-mock-research-menu][hidden],
.app-mockup [data-mock-journal-menu][hidden] {
  display: none;
}

/* --- journal (journal.css) ---
   A research-surface page holding a narrow, left-aligned feed. Note and link
   cards borrow the question card's recipe; a tweet entry drops the padding so
   the tweet card IS the entry — a feed of tweets, not tweets framed inside
   content items. */
.app-mockup .journal-scroll {
  padding: 28px clamp(20px, 4vw, 48px) 48px;
}

.app-mockup .journal-column {
  display: flex;
  flex-direction: column;
  gap: 14px;
  width: min(100%, 380px);
}

.app-mockup .journal-composer {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.app-mockup .journal-composer-input {
  width: 100%;
  min-height: 54px;
  padding: 9px 12px;
  border: 1px solid var(--surface-border-default);
  border-radius: 10px;
  color: var(--placeholder-color);
  font-size: calc(13.5px + var(--font-ui-size-offset));
  line-height: 1.45;
  background: var(--content-card-bg);
  resize: none;
}

.app-mockup .journal-feed {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.app-mockup .recent-activity-day-label {
  margin: 0 0 1px;
  color: var(--text-subtle);
  font-size: calc(11px + var(--font-ui-size-offset));
  font-weight: 650;
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.app-mockup .recent-activity-unit {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.app-mockup .activity-metadata {
  display: flex;
  min-width: 0;
  align-items: baseline;
  justify-content: space-between;
  gap: 8px;
  padding: 0 3px;
  color: var(--text-subtle);
  font-size: calc(11.5px + var(--font-ui-size-offset));
  line-height: 1.35;
}

.app-mockup .activity-metadata-summary {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.app-mockup .activity-metadata time {
  flex: none;
  white-space: nowrap;
}

.app-mockup .recent-query-card {
  position: relative;
}

.app-mockup .recent-query-open {
  display: block;
  padding: 10px 56px 10px 14px;
  border-radius: 10px;
  background: var(--content-card-bg);
  font-size: calc(14px + var(--font-ui-size-offset));
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.app-mockup .recent-query-actions {
  position: absolute;
  top: 6px;
  right: 6px;
  display: flex;
  gap: 2px;
  padding: 2px;
  border-radius: 6px;
  background: var(--content-card-bg);
  opacity: 0;
}

.app-mockup .recent-query-card:hover .recent-query-actions {
  opacity: 1;
}

.app-mockup .recent-query-action {
  display: grid;
  width: 22px;
  height: 22px;
  place-items: center;
  padding: 0;
  border-radius: 5px;
  color: var(--text-subtle);
  background: transparent;
}

.app-mockup .recent-query-action:hover {
  color: var(--text-interactive);
  background: var(--surface-fill-hover);
}

/* The same surface as the question bubble. */
.app-mockup .journal-entry {
  position: relative;
  padding: 10px 14px;
  border-radius: 10px;
  background: var(--content-card-bg);
}

.app-mockup .journal-entry.is-tweet {
  padding: 12px 14px;
}

.app-mockup .journal-entry.has-open-menu {
  outline: 1px solid var(--surface-border-default);
}

.app-mockup .journal-entry-menu-trigger {
  position: absolute;
  top: 5px;
  right: 5px;
  display: grid;
  width: 20px;
  height: 20px;
  min-height: 0;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 5px;
  color: var(--text-subtle);
  background: var(--content-card-bg);
  opacity: 0;
  transition: opacity var(--transition-fast);
}

/* The undo bar for the last removal sits between the composer and the feed, so
   it never covers the entry that would replace it. It ships closed: nothing
   has been deleted until someone deletes something. */
.app-mockup .journal-undo {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 8px 6px 12px;
  border: 1px dashed var(--surface-border-default);
  border-radius: 10px;
  color: var(--text-subtle);
  font-size: 12.5px;
}

.app-mockup .journal-undo[hidden] {
  display: none;
}

.app-mockup .journal-undo-label {
  flex: 1;
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.app-mockup .journal-undo-restore {
  gap: 5px;
  min-height: 0;
  padding: 3px 8px;
  border: 1px solid var(--surface-border-default);
  border-radius: 6px;
  color: inherit;
  background: transparent;
  font-size: 12px;
}

.app-mockup .journal-undo-dismiss {
  display: grid;
  width: 20px;
  height: 20px;
  min-height: 0;
  place-items: center;
  padding: 0;
  border: 0;
  border-radius: 5px;
  color: var(--text-subtle);
  background: transparent;
}

.app-mockup .journal-note-text {
  margin: 0;
  font-size: 14px;
  line-height: 1.5;
  overflow-wrap: anywhere;
}

.app-mockup .journal-link-url {
  color: var(--accent-color);
  font-size: 13.5px;
  overflow-wrap: anywhere;
}

/* --- the tweet card: an X embed with no chrome of its own --- */
/* — Tweet card: a timeline post, not an embed. Avatar in its own column,
     one-line header (name · handle · age), everything else in the content
     column beside it. — */

.app-mockup .journal-tweet {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  column-gap: 10px;
}

.app-mockup .journal-tweet-avatar-link {
  display: block;
  line-height: 0;
}

.app-mockup .journal-tweet-main {
  min-width: 0;
}

.app-mockup .journal-tweet-head {
  display: flex;
  align-items: baseline;
  gap: 4px;
  min-width: 0;
  margin-bottom: 2px;
  /* Clear the entry's hover menu trigger in the card's top-right corner. */
  padding-right: 22px;
}

.app-mockup .journal-tweet-who {
  display: flex;
  align-items: baseline;
  gap: 4px;
  min-width: 0;
  color: inherit;
  text-decoration: none;
}

.app-mockup .journal-tweet-avatar {
  flex: none;
  border-radius: 50%;
  user-select: none;
  object-fit: cover;
}

.app-mockup .journal-tweet-avatar-fallback {
  display: grid;
  place-items: center;
  color: #fff;
  font-size: 15px;
  font-weight: 700;
}

.app-mockup .journal-tweet-quote-head .journal-tweet-avatar-fallback {
  font-size: 9px;
}

.app-mockup .journal-tweet-author {
  /* The display name gives way first: a truncated name still reads, while a
     truncated handle stops identifying anyone. */
  flex: 0 8 auto;
  min-width: 3ch;
  font-size: 14px;
  font-weight: 700;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.app-mockup .journal-tweet-who:hover .journal-tweet-author {
  text-decoration: underline;
}

.app-mockup .journal-tweet-verified {
  flex: none;
  width: 15px;
  height: 15px;
  align-self: center;
  color: #1d9bf0;
}

.app-mockup .journal-tweet-handle {
  flex: 0 1 auto;
  color: var(--text-subtle);
  font-size: 13.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.journal-tweet-dot,
.app-mockup .journal-tweet-age {
  flex: none;
  color: var(--text-subtle);
  font-size: 13.5px;
  text-decoration: none;
}

.app-mockup .journal-tweet-age:hover {
  text-decoration: underline;
}

.app-mockup .journal-tweet-reply {
  margin: 0 0 3px;
  color: var(--text-subtle);
  font-size: 13px;
}

.app-mockup .journal-tweet-reply span {
  color: var(--accent-color);
}

.app-mockup .journal-tweet-text {
  margin: 0;
  font-size: 14px;
  line-height: 1.4;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.app-mockup .journal-tweet-text.is-quote {
  font-size: 13.5px;
}

.app-mockup .journal-tweet-text a {
  color: var(--accent-color);
  text-decoration: none;
}

.app-mockup .journal-tweet-text a:hover {
  text-decoration: underline;
}

/* The timeline's own affordance for a post that runs past its preview. */
.app-mockup .journal-tweet-more {
  display: inline-block;
  margin-top: 2px;
  color: var(--accent-color);
  font-size: 13.5px;
  text-decoration: none;
}

.app-mockup a.journal-tweet-more:hover {
  text-decoration: underline;
}

/* Link preview: a bordered card under the text. The large variant stacks its
   image over the copy; the small one sets a square thumbnail beside it. */
.app-mockup .journal-tweet-card {
  display: flex;
  flex-direction: row;
  margin-top: 8px;
  border: 1px solid var(--surface-border-default);
  border-radius: 12px;
  color: inherit;
  text-decoration: none;
  overflow: hidden;
}

.app-mockup .journal-tweet-card.is-large {
  flex-direction: column;
}

.app-mockup .journal-tweet-card:hover {
  background: var(--surface-fill-hover);
}

.app-mockup .journal-tweet-card-media {
  flex: none;
  display: block;
  width: 84px;
  align-self: stretch;
  border-right: 1px solid var(--surface-border-default);
  background: var(--surface-fill-hover);
}

.app-mockup .journal-tweet-card.is-large .journal-tweet-card-media {
  width: auto;
  aspect-ratio: 1.91 / 1;
  border-right: 0;
  border-bottom: 1px solid var(--surface-border-default);
}

.app-mockup .journal-tweet-card-media img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.app-mockup .journal-tweet-card-copy {
  display: flex;
  flex-direction: column;
  gap: 1px;
  min-width: 0;
  padding: 8px 11px;
}

.app-mockup .journal-tweet-card-domain {
  color: var(--text-subtle);
  font-size: 12.5px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.journal-tweet-card-title,
.app-mockup .journal-tweet-card-desc {
  display: -webkit-box;
  overflow: hidden;
  font-size: 13.5px;
  line-height: 1.35;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.app-mockup .journal-tweet-card-desc {
  color: var(--text-subtle);
  font-size: 13px;
}

/* Captured engagement, rendered as metadata: no hover, no target, nothing
   here reaches X. */
.app-mockup .journal-tweet-stats {
  display: flex;
  gap: 18px;
  margin-top: 8px;
  color: var(--text-subtle);
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
}

.app-mockup .journal-tweet-stat {
  display: inline-flex;
  align-items: center;
  gap: 5px;
}

.app-mockup .journal-tweet-stat svg {
  width: 14px;
  height: 14px;
}

.app-mockup .journal-tweet-media {
  display: grid;
  gap: 4px;
  margin-top: 8px;
}

.app-mockup .journal-tweet-media-item {
  display: block;
  min-width: 0;
}

.app-mockup .journal-tweet-media img {
  display: block;
  width: 100%;
  max-height: 340px;
  border: 1px solid var(--surface-border-subtle);
  border-radius: 10px;
  color: transparent;
  background: var(--surface-fill-hover);
  object-fit: cover;
}

.app-mockup .journal-tweet-quote {
  margin-top: 8px;
  padding: 8px 10px;
  border: 1px solid var(--surface-border-default);
  border-radius: 12px;
  transition: background-color var(--transition-fast);
}

.app-mockup .journal-tweet-quote-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  margin-bottom: 3px;
}

.app-mockup .journal-tweet-quote-head .journal-tweet-author {
  font-size: calc(13px + var(--font-ui-size-offset));
}

.app-mockup .journal-tweet-quote-head .journal-tweet-handle {
  font-size: calc(12.5px + var(--font-ui-size-offset));
}

/* ------------------------------------------------------------------ */
/* Enhanced-only affordances. Hover and focus states are scoped to
   .is-interactive so the static replica never advertises a control that
   would not respond. */
.app-mockup.is-interactive .mock-live {
  cursor: pointer;
}

/* Expanding groups can overflow the list, so it becomes a scroll surface — with
   the app's thin scrollbar, and without trapping the page's wheel at the ends. */
.app-mockup.is-interactive .pane-list {
  overflow-y: auto;
  overscroll-behavior: auto;
  scrollbar-width: thin;
}

.app-mockup.is-interactive .pane-group-header:hover .pane-group-name {
  color: var(--text-interactive);
}

/* Hovering a group row brightens its chevron rather than materialising a button
   under it: the row is the target, so a second box appearing inside it reads as
   a control the pointer is not actually on. */
.app-mockup.is-interactive .pane-group-header:hover .pane-group-collapse-button {
  color: var(--control-fg-muted);
}

.app-mockup.is-interactive .pane-group-collapse-button:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--accent-shadow);
}

/* Every bordered control shares the one hover step. */
.app-mockup.is-interactive .sidebar-actions .control-button:hover,
.app-mockup.is-interactive .native-input-submit-actions button:hover:not(:disabled),
.app-mockup.is-interactive .queued-turn-actions > button:hover {
  border-color: var(--hover-border);
  background: var(--hover-bg);
  color: var(--hover-fg);
}

/* Interactive titlebar, feed, and page affordances. */
.app-mockup.is-interactive button.app-titlebar-icon-link:hover,
.app-mockup.is-interactive button.research-trace-toggle:hover {
  color: var(--text-interactive);
  background: var(--sidebar-switcher-hover-bg);
}

.app-mockup.is-interactive button.research-trace-toggle.is-active:hover {
  color: var(--accent-color);
  background: var(--accent-soft);
}

.app-mockup.is-interactive .app-titlebar-search-clear:hover {
  color: var(--text-interactive);
  background: var(--surface-fill-hover);
}

.app-mockup.is-interactive .command-launcher.new-research-launcher:focus-within {
  border-color: var(--control-border-hover);
}

.app-mockup.is-interactive button.command-launcher-send.new-research-send:hover {
  background: var(--control-bg-hover);
  border-color: var(--control-border-hover-accent);
}

.app-mockup.is-interactive .sidebar-mode-toggle > button:hover:not(.is-selected) {
  color: var(--text-body-soft);
  background: var(--sidebar-switcher-hover-bg);
}

.app-mockup.is-interactive .research-history-button:not(.is-disabled):not(:disabled):hover,
.app-mockup.is-interactive .research-breadcrumb button.control-button:hover {
  color: var(--text-interactive);
}

.app-mockup.is-interactive .research-followup-card:hover > strong {
  color: var(--text-heading);
}

.app-mockup.is-interactive .research-followup-card.is-anchored:hover,
.app-mockup.is-interactive .research-followup-card.is-anchored:focus-visible {
  z-index: 4;
  border-color: var(--surface-border-overlay-strong);
}

.app-mockup.is-interactive .journal-entry:hover .journal-entry-menu-trigger,
.app-mockup.is-interactive .journal-entry:focus-within .journal-entry-menu-trigger,
.app-mockup.is-interactive .journal-entry.has-open-menu .journal-entry-menu-trigger {
  opacity: 1;
}

.app-mockup.is-interactive .journal-entry-menu-trigger:hover,
.app-mockup.is-interactive .journal-undo-dismiss:hover,
.app-mockup.is-interactive .journal-undo-restore:hover {
  color: var(--text-interactive);
  background: var(--surface-fill-hover);
}

.app-mockup.is-interactive .menu-item:hover:not(:disabled) {
  border-color: transparent;
  background: var(--popover-item-hover-bg);
  color: var(--text-primary);
}

.app-mockup.is-interactive .pane-context-actions button:hover:not(:disabled),
.app-mockup.is-interactive .pane-context-actions button:focus-visible:not(:disabled),
.app-mockup.is-interactive .group-context-actions button:hover:not(:disabled),
.app-mockup.is-interactive .group-context-actions button:focus-visible:not(:disabled) {
  border-color: transparent;
  background: var(--surface-fill-hover);
  color: var(--text-max);
  outline: none;
  box-shadow: none;
}

.app-mockup.is-interactive .pane-context-actions .context-menu-danger:hover:not(:disabled) span,
.app-mockup.is-interactive
  .pane-context-actions
  .context-menu-danger:focus-visible:not(:disabled)
  span,
.app-mockup.is-interactive
  .group-context-actions
  .context-menu-danger:hover:not(:disabled)
  span,
.app-mockup.is-interactive
  .group-context-actions
  .context-menu-danger:focus-visible:not(:disabled)
  span,
.app-mockup.is-interactive .pane-context-actions .context-menu-danger:hover:not(:disabled) svg,
.app-mockup.is-interactive
  .pane-context-actions
  .context-menu-danger:focus-visible:not(:disabled)
  svg,
.app-mockup.is-interactive
  .group-context-actions
  .context-menu-danger:hover:not(:disabled)
  svg,
.app-mockup.is-interactive
  .group-context-actions
  .context-menu-danger:focus-visible:not(:disabled)
  svg {
  color: var(--danger-fg-strong);
}

.app-mockup.is-interactive .turn-pane-header-button:hover {
  border-color: var(--hover-border);
  background: var(--hover-chrome-bg);
  color: var(--hover-chrome-fg);
}

/* Only a promoted field: a ghost composer that stays a span keeps the
   placeholder tone the static replica renders it in. */
.app-mockup.is-interactive textarea.mock-textarea {
  min-height: 40px;
  max-height: 120px;
  overflow-y: auto;
  resize: none;
  font-family: inherit;
  line-height: 1.45;
  color: var(--text-strong);
  cursor: text;
}

/* The journal's field opens two rows tall, as the app's does. */
.app-mockup.is-interactive textarea.journal-composer-input {
  min-height: 54px;
  max-height: 140px;
}

.app-mockup.is-interactive textarea.mock-textarea::placeholder {
  color: var(--placeholder-color);
  opacity: 1;
}

.app-mockup.is-interactive textarea.mock-textarea:focus,
.app-mockup.is-interactive button:focus-visible {
  border-color: var(--focus-ring, #6cae9d);
  outline: none;
  box-shadow: inset 0 0 0 1px var(--focus-ring, #6cae9d);
}

/* ------------------------------------------------------------------ */
/* The sizing frame also hosts the visually hidden live region used by the
   progressive-enhancement script. */
.app-mockup-frame {
  position: relative;
  /* The replica sizes itself against its container, not the viewport, so it
     lays out correctly wherever it is embedded — the hero column, a narrower
     document, a side panel. */
  container-type: inline-size;
  container-name: mockup;
}

/* Queue and replay state is announced, not printed. */
.mock-demo-status {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

@media (prefers-reduced-motion: reduce) {
  .app-mockup .is-revealed {
    animation: none;
  }
}

/* --- responsive ---
   The replica narrows the way the real window does — panes shrink toward their
   minimums first, and only then does the terminal drop out. The sidebar and its
   window chrome stay to the last step, so the replica never degrades into
   something that reads like a chat app rather than a desktop terminal.

   Thresholds are the replica's own width, not the page's. */
@container mockup (max-width: 68rem) {
  .app-mockup .app-shell {
    --turn-pane-width: 380px;
    height: 640px;
  }
}

@container mockup (max-width: 60rem) {
  .app-mockup .app-shell {
    --sidebar-width: 250px;
    --turn-pane-width: 340px;
    height: 600px;
  }
}

/* The answer column and the follow-up rail stop fitting side by side well
   before the terminal does: below this the rail drops under the answer, and an
   anchored card — with nothing left to sit beside — rejoins the flow. */
@container mockup (max-width: 60rem) {
  .app-mockup .research-response-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  /* The feed folds its rail at the same width as the page. Filters become a
     row above the stream, and the Pinned list hides. */
  .app-mockup .research-feed-column {
    grid-template-columns: minmax(0, 640px);
    grid-template-rows: none;
    grid-template-areas:
      "composer"
      "rail"
      "stream";
  }

  .app-mockup .research-feed-rail {
    position: static;
    margin-bottom: 24px;
  }

  .app-mockup .research-feed-toolbar {
    flex-direction: row;
    align-items: center;
    justify-content: space-between;
  }

  .app-mockup .research-feed-filters {
    flex-direction: row;
    flex-wrap: wrap;
    gap: 4px;
  }

  .app-mockup .research-feed-filter-pill {
    height: 26px;
    padding: 0 10px;
  }

  .app-mockup .research-feed-filter-count,
  .app-mockup .research-feed-pins {
    display: none;
  }

  .app-mockup .research-feed-item-actions {
    right: 0;
  }

  .app-mockup .research-feed-question-row {
    padding-right: 34px;
  }

  .app-mockup .research-followups {
    margin-top: 24px;
  }

  .app-mockup .research-followup-card.is-anchored {
    position: static;
  }
}

@container mockup (max-width: 56rem) {
  .app-mockup .app-shell {
    --sidebar-width: 240px;
    /* The app clamps the turn pane at 300px; so does the replica. */
    --turn-pane-width: 300px;
    height: 560px;
  }
}

/* Below this the terminal would be thinner than a usable pane, so it drops
   rather than becoming a sliver of clipped text. */
@container mockup (max-width: 50rem) {
  .app-mockup .app-shell:not(.is-research-mode) {
    grid-template-columns: var(--sidebar-width) minmax(0, 1fr);
  }

  .app-mockup .app-shell {
    height: 520px;
  }

  .app-mockup .mock-terminal {
    display: none;
  }

  /* With the terminal gone there is nothing behind the transcript to reveal, so
     hiding it would leave an empty window. The state is still handled rather
     than merely blocked, in case the window is narrowed while collapsed. */
  .app-mockup [data-mock-action="hide-right"] {
    display: none;
  }

  .app-mockup .app-shell.is-right-collapsed:not(.is-research-mode) {
    grid-template-columns: minmax(0, 1fr) 0px;
  }

  /* The overlay normally floats over the terminal; with the terminal gone it
     takes the window instead, which is the app's full-width browser mode —
     rather than squeezing into a sliver between the two remaining panes. */
  .app-mockup .browser-overlay {
    right: 20px;
    left: 20px;
  }
}

@container mockup (max-width: 36rem) {
  /* Preserve the address and close action when previewing local HTML on phones. */
  .app-mockup .browser-overlay-history-controls {
    display: none;
  }

  .app-mockup .browser-overlay-nav {
    padding: 0 6px;
    gap: 4px;
  }

  /* The session id is the header's most useful text; drop the secondary
     controls before letting it truncate to nothing. */
  .app-mockup .turn-pane-header-controls > .turn-pane-header-button:not([data-mock-action="expand-transcript"]):not(.artifact-tray-toggle),
  .app-mockup .turn-pane-header-controls > .notification-journal {
    display: none;
  }

  .app-mockup .app-titlebar-search {
    display: none;
  }
}

@container mockup (max-width: 30rem) {
  .app-mockup .app-shell {
    --sidebar-width: 152px;
    height: 460px;
  }

  /* .sidebar.is-narrow in the app: no room for both icon and label. */
  .app-mockup .sidebar-actions .control-button:not(.sidebar-settings-button) .lucide {
    display: none;
  }

  .app-mockup .sidebar-mode-toggle.is-titlebar > span,
  .app-mockup .sidebar-mode-toggle.is-titlebar > button {
    min-width: 0;
    padding: 0 8px;
  }

  .app-mockup .sidebar-mode-toggle.is-titlebar > span > span:not(.research-inline-spinner),
  .app-mockup .sidebar-mode-toggle.is-titlebar > button > span:not(.research-inline-spinner) {
    display: none;
  }
}

@media (prefers-reduced-motion: reduce) {
  .app-mockup .pane-tab-dot,
  .app-mockup .turn-thinking-dot,
  .app-mockup .mock-terminal-cursor,
  .app-mockup .research-inline-spinner,
  .app-mockup .research-followup-status-spinner {
    animation: none;
  }
}

/* ------------------------------------------------------------------ */
/* Feature mini-mockups (MiniMockups.tsx). Four frozen app surfaces below
   the full window replica, each captioned like a feature card. The stages
   share .app-mockup's tokens but carry no behavior: every control inside is
   a span, and the whole stage is aria-hidden behind its caption. */
.mini-mockups {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 16px;
  margin-top: 48px;
}

.mini-mockup {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.mini-mockup-stage {
  position: relative;
  height: 264px;
  margin-bottom: 8px;
  overflow: hidden;
  border: 1px solid rgba(255, 255, 255, 0.09);
  border-radius: 10px;
  background: var(--workspace-bg);
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: var(--fs-base);
  line-height: 1.45;
  user-select: none;
}

.mini-mockup-stage-inner {
  position: relative;
  width: 100%;
  height: 100%;
}

/* Modules whose content runs past the fold fade out instead of stopping at a
   hard line — the way a cropped screenshot reads. */
.mini-mockup-stage.has-fade::after {
  content: "";
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  height: 30px;
  background: linear-gradient(to bottom, transparent, var(--workspace-bg));
  pointer-events: none;
}

@media (prefers-color-scheme: light) {
  .mini-mockup-stage {
    border-color: rgba(0, 0, 0, 0.16);
  }
}

.mini-mockup-label {
  color: var(--fg);
  font-size: 16px;
  font-weight: 400;
  line-height: 22px;
  margin: 0 14px;
}

.mini-mockup-sub {
  color: var(--muted);
  font-size: 14px;
  line-height: 19px;
  text-wrap: pretty;
  margin: 0 14px 10px;
}

@media (max-width: 64rem) {
  .mini-mockups {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
}

@media (max-width: 40rem) {
  .mini-mockups {
    grid-template-columns: 1fr;
  }
}

/* --- Worktrees: the tab context menu, "Open worktree" under the pointer --- */
.mini-mockup .pane-context-menu {
  position: absolute;
  inset: 12px 12px auto;
  border: 0.5px solid var(--control-border);
  border-radius: var(--radius-lg);
  background: var(--context-menu-bg);
  box-shadow: var(--context-menu-shadow);
  padding: 4px;
  user-select: none;
}

.mini-mockup .pane-context-actions {
  display: grid;
  gap: 1px;
}

.mini-mockup .context-menu-item {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  min-height: 28px;
  padding: 5px 8px;
  border-radius: 5px;
  color: var(--text-body-soft);
  font-size: inherit;
  line-height: 1.2;
}

.mini-mockup .context-menu-item.context-menu-has-shortcut {
  grid-template-columns: 16px minmax(0, 1fr) auto;
}

.mini-mockup .context-menu-item > svg {
  justify-self: center;
}

.mini-mockup .context-menu-item > span {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* The pointer's row, frozen the way the app paints a hover. */
.mini-mockup .context-menu-item.is-selected {
  background: rgba(255, 255, 255, 0.09);
  color: #ffffff;
}

.mini-mockup .context-menu-shortcut {
  min-width: 0;
  justify-self: end;
  color: var(--text-muted);
  font: inherit;
  font-size: 10.5px;
  white-space: nowrap;
}

.mini-mockup .context-menu-divider {
  height: 1px;
  margin: 4px 6px;
  background: var(--surface-border-default);
}

/* --- Artifacts: the tray floating over the workspace --- */
.mini-mockup .artifact-tray {
  position: absolute;
  top: 12px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  width: 208px;
  max-width: calc(100% - 20px);
  flex-direction: column;
  border: 1px solid var(--control-border);
  border-radius: 10px;
  background: var(--right-pane-bg);
  box-shadow: 0 14px 38px rgb(0 0 0 / 38%);
}

.mini-mockup .artifact-tray-titlebar {
  display: flex;
  height: 26px;
  flex: 0 0 26px;
  align-items: center;
  gap: 6px;
  padding: 0 9px;
  border-bottom: 1px solid var(--surface-divider);
  border-radius: 9px 9px 0 0;
  background: var(--chrome-header-bg);
}

.mini-mockup .artifact-tray-clip,
.mini-mockup .artifact-tray-label {
  color: var(--accent-color);
}

.mini-mockup .artifact-tray-label {
  flex: 1;
  font-size: 10px;
  font-weight: 750;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.mini-mockup .artifact-tray-chrome-button {
  display: inline-flex;
  width: 16px;
  height: 16px;
  align-items: center;
  justify-content: center;
  color: var(--text-faint);
}

.mini-mockup .artifact-tray-body {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 3px;
}

.mini-mockup .artifact-tray-row {
  display: flex;
  align-items: center;
  gap: 7px;
  min-height: 26px;
  padding: 3px 6px;
  border-radius: var(--radius-md);
}

.mini-mockup .artifact-tray-thumb {
  display: flex;
  flex: none;
  width: 18px;
  height: 18px;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  border: 1px solid var(--surface-divider);
  border-radius: 4px;
  background: var(--popover-bg);
  color: var(--text-muted);
}

.mini-mockup .artifact-tray-thumb img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.mini-mockup .artifact-tray-name {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-primary);
  font-size: 12px;
}

.mini-mockup .artifact-tray-meta {
  flex: none;
  color: var(--text-faint);
  font-size: 10px;
}

/* --- Slash commands: the composer's typeahead over the message input --- */
.mini-mockup .mini-composer {
  position: absolute;
  right: 12px;
  bottom: 12px;
  left: 12px;
}

.mini-mockup .mini-queued-turn-stack {
  display: grid;
  gap: 4px;
  margin-bottom: 6px;
}

.mini-mockup .mini-queued-turn {
  display: -webkit-box;
  overflow: hidden;
  padding: 5px 7px;
  border: 1px solid var(--queued-turn-border);
  border-radius: var(--radius-md);
  background: var(--content-inset-bg);
  color: var(--text-body-soft);
  font-size: 11px;
  line-height: 1.25;
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
}

.mini-mockup .composer-slash-popover {
  position: absolute;
  right: 0;
  bottom: 44px;
  z-index: 2;
  box-sizing: border-box;
  width: 100%;
  padding: 4px;
  overflow: hidden;
  border: 0.5px solid var(--control-border);
  border-radius: var(--radius-lg);
  background: var(--popover-bg);
  box-shadow: var(--popover-shadow);
}

.mini-mockup .composer-slash-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.mini-mockup .composer-slash-option {
  display: grid;
  grid-template-columns: auto minmax(76px, 132px) minmax(0, 1fr);
  gap: 8px;
  align-items: center;
  min-height: 30px;
  padding: 4px 8px;
  border-radius: var(--radius-md);
  color: var(--text-primary);
  font-family: var(--font-ui);
  font-size: var(--fs-base);
}

.mini-mockup .composer-slash-summary {
  min-width: 0;
  overflow: hidden;
  color: var(--control-fg-muted);
  font-size: calc(var(--fs-base) - 1px);
  white-space: nowrap;
  text-overflow: ellipsis;
}

.mini-mockup .composer-slash-option.is-selected {
  background: var(--control-bg-hover);
}

.mini-mockup .composer-slash-icon {
  display: grid;
  place-items: center;
  color: var(--text-muted);
}

.mini-mockup .composer-slash-token {
  color: var(--accent-color);
  font-family: var(--font-ui);
  font-size: var(--fs-base);
  font-weight: 500;
  white-space: nowrap;
}

.mini-mockup .mini-composer-field {
  display: flex;
  align-items: center;
  min-height: 38px;
  padding: 8px 10px;
  /* The focused composer's accent edge, as the app draws it. */
  border: 1px solid var(--control-border-hover-accent);
  border-radius: 10px;
  background: var(--field-bg);
}

.mini-mockup .mini-composer-text {
  color: var(--text-strong);
  font-family: var(--font-ui);
  font-size: calc(var(--fs-base) + 1px);
}

.mini-mockup .mini-composer-caret {
  width: 1px;
  height: 14px;
  margin-left: 1px;
  background: var(--accent-color);
}

@media (prefers-reduced-motion: no-preference) {
  .mini-mockup .mini-composer-caret {
    animation: mini-caret-blink 1.1s steps(1) infinite;
  }
}

@keyframes mini-caret-blink {
  50% {
    opacity: 0;
  }
}

/* --- Keep working: a transcript scrolled back to its earliest turns --- */
.mini-mockup .mini-scrollback {
  position: absolute;
  inset: 0;
  padding: 12px;
}

.mini-mockup .mini-scrollback-thread {
  height: 100%;
  /* The top of the thread has scrolled past the fold. */
  mask-image: linear-gradient(to bottom, transparent 0, black 30px);
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, black 30px);
}

.mini-mockup .turn-card {
  border: 1px solid var(--surface-border-strong);
  border-radius: var(--radius-md);
  background: var(--content-card-bg);
  padding: 7px 8px;
}

.mini-mockup .turn-card.role-user {
  margin: 0 0 8px;
}

.mini-mockup .turn-card.role-assistant {
  border: 0;
  border-radius: 0;
  background: transparent;
  padding: 0 2px 8px;
}

.mini-mockup .turn-card header {
  margin-bottom: 3px;
  color: var(--accent-color);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
}

.mini-mockup .turn-text {
  color: var(--text-strong);
  font-size: 12px;
  line-height: 1.45;
  overflow-wrap: anywhere;
}

.mini-mockup .activity-group-block {
  padding: 2px 2px 8px;
}

.mini-mockup .activity-group-label {
  color: var(--text-activity);
  font-size: 11.5px;
}

.mini-mockup .turn-jump-to-latest {
  position: absolute;
  bottom: 14px;
  left: 50%;
  z-index: 3;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 4px 11px 4px 8px;
  border: 1px solid var(--surface-border-strong);
  border-radius: 999px;
  background: color-mix(in srgb, var(--popover-bg) 90%, transparent);
  color: var(--text-body-soft);
  font-size: var(--fs-xs);
  line-height: 1;
  transform: translateX(-50%);
  opacity: 0;
  visibility: hidden;
}

.mini-mockup .turn-jump-to-latest.is-visible {
  opacity: 1;
  visibility: visible;
}

/* The scrollbar thumb rides high: thousands of messages sit below the fold. */
.mini-mockup .mini-scrollback-thumb {
  position: absolute;
  top: 16px;
  right: 4px;
  width: 3px;
  height: 58px;
  border-radius: 2px;
  background: rgba(255, 255, 255, 0.16);
}
`;
