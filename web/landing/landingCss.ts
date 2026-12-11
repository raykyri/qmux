// Styles for the marketing page shell: centered stage layout matching Patch's
// site rhythm, with Valley Sans typography and light/dark tokens. The app
// replica brings its own stylesheet (mockupCss.ts) and does not inherit from here.
export const LANDING_CSS = `
/* Valley Sans (100-900 variable), JetBrains Mono, and DM Sans webfonts, bundled
   under the SIL OFL 1.1 (licenses in site/fonts/). DM Sans and JetBrains Mono are
   the desktop app's UI and code faces; the replica needs them to read as the app. */
@font-face {
  font-family: "Valley Sans";
  src: url("/fonts/ValleySans-Variable.woff2") format("woff2");
  font-style: normal;
  font-weight: 100 900;
  font-display: swap;
}
@font-face {
  font-family: "JetBrains Mono";
  src: url("/fonts/JetBrainsMono-Regular.woff2") format("woff2");
  font-style: normal;
  font-weight: 400;
  font-display: swap;
}
@font-face {
  font-family: "DM Sans";
  src: url("/fonts/DMSans-Variable-Latin.woff2") format("woff2");
  font-style: normal;
  font-weight: 100 1000;
  font-display: swap;
}

:root {
  color-scheme: light dark;
  --bg: #fcfcfc;
  --fg: #2e2e2e;
  --muted: #737373;
  --surface: #f3f3f3;
  --surface-strong: #e8e8e8;
  --line: #2e2e2e;
  --focus: #2e2e2e;
  --gutter: 2.5rem;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131313;
    --fg: #e6e6e6;
    --muted: #b3b3b3;
    --surface: #1a1a1a;
    --surface-strong: #292929;
    --line: #e6e6e6;
    --focus: #e6e6e6;
  }
}

* {
  box-sizing: border-box;
}

html {
  scroll-behavior: smooth;
}

body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--fg);
  font-family: "Valley Sans", system-ui, -apple-system, BlinkMacSystemFont, "Helvetica Neue", Arial, sans-serif;
  font-size: 18px;
  line-height: 1.4;
  -webkit-font-smoothing: antialiased;
  text-rendering: optimizeLegibility;
}

a {
  color: inherit;
}

a:focus-visible,
summary:focus-visible {
  outline: 2px solid var(--focus);
  outline-offset: 3px;
}

.skip-link {
  position: absolute;
  left: -9999px;
  top: 0;
  padding: 0.5rem 0.75rem;
  background: var(--bg);
  color: var(--fg);
  font-size: 15px;
  text-decoration: none;
}

.skip-link:focus {
  left: 1.5rem;
  z-index: 10;
  outline: 2px solid var(--focus);
  outline-offset: 2px;
}

p,
h1,
h2,
ul,
figure {
  margin: 0;
}

code {
  font-family: "JetBrains Mono", "SFMono-Regular", Consolas, monospace;
  font-size: 0.79em;
  line-height: 1;
  background: var(--surface-strong);
  padding: 0.12em 0.34em;
  border-radius: 3px;
}

/* Centered page stage */
.page-stage {
  display: flex;
  flex-direction: column;
  min-height: 100dvh;
  max-width: 1380px;
  margin: 0 auto;
  padding: 1.5rem 2.5rem 2.5rem;
  gap: 1.75rem;
}

/* Header */
.site-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
}

.brand {
  display: inline-flex;
  align-items: center;
  gap: 10px;
  text-decoration: none;
  font-size: 16px;
  font-weight: 500;
  letter-spacing: -0.015em;
}

.brand img {
  width: 32px;
  height: 32px;
  border-radius: 8px;
}

.site-nav {
  display: flex;
  align-items: center;
  gap: 1.5rem;
  font-size: 15px;
  line-height: 22px;
}

.site-nav a {
  text-decoration: none;
  border-bottom: 1px solid transparent;
  transition: border-color 120ms ease;
}

.site-nav a:hover {
  border-bottom-color: currentColor;
}

.site-nav .nav-external::after {
  content: " ↗";
}

.subtle-link {
  color: var(--muted);
  opacity: 0.65;
}

/* Main stage & Hero */
.main-stage,
.hero-stage {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
}

.hero-stage {
  gap: 1.75rem;
}

.hero-lead {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  gap: 0.85rem;
  flex-shrink: 0;
  padding-top: 0.25rem;
}

.hero-title {
  font-size: clamp(2.125rem, 3.3vw, 2.75rem);
  line-height: 1.05;
  font-weight: 400;
  letter-spacing: -0.035em;
  text-wrap: balance;
  max-width: 24ch;
}

.hero-title-visual {
  display: flex;
  flex-direction: column;
  align-items: center;
}

.hero-title-prefix {
  display: block;
}

.hero-title-rotator {
  display: inline-grid;
  justify-items: center;
  width: max-content;
  max-width: 100%;
  color: var(--muted);
  opacity: 0.6;
  vertical-align: top;
}

.hero-title-phrase {
  grid-area: 1 / 1;
  opacity: 0;
  animation: hero-title-phrase-cycle 21s infinite;
  animation-timing-function: ease-in-out;
}

.hero-title-phrase:nth-child(2) {
  animation-delay: 3s;
}

.hero-title-phrase:nth-child(3) {
  animation-delay: 6s;
}

.hero-title-phrase:nth-child(4) {
  animation-delay: 9s;
}

.hero-title-phrase:nth-child(5) {
  animation-delay: 12s;
}

.hero-title-phrase:nth-child(6) {
  animation-delay: 15s;
}

.hero-title-phrase:nth-child(7) {
  animation-delay: 18s;
}

@keyframes hero-title-phrase-cycle {
  0% {
    opacity: 0;
    transform: translateY(0.12em);
  }

  1.429%,
  10.952% {
    opacity: 1;
    transform: translateY(0);
  }

  15.714%,
  100% {
    opacity: 0;
    transform: translateY(-0.22em);
  }
}

.intro-copy {
  display: flex;
  flex-direction: column;
  gap: 0.4rem;
  font-size: 17px;
  line-height: 1.45;
  color: var(--muted);
  max-width: 44rem;
  text-wrap: balance;
}

.hero-actions {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 0.75rem;
  margin-top: 0.15rem;
}

.cta-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 16px;
  border-radius: 999px;
  background: var(--fg);
  color: var(--bg);
  text-decoration: none;
  font-size: 14.5px;
  font-weight: 500;
  letter-spacing: -0.01em;
  transition: opacity 120ms ease;
}

.cta-pill:hover {
  opacity: 0.88;
}

.cta-ghost {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
  border-radius: 999px;
  border: 1px solid color-mix(in srgb, var(--fg) 16%, transparent);
  color: var(--fg);
  text-decoration: none;
  font-size: 14.5px;
  transition: background 120ms ease, border-color 120ms ease;
}

.cta-ghost:hover {
  background: var(--surface);
  border-color: color-mix(in srgb, var(--fg) 28%, transparent);
}

.hero-agents {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: center;
  gap: 0.75rem;
  list-style: none;
  padding: 0;
  margin-top: 0.25rem;
  color: var(--muted);
}

.hero-agents li {
  position: relative;
  display: flex;
  line-height: 0;
}

.hero-agents li::after {
  content: attr(data-label);
  position: absolute;
  left: 50%;
  bottom: calc(100% + 0.38rem);
  transform: translateX(-50%);
  padding: 0.18rem 0.42rem;
  background: var(--fg);
  color: var(--bg);
  font-size: 13px;
  line-height: 18px;
  letter-spacing: -0.01em;
  white-space: nowrap;
  opacity: 0;
  pointer-events: none;
}

.hero-agents li:hover::after,
.hero-agents li:focus-visible::after {
  opacity: 1;
}

.hero-agents svg {
  display: block;
}

.hero-agents li[data-label="fx"] svg {
  transform: translate(-2px, 1px);
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}

/* Product showcase */
.product-shot {
  display: flex;
  flex-direction: column;
  margin: 0;
}

.product-thesis,
.research-product-heading {
  max-width: 820px;
  font-weight: 400;
  font-size: clamp(1.5rem, 2.35vw, 2rem);
  line-height: 1.15;
  letter-spacing: -0.025em;
  text-align: center;
  text-wrap: balance;
}

.product-thesis {
  margin: 56px auto 0;
}

.product-thesis-description {
  max-width: 44rem;
  margin: 10px auto 0;
  color: var(--muted);
  font-size: 17px;
  line-height: 1.45;
  text-align: center;
  text-wrap: balance;
}

.research-product-intro {
  margin-top: 56px;
}

.research-product-heading {
  margin: 0 auto;
}

.research-product-shot {
  margin-top: 36px;
}

/* Workflow notes */
.workflow-notes {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--gutter);
  margin: 1.5rem 0 0.5rem;
}

.workflow-notes h2 {
  margin-bottom: 0.5rem;
  font-size: 1.15rem;
  line-height: 1.25;
  font-weight: 500;
  letter-spacing: -0.015em;
}

.workflow-notes p {
  color: var(--muted);
  font-size: 16px;
  line-height: 1.5;
}

/* Footer */
.site-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 0.75rem 1.5rem;
  margin-top: 1.5rem;
  padding-top: 1.25rem;
  border-top: 1px solid var(--surface-strong);
  font-size: 15px;
  line-height: 22px;
}

.footer-links {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem 1.75rem;
}

.text-link {
  display: inline-flex;
  align-items: center;
  gap: 0.28rem;
  width: fit-content;
  text-decoration: none;
  border-bottom: 1px solid transparent;
  transition: border-color 120ms ease, color 120ms ease;
  font-size: 15px;
  line-height: 22px;
}

.text-link::after {
  content: "→";
  display: inline-block;
  transition: transform 150ms ease;
}

.text-link.secondary::after {
  content: "↗";
}

.footer-links .text-link {
  color: var(--muted);
}

.footer-links .text-link:hover {
  color: var(--fg);
  border-bottom-color: currentColor;
}

.copyright {
  color: var(--muted);
  opacity: 0.65;
}

@media (max-width: 52rem) {
  .page-stage {
    padding: 1.25rem 1.25rem 2rem;
  }

  .workflow-notes {
    grid-template-columns: 1fr;
    gap: 1.5rem;
  }
}

@media (max-width: 40rem) {
  :root {
    --gutter: 1.25rem;
  }

  .site-nav {
    gap: 1rem;
  }
}

@media (prefers-reduced-motion: reduce) {
  html {
    scroll-behavior: auto;
  }

  .text-link::after,
  .cta-pill,
  .cta-ghost,
  .site-nav a {
    transition: none;
  }

  .hero-title-phrase {
    animation: none;
  }

  .hero-title-phrase:first-child {
    opacity: 1;
    transform: none;
  }
}
`;
