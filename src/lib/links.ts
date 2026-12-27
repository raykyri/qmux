// Sentinel scheme used for absolute local file paths in transcript markdown.
// Agents often write `[preview](/Users/.../report.html)`; resolving that against
// a base URL would turn it into `https://qmux.invalid/Users/...` and send the
// human browser at a non-existent host (or worse, load a custom-protocol path
// that panics). Instead we keep the path as a qmux-file: URL that openLink
// recognizes and routes through the token-scoped file server.
export const QMUX_FILE_HREF_PREFIX = "qmux-file:";

function localFileHref(path: string, fragment = ""): string {
  return `${QMUX_FILE_HREF_PREFIX}${encodeURI(path).replace(/#/gu, "%23").replace(/\?/gu, "%3F")}${fragment}`;
}

// Transcript renderers and Ghostty commonly include display-only suffixes in a
// detected path: source positions (`/path/to/file.ts:36`, `:36:8`, or a Devin
// snippet range `:36-40`) and the sentence-ending period after a filename.
// Neither belongs to the filesystem path. Apply this only inside local-path
// parsing so URL ports and punctuation keep their original meaning.
function withoutTrailingPathDecoration(path: string): string {
  // A trailing "." or ".." component denotes a directory.
  if (/(?:^|\/)\.\.?$/u.test(path)) return path;
  return path.replace(/\.$/u, "").replace(/:\d+(?:[:-]\d+)?$/u, "");
}

const EXPLICIT_RELATIVE_PATH = /^(?:~|\.\.?)\//u;
const FILE_EXTENSION = /\.[A-Za-z0-9]{1,16}$/u;

export type TerminalLinkTarget =
  | { kind: "externalUrl"; url: string }
  | { kind: "localPath"; path: string };

/** Classify the raw target Ghostty reports for a Cmd-click. Explicit web and
 * mail links retain the terminal's external-browser behavior. Filesystem paths
 * are handed to the pane-scoped backend resolver, including relative paths
 * whose base must come from the pane's live cwd. Unknown URL schemes are
 * rejected rather than accidentally interpreted as filenames. */
export function terminalLinkTarget(value: unknown): TerminalLinkTarget | undefined {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    return undefined;
  }
  const localPath = absoluteLocalFilePath(value);
  if (localPath !== undefined) {
    return { kind: "localPath", path: localPath };
  }
  if (/[\u0000-\u001f\u007f]/u.test(value)) {
    return undefined;
  }
  const relativePath = withoutTrailingPathDecoration(value);
  if (relativePath !== value && /^[^/\\]+\.[A-Za-z0-9]{1,16}$/u.test(relativePath)) {
    return { kind: "localPath", path: relativePath };
  }
  try {
    const parsed = new URL(value);
    if (
      parsed.protocol === "http:" ||
      parsed.protocol === "https:" ||
      parsed.protocol === "mailto:"
    ) {
      return { kind: "externalUrl", url: parsed.href };
    }
    return undefined;
  } catch {
    // A target without a URL scheme is a relative filesystem path. The backend
    // resolves it against the clicked pane's cwd and confines the result to that
    // pane's preview roots.
  }
  return relativePath.length > 0 && !relativePath.startsWith("//")
    ? { kind: "localPath", path: relativePath }
    : undefined;
}

// Only let links through that the webview can safely open. Transcript markdown and
// terminal output can contain arbitrary agent/process text; a javascript:/file:/tauri:
// URL clicked inside the Tauri webview reaches a JS context with native IPC access.
// Anything that isn't http/https/mailto (or a recognized absolute local path) is
// rendered or treated as non-navigable text.
export function safeHref(href: unknown): string | undefined {
  if (typeof href !== "string") {
    return undefined;
  }
  // Diagram links are sanitized both when rendered and when activated. Decode
  // our sentinel before re-encoding so that pass is idempotent.
  if (href.startsWith(QMUX_FILE_HREF_PREFIX)) {
    const target = transcriptFileTarget(href);
    return target && absoluteLocalFilePath(`${QMUX_FILE_HREF_PREFIX}${target.path}`)
      ? localFileHref(target.path, target.fragment)
      : undefined;
  }
  const localPath = absoluteLocalFilePath(href);
  if (localPath) {
    return localFileHref(localPath, href.startsWith("file:") ? new URL(href).hash : "");
  }
  let url: URL;
  try {
    url = new URL(href, "https://qmux.invalid/");
  } catch {
    return undefined;
  }
  // The synthetic base adds a leading slash and collapses parent segments.
  // Never use its pathname as a filesystem path.
  if (url.hostname === "qmux.invalid") {
    return undefined;
  }
  // Return the resolved absolute URL, not the raw href: a protocol-relative
  // ("//host") href passes the protocol check once resolved against the base,
  // but handing the raw string downstream would let it resolve unpredictably.
  // Normalizing here means openLink always receives a fully qualified
  // http(s)/mailto URL (or a qmux-file: local path).
  return url.protocol === "http:" || url.protocol === "https:" || url.protocol === "mailto:"
    ? url.href
    : undefined;
}

/** File href parsing for pane-backed transcripts only. Keep the fragment out of
 * the remote filesystem request; it belongs to the rendered document URL. */
export function transcriptFileTarget(href: string): { path: string; fragment: string } | undefined {
  if (href !== href.trim() || /[\u0000-\u001f\u007f]/u.test(href)) return undefined;
  const hash = href.indexOf("#");
  const raw = hash < 0 ? href : href.slice(0, hash);
  const fragment = hash < 0 ? "" : href.slice(hash);
  const sentinel = raw.startsWith(QMUX_FILE_HREF_PREFIX);
  let decoded: string;
  try {
    decoded = decodeURIComponent(sentinel ? raw.slice(QMUX_FILE_HREF_PREFIX.length) : raw);
  } catch {
    return undefined;
  }
  if (/[\u0000-\u001f\u007f]/u.test(decoded)) return undefined;
  // file: decoding is already handled by absoluteLocalFilePath; don't decode twice.
  let path = raw.startsWith("file:") ? absoluteLocalFilePath(raw)
    : absoluteLocalFilePath(sentinel ? `${QMUX_FILE_HREF_PREFIX}${decoded}` : decoded);
  // Relative files also include downloads such as DMGs and archives. The
  // backend decides whether to preview the file or reveal it in Finder.
  const relative = withoutTrailingPathDecoration(decoded);
  if (!path && !/^[a-z][a-z0-9+.-]*:/iu.test(relative) &&
      !relative.startsWith("/") && !relative.includes("\\") &&
      !raw.includes("?") && (EXPLICIT_RELATIVE_PATH.test(relative) || FILE_EXTENSION.test(relative))) {
    path = relative;
  }
  return path ? { path, fragment } : undefined;
}

export function safeTranscriptHref(href: unknown): string | undefined {
  if (typeof href !== "string") return undefined;
  const target = transcriptFileTarget(href);
  if (!target) return safeHref(href);
  // Encode the path separately so literal #, %, and ? in filenames cannot turn
  // into document fragments or be decoded twice on activation.
  return localFileHref(target.path, target.fragment);
}

// Portable path characters plus `/`. Spaces, URL punctuation, backslashes,
// Windows drive letters, and percent-encoding are all excluded so inline code
// like `const x = 1` or `https://example.com/a.html` never becomes a file link.
const INLINE_CODE_FILE_CHARS_PATTERN = /^[A-Za-z0-9._/-]+$/u;
const INLINE_CODE_FILE_EXTENSION_PATTERN = /\.(html|md)$/iu;
// Directory segments: `.`, `..`, a portable name, or a hidden directory
// (single leading dot). Dots inside a name are rejected so `example.com/a.html`
// cannot pass as a relative path.
const INLINE_CODE_DIR_SEGMENT_PATTERN = /^(?:\.\.?|\.?[A-Za-z0-9_-]+)$/u;
const INLINE_CODE_FILE_SEGMENT_PATTERN = /^[A-Za-z0-9._-]+\.(html|md)$/iu;

/** Explicit paths may name folders or source files. Keep ambiguous prose
 * and bare filenames limited to the existing HTML and Markdown heuristics. */
export function inlineCodeFilePath(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    return undefined;
  }
  const path = withoutTrailingPathDecoration(value);
  const portable = path.startsWith("~/") ? path.slice(2) : path;
  if (!INLINE_CODE_FILE_CHARS_PATTERN.test(portable) || path.includes("//")) {
    return undefined;
  }
  if (EXPLICIT_RELATIVE_PATH.test(path) || (path.startsWith("/") && absoluteLocalFilePath(path))) {
    return path;
  }
  const names = path.split("/");
  const file = names.pop() ?? "";
  if (names[0] === "") names.shift();
  if (!names.every((dir) => INLINE_CODE_DIR_SEGMENT_PATTERN.test(dir))) {
    return undefined;
  }
  // A source position makes a relative reference like src/main.ts:42
  // unambiguous even when its extension isn't normally auto-linked.
  if (value.slice(path.length).startsWith(":") && FILE_EXTENSION.test(file)) {
    return path;
  }
  const extension = INLINE_CODE_FILE_EXTENSION_PATTERN.exec(file);
  if (!extension || !INLINE_CODE_FILE_SEGMENT_PATTERN.test(file)) {
    return undefined;
  }
  const stem = file.slice(0, file.length - extension[0].length);
  return /[A-Za-z0-9]/u.test(stem) ? path : undefined;
}

/** Local filesystem path from a markdown href, or undefined. Absolute paths
 *  are returned as-is; relative `qmux-file:` targets must already have passed
 *  `inlineCodeFilePath`. */
export function absoluteLocalFilePath(href: string): string | undefined {
  const trimmed = href.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.startsWith(QMUX_FILE_HREF_PREFIX)) {
    const path = trimmed.slice(QMUX_FILE_HREF_PREFIX.length);
    if (path.startsWith("/")) {
      return withoutTrailingPathDecoration(path);
    }
    // Relative qmux-file hrefs are only those minted from strict filename-like
    // inline code (e.g. `dev/mock.html`), never arbitrary relative destinations.
    return inlineCodeFilePath(path);
  }
  if (trimmed.startsWith("file:")) {
    try {
      const url = new URL(trimmed);
      // file:///abs/path → hostname empty; file://localhost/abs/path also ok.
      if (url.hostname !== "" && url.hostname !== "localhost") {
        return undefined;
      }
      // URL pathname is percent-decoded for file URLs on modern engines, but
      // decode explicitly so `%20` survives older resolvers.
      const path = decodeURIComponent(url.pathname);
      return path.startsWith("/") ? withoutTrailingPathDecoration(path) : undefined;
    } catch {
      return undefined;
    }
  }
  const pathWithoutPosition = withoutTrailingPathDecoration(trimmed);
  // Unix absolute path (not protocol-relative //host/...). Site-relative links
  // like `/docs/intro` are deliberately excluded: they lack a known filesystem
  // root prefix and would otherwise steal ordinary in-repo markdown links.
  if (pathWithoutPosition.startsWith("/") && !pathWithoutPosition.startsWith("//")) {
    if (
      /^\/(Users|home|tmp|var|private|opt|Volumes|mnt|root)\//.test(pathWithoutPosition) ||
      // Multi-segment absolute path ending in a file-looking last segment
      // (has an extension). Covers e.g. /workspace/out/report.html in containers.
      (/^\/[^/]+\/.+\.[A-Za-z0-9]{1,16}$/.test(pathWithoutPosition) &&
        !pathWithoutPosition.includes("?") &&
        !pathWithoutPosition.includes("#"))
    ) {
      return pathWithoutPosition;
    }
  }
  // Windows drive path.
  if (/^[A-Za-z]:[\\/]/.test(pathWithoutPosition)) {
    return pathWithoutPosition;
  }
  return undefined;
}

export function isQmuxFileHref(url: string): boolean {
  return url.startsWith(QMUX_FILE_HREF_PREFIX);
}

export function pathFromQmuxFileHref(url: string): string | undefined {
  if (!isQmuxFileHref(url)) {
    return undefined;
  }
  const path = url.slice(QMUX_FILE_HREF_PREFIX.length);
  return path.length > 0 ? withoutTrailingPathDecoration(path) : undefined;
}

/** Compare a local link to the open preview without decoding it a second time. */
export function resolveLocalLinkPath(path: string, cwd?: string | null, home?: string | null): string {
  if (path.startsWith("~/")) {
    if (!home) return path;
    cwd = home;
    path = path.slice(2);
  }
  if (path.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(path)) {
    return path;
  }
  if (!cwd) {
    return path;
  }
  // The decoded path may contain literal URL delimiters. This comparison
  // is only for toggling a preview; the backend resolves the actual file.
  const parts: string[] = [];
  for (const part of [cwd, path].join("/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") parts.pop();
    else parts.push(part);
  }
  return "/" + parts.join("/");
}

// Mirrors the file server's explicit browser-renderable MIME allowlist. This is
// only a UI hint for whether the context menu should offer an internal preview;
// the backend resolves the canonical path and makes the authoritative decision.
const INTERNAL_FILE_PREVIEW_EXTENSIONS = new Set([
  "avif",
  "csv",
  "css",
  "gif",
  "htm",
  "html",
  "ico",
  "jpeg",
  "jpg",
  "js",
  "json",
  "log",
  "markdown",
  "md",
  "mjs",
  "mp3",
  "mp4",
  "pdf",
  "png",
  "svg",
  "toml",
  "txt",
  "wav",
  "webm",
  "webp",
  "xml",
  "yaml",
  "yml",
]);

export function canPreviewLocalFilePath(path: string): boolean {
  const filename = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const extension = filename.includes(".") ? filename.split(".").pop()?.toLowerCase() : undefined;
  return extension !== undefined && INTERNAL_FILE_PREVIEW_EXTENSIONS.has(extension);
}

/**
 * A loopback HTML document that qmux can offer as an explicit browser preview.
 * Parse the URL instead of matching a prefix so lookalike hosts such as
 * `localhost.example.com` never receive the local-preview affordance.
 */
export function loopbackHtmlUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length === 0 || value !== value.trim()) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return undefined;
  }
  if (parsed.username || parsed.password) {
    return undefined;
  }
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    return undefined;
  }
  return /\.html$/iu.test(parsed.pathname) ? parsed.href : undefined;
}

// Normal http(s) links render through qmux's native browser.
// Token-bearing file previews are detected separately and rendered in an
// origin-confined native child. mailto and custom schemes remain OS-owned.
export function canRenderInInternalBrowser(url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.protocol === "http:" || parsed.protocol === "https:";
}

// Protected previews use a capability-specific localhost hostname. Legacy IP URLs
// remain recognized so they cannot accidentally become ordinary browser pages.
export function isFileServerUrl(url: string, fileServerPort: number | null): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:") {
    return false;
  }
  const token = parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
  const artifactHost = /^[0-9a-f]{32}\.localhost$/.test(parsed.hostname);
  if (parsed.username || parsed.password) return false;
  if (artifactHost) {
    // Bundle pages may navigate to root-relative paths without the token prefix.
    // This is only protective UI classification; the backend authorizes the host.
    if (/^[0-9a-f]{64}$/.test(token)) return parsed.hostname === `${token.slice(0, 32)}.localhost`;
    return true;
  }
  if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
    return false;
  }
  if (fileServerPort != null) {
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    if (port === fileServerPort) {
      return true;
    }
  }
  const firstSegment = parsed.pathname.replace(/^\/+/, "").split("/")[0] ?? "";
  return /^[0-9a-f]{64}$/.test(firstSegment);
}

/** Absolute filesystem path encoded in a token-bearing file-server URL. */
export function pathFromFileServerUrl(
  url: string,
  fileServerPort: number | null,
): string | undefined {
  if (!isFileServerUrl(url, fileServerPort)) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return undefined;
  }
  const afterRoot = parsed.pathname.replace(/^\/+/u, "");
  const slash = afterRoot.indexOf("/");
  if (!/^[0-9a-f]{64}$/.test(afterRoot.slice(0, slash))) return undefined;
  if (slash < 0) {
    return undefined;
  }
  const encodedPath = afterRoot.slice(slash);
  try {
    const path = decodeURIComponent(encodedPath);
    return path.startsWith("/") ? path : `/${path}`;
  } catch {
    return undefined;
  }
}
