// The marketing page at "/". Server-rendered from these components rather than
// hand-maintained HTML, so the page and the app replica it embeds share one
// component tree and one build.
import { renderToStaticMarkup } from "react-dom/server";
import AppMockup, { RESEARCH_MOCKUP_FEATURES } from "./AppMockup";
import FeatureMiniMockups from "./MiniMockups";
import { HeroAgents } from "./agentIcons";
import { GITHUB_URL, RELEASES_URL, SITE_DESCRIPTION, SITE_TITLE } from "./content";
import { DEFAULT_SESSION_ID } from "./mockupData";
import { LANDING_CSS } from "./landingCss";
import { MOCKUP_CSS } from "./mockupCss";

const HERO_TITLE_PHRASES = [
  "long-running agents",
  "live artifacts",
  "vertical tabs",
  "worktrees",
  "reading the transcript",
  "architecture diagrams",
  "multiplexing work",
];

function SiteHeader() {
  return (
    <header className="site-header">
      <a className="brand" href="/" aria-label="qmux home">
        <img src="/logo.png" alt="" width={32} height={32} decoding="async" />
        <span>qmux</span>
      </a>
      <nav className="site-nav" aria-label="Main navigation">
        <a className="nav-external" href={GITHUB_URL}>
          GitHub
        </a>
        <span className="subtle-link">MIT License</span>
      </nav>
    </header>
  );
}

function Hero() {
  return (
    <section className="hero-stage" aria-labelledby="hero-title">
      <div className="hero-lead">
        <h1 className="hero-title" id="hero-title">
          <span className="hero-title-visual" aria-hidden="true">
            <span className="hero-title-prefix">All-in-one terminal for </span>
            <span className="hero-title-rotator">
              {HERO_TITLE_PHRASES.map((phrase) => (
                <span className="hero-title-phrase" key={phrase}>
                  {phrase}
                </span>
              ))}
            </span>
          </span>
          <span className="visually-hidden">All-in-one terminal for long-running agents</span>
        </h1>
        <div className="intro-copy">
          <p>
            A multi-tab coding agent terminal that renders transcripts in full
            detail, so you can use CLIs like desktop agents.
          </p>
        </div>
        <div className="hero-actions">
          <a className="cta-pill" href={RELEASES_URL}>
            Download for macOS ↗
          </a>
          <a className="cta-ghost" href={GITHUB_URL}>
            Learn more on GitHub ↗
          </a>
        </div>
        <HeroAgents />
      </div>
      <figure className="product-shot">
        <AppMockup />
        <h2 className="product-thesis">Desktop conveniences for terminal agents.</h2>
        <p className="product-thesis-description">
          Queue the next task, branch into a worktree, and preview what your agent
          builds. Read earlier turns or jump to the latest response without digging
          through terminal output.
        </p>
        <FeatureMiniMockups />
        <div className="research-product-intro">
          <h2 className="research-product-heading">Research agents for CLI subscriptions.</h2>
          <p className="product-thesis-description">
            Switch to Agents to ask questions, branch into follow-ups, and keep track
            of long-running research projects. Uses your existing CLI subscriptions.
          </p>
        </div>
        {/* The second replica opens in research mode. It lists every terminal tab
            but ships only the default session's scrollback: the mode toggle here
            demonstrates the swap, not session switching. */}
        <div className="research-product-shot">
          <AppMockup
            features={RESEARCH_MOCKUP_FEATURES}
            initialSidebarMode="research"
            sessionIds={[DEFAULT_SESSION_ID]}
          />
        </div>
      </figure>
      <section className="workflow-notes" aria-label="More ways to work">
        <div>
          <h2>In-app artifact browser</h2>
          <p>
            Open HTML, Markdown, images, and local artifacts.
            Preview a local HTML file on its own, or choose View as site to simulate
            serving artifacts on a local server.
          </p>
        </div>
        <div>
          <h2>Cloud sessions</h2>
          <p>
            Connect an SSH workspace for shells, Claude Code, or Codex. Manage remote
            worktrees and reconnect to agents that keep running in tmux.
          </p>
        </div>
      </section>
    </section>
  );
}

function SiteFooter() {
  return (
    <footer className="site-footer">
      <div className="footer-links">
        <a className="text-link secondary" href={GITHUB_URL}>
          View on GitHub
        </a>
        <a className="text-link secondary" href={RELEASES_URL}>
          Download
        </a>
      </div>
      <span className="copyright">&copy; 2026 qmux</span>
    </footer>
  );
}

export function LandingPage() {
  return (
    <div className="page-stage">
      <SiteHeader />
      <main className="main-stage" id="main">
        <Hero />
      </main>
      <SiteFooter />
    </div>
  );
}

function LandingDocument({ origin }: { origin: string }) {
  // Scrapers resolve og:image/og:url against nothing, so they have to be
  // absolute; the origin comes from QMUX_PUBLIC_ORIGIN in production.
  const canonical = `${origin}/`;
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="theme-color" media="(prefers-color-scheme: light)" content="#fcfcfc" />
        <meta name="theme-color" media="(prefers-color-scheme: dark)" content="#131313" />
        <title>{SITE_TITLE}</title>
        <meta name="description" content={SITE_DESCRIPTION} />
        <link rel="canonical" href={canonical} />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="qmux" />
        <meta property="og:title" content={SITE_TITLE} />
        <meta property="og:description" content={SITE_DESCRIPTION} />
        <meta property="og:url" content={canonical} />
        <meta property="og:image" content={`${origin}/qmux.png`} />
        <meta name="twitter:card" content="summary_large_image" />
        <link rel="icon" type="image/png" href="/logo.png" />
        <link
          rel="preload"
          href="/fonts/ValleySans-Variable.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        <link
          rel="preload"
          href="/fonts/DMSans-Variable-Latin.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        {/* The replica's terminal is monospace from first paint; without the
            preload it reflows once the webfont lands. */}
        <link
          rel="preload"
          href="/fonts/JetBrainsMono-Regular.woff2"
          as="font"
          type="font/woff2"
          crossOrigin="anonymous"
        />
        <style>{`${LANDING_CSS}${MOCKUP_CSS}`}</style>
        {/* This small blocking bootstrap selects the replay's initial state
            before the mockup can paint. The deferred script takes ownership of
            that state; either script can fail without hiding the static mock. */}
        <script src="/mockup-boot.js" />
        {/* Progressive enhancement only: the replica is complete without it. */}
        <script src="/mockup.js" defer />
      </head>
      <body>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        <LandingPage />
      </body>
    </html>
  );
}

// The page is static apart from the origin, so it is rendered once and served
// from memory rather than re-running React for every request.
let cached: { origin: string; html: string } | null = null;

export function renderLandingPage(origin: string) {
  if (cached?.origin === origin) {
    return cached.html;
  }
  const html = `<!doctype html>${renderToStaticMarkup(<LandingDocument origin={origin} />)}`;
  cached = { origin, html };
  return html;
}
