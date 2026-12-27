//! Loopback static file server for the browser overlay.
//!
//! Binds `127.0.0.1:0` (ephemeral, loopback-only) at startup and serves files via
//! `http://<token-prefix>.localhost:<port>/<token>/<percent-encoded-abs-path>`. Because any local
//! process can reach a loopback port, a random `token` (not loopback alone) is what
//! gates access. Inert content uses a pane token restricted to that pane's roots;
//! executable content receives a token restricted to its exact source file or an
//! explicitly granted bundle directory. The server
//! canonicalizes every requested path, including the local temporary directories where
//! agents commonly write artifacts. A pane token cannot reach another pane's workspace,
//! an executable preview cannot navigate to or fetch arbitrary sibling files, and
//! `..`/symlinks cannot escape into other locations such as `~/.ssh/id_rsa`.
//!
//! Hand-rolled GET/HEAD + Range over `TcpListener` to keep the dependency posture of
//! the rest of the backend (cf. the hand-rolled base64 in events.rs). Each connection
//! serves one request then closes (`Connection: close`).

use crate::connection_limit::ConnectionLimiter;
use crate::state::AppState;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use sha2::{Digest, Sha256};
use std::collections::{HashSet, VecDeque};
use std::fs::{self, File};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::Duration;

const CONNECTION_READ_TIMEOUT: Duration = Duration::from_secs(15);
/// Cap on the bytes consumed for a request's start line + headers, so a client can't
/// stream an unbounded request head into memory within the read-timeout window.
/// Generous next to any real percent-encoded file path.
const MAX_REQUEST_HEAD_BYTES: u64 = 64 * 1024;
/// Cap on a single full-file (non-range) response so a giant file can't balloon
/// memory; browsers fetch large media via Range anyway.
const MAX_INLINE_BYTES: u64 = 64 * 1024 * 1024;
/// The Codex visualization contract caps fragments at 2 MB. Keeping that cap
/// here prevents a malformed directive from turning the wrapper render into an
/// unbounded allocation.
const MAX_CODEX_INLINE_VIS_BYTES: u64 = 2 * 1024 * 1024;
const HTML_PREVIEW_SCROLL_SCRIPT: &str = r#"(()=>{const opaque=c=>{if(!c||c==='transparent')return false;const slash=c.match(/\/\s*([0-9.]+)\s*\)$/);if(slash)return Number(slash[1])>0;const parts=c.match(/[\d.]+/g);return !!parts&&(parts.length<4||Number(parts[3])>0)};const postCanvas=()=>{const html=getComputedStyle(document.documentElement).backgroundColor;const body=document.body?getComputedStyle(document.body).backgroundColor:'';const color=opaque(html)?html:opaque(body)?body:'rgb(255, 255, 255)';parent.postMessage({type:'qmux-preview-canvas',color},'*')};const publish=()=>requestAnimationFrame(postCanvas);addEventListener('load',publish);matchMedia('(prefers-color-scheme: dark)').addEventListener('change',publish);publish();let f=0;addEventListener('scroll',()=>{cancelAnimationFrame(f);f=requestAnimationFrame(()=>parent.postMessage({type:'qmux-preview-scroll',x:scrollX,y:scrollY},'*'))},{passive:true});addEventListener('message',e=>{const d=e.data;if(d?.type!=='qmux-preview-scroll-restore'||!Number.isFinite(d.x)||!Number.isFinite(d.y))return;requestAnimationFrame(()=>requestAnimationFrame(()=>scrollTo(d.x,d.y)))})})();"#;
/// Cap on concurrent connection-handler threads. Each connection serves one
/// request then closes, so this bounds in-flight requests; 64 comfortably covers
/// a browser overlay fetching a page full of assets in parallel while keeping a
/// connection-spamming local process from exhausting threads/FDs. At the cap the
/// accept loop blocks and excess connections wait in the kernel listen backlog.
const MAX_CONCURRENT_CONNECTIONS: usize = 64;
/// Backoff after a failed accept, so persistent accept errors (e.g. EMFILE under
/// FD exhaustion) can't spin the accept loop hot.
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(100);
const DM_SANS_ROMAN_LATIN_PATH: &str = "/__qmux/fonts/DMSans-Variable-Latin.woff2";
const DM_SANS_ROMAN_LATIN_EXT_PATH: &str = "/__qmux/fonts/DMSans-Variable-LatinExt.woff2";
const DM_SANS_ITALIC_LATIN_PATH: &str = "/__qmux/fonts/DMSans-VariableItalic-Latin.woff2";
const DM_SANS_ITALIC_LATIN_EXT_PATH: &str = "/__qmux/fonts/DMSans-VariableItalic-LatinExt.woff2";
const DM_SANS_ROMAN_LATIN: &[u8] =
    include_bytes!("../../src/assets/fonts/DMSans-Variable-Latin.woff2");
const DM_SANS_ROMAN_LATIN_EXT: &[u8] =
    include_bytes!("../../src/assets/fonts/DMSans-Variable-LatinExt.woff2");
const DM_SANS_ITALIC_LATIN: &[u8] =
    include_bytes!("../../src/assets/fonts/DMSans-VariableItalic-Latin.woff2");
const DM_SANS_ITALIC_LATIN_EXT: &[u8] =
    include_bytes!("../../src/assets/fonts/DMSans-VariableItalic-LatinExt.woff2");
const VALLEY_SANS_ROMAN_PATH: &str = "/__qmux/fonts/ValleySans-Variable.woff2";
const VALLEY_SANS_ITALIC_PATH: &str = "/__qmux/fonts/ValleySans-VariableItalic.woff2";
const VALLEY_SANS_ROMAN: &[u8] = include_bytes!("../../src/assets/fonts/ValleySans-Variable.woff2");
const VALLEY_SANS_ITALIC: &[u8] =
    include_bytes!("../../src/assets/fonts/ValleySans-VariableItalic.woff2");
const LOCAL_BODY_FONT_PATH_PREFIX: &str = "/__qmux/local-body-fonts/";

struct LocalBodyFontResource {
    request_name: &'static str,
    file_names: &'static [&'static str],
    content_type: &'static str,
}

const LOCAL_BODY_FONT_RESOURCES: &[LocalBodyFontResource] = &[
    LocalBodyFontResource {
        request_name: "AnthropicSansText-Regular.otf",
        file_names: &[
            "AnthropicSans-Text-Regular-Static.otf",
            "AnthropicSansText-Regular.otf",
        ],
        content_type: "font/otf",
    },
    LocalBodyFontResource {
        request_name: "AnthropicSansText-Italic.otf",
        file_names: &[
            "AnthropicSans-Text-RegularItalic-Static.otf",
            "AnthropicSansText-RegularItalic.otf",
        ],
        content_type: "font/otf",
    },
    LocalBodyFontResource {
        request_name: "AnthropicSansText-Bold.otf",
        file_names: &[
            "AnthropicSans-Text-Bold-Static.otf",
            "AnthropicSansText-Bold.otf",
        ],
        content_type: "font/otf",
    },
    LocalBodyFontResource {
        request_name: "AnthropicSansText-BoldItalic.otf",
        file_names: &[
            "AnthropicSans-Text-BoldItalic-Static.otf",
            "AnthropicSansText-BoldItalic.otf",
        ],
        content_type: "font/otf",
    },
    LocalBodyFontResource {
        request_name: "Inter-Variable.ttf",
        file_names: &["Inter-VariableFont_opsz,wght.ttf", "InterVariable.ttf"],
        content_type: "font/ttf",
    },
    LocalBodyFontResource {
        request_name: "Inter-Italic-Variable.ttf",
        file_names: &[
            "Inter-Italic-VariableFont_opsz,wght.ttf",
            "InterVariable-Italic.ttf",
        ],
        content_type: "font/ttf",
    },
];

pub struct FileServerInfo {
    pub port: u16,
}

/// Starts the loopback file server and returns its port. The caller stores it in
/// `AppState` so the control socket can build URLs; the frontend never sees the port
/// or any token directly (it only receives fully-formed URLs in `browser.open`).
/// Access is gated by the per-pane tokens carried in each URL's path, resolved against
/// live state per request — so no token needs capturing at startup.
pub fn start_file_server(state: AppState) -> Result<FileServerInfo, String> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
        .map_err(|err| format!("failed to bind file server: {err}"))?;
    let port = listener
        .local_addr()
        .map_err(|err| format!("failed to read file server address: {err}"))?
        .port();

    thread::spawn(move || {
        let limiter = ConnectionLimiter::new(MAX_CONCURRENT_CONNECTIONS);
        for stream in listener.incoming() {
            let Ok(stream) = stream else {
                thread::sleep(ACCEPT_ERROR_BACKOFF);
                continue;
            };
            let slot = limiter.acquire();
            let state = state.clone();
            thread::spawn(move || {
                let _slot = slot;
                handle_connection(&state, stream);
            });
        }
    });

    Ok(FileServerInfo { port })
}

/// Builds the loopback URL for an absolute file path. `abs_path` must be absolute
/// (start with `/`), so the encoded form sits directly after the token.
pub fn file_url(port: u16, token: &str, abs_path: &Path) -> String {
    format!(
        "http://{}:{port}/{token}{}",
        preview_hostname(token),
        percent_encode_path(&abs_path.to_string_lossy())
    )
}

/// Each preview capability has a separate browser origin. Tokens are 64 hex
/// characters; use 128 bits in the DNS label to stay below its 63-byte limit.
pub fn preview_hostname(token: &str) -> String {
    format!("{}.localhost", token.chars().take(32).collect::<String>())
}

pub fn is_preview_host(host: &str, token: &str) -> bool {
    token.len() == 64
        && token
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase())
        && host.eq_ignore_ascii_case(&preview_hostname(token))
}

/// Open an already-authorized canonical path without following a replacement
/// symlink in any component. Holding each directory descriptor closes the gap
/// between the path authorization and the eventual open. Nonblocking opening
/// prevents FIFOs from consuming a server slot; only regular files are served.
#[cfg(unix)]
fn open_authorized_file(path: &Path) -> std::io::Result<File> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    use std::path::Component;
    if !path.is_absolute() {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let mut directory = File::open("/")?;
    let components: Vec<_> = path.components().collect();
    for (index, component) in components.iter().enumerate() {
        let Component::Normal(name) = component else {
            if matches!(component, Component::RootDir) {
                continue;
            }
            return Err(std::io::ErrorKind::PermissionDenied.into());
        };
        let name = CString::new(name.as_bytes()).map_err(|_| std::io::ErrorKind::InvalidInput)?;
        let last = index + 1 == components.len();
        let flags = libc::O_RDONLY
            | libc::O_CLOEXEC
            | libc::O_NOFOLLOW
            | libc::O_NONBLOCK
            | if last { 0 } else { libc::O_DIRECTORY };
        // SAFETY: directory owns a live fd and name is a NUL-terminated component.
        let fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        // SAFETY: openat returned a new descriptor owned exclusively here.
        let opened = unsafe { File::from_raw_fd(fd) };
        if last {
            if !opened.metadata()?.is_file() {
                return Err(std::io::ErrorKind::PermissionDenied.into());
            }
            return Ok(opened);
        }
        directory = opened;
    }
    Err(std::io::ErrorKind::PermissionDenied.into())
}

#[cfg(not(unix))]
fn open_authorized_file(_path: &Path) -> std::io::Result<File> {
    // Fail closed until the platform has an equivalent no-reparse-point walk.
    Err(std::io::ErrorKind::Unsupported.into())
}

/// Canonicalizes `requested` (resolving `..` and symlinks) and returns it only if it
/// lives under one of `roots`. Serving additionally uses a no-follow file open.
pub fn resolve_under_roots(requested: &Path, roots: &[PathBuf]) -> Option<PathBuf> {
    let canonical = std::fs::canonicalize(requested).ok()?;
    for root in roots {
        if let Ok(root_canonical) = std::fs::canonicalize(root)
            && canonical.starts_with(&root_canonical)
        {
            return Some(canonical);
        }
    }
    None
}

pub struct FilenameMatches {
    pub paths: Vec<PathBuf>,
    pub incomplete: bool,
}

/// Find a bare filename beneath a pane's project roots. Do not traverse
/// symlinked directories; canonicalize and recheck each match against the
/// preview roots before it can be offered to the user.
pub fn find_filename_under_roots(
    name: &str,
    roots: &[PathBuf],
    nested_checkouts: &[&Path],
) -> FilenameMatches {
    const MAX_DIRECTORIES: usize = 2_000;
    const MAX_ENTRIES: usize = 50_000;
    const MAX_MATCHES: usize = 24;
    let mut pending = VecDeque::new();
    let mut seen_directories = HashSet::new();
    let mut seen_files = HashSet::new();
    let mut paths = Vec::new();
    let mut entries_seen = 0;
    let mut directories_seen = 0;
    let mut incomplete = false;
    if name.is_empty() || Path::new(name).components().count() != 1 || name == "." || name == ".." {
        return FilenameMatches { paths, incomplete };
    }
    for root in roots {
        if let Ok(canonical) = fs::canonicalize(root)
            && canonical.is_dir()
            && seen_directories.insert(canonical.clone())
        {
            pending.push_back(canonical);
        }
    }
    while let Some(dir) = pending.pop_front() {
        if directories_seen >= MAX_DIRECTORIES || entries_seen >= MAX_ENTRIES {
            incomplete = true;
            break;
        }
        directories_seen += 1;
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        for entry in read_dir.flatten() {
            if entries_seen >= MAX_ENTRIES || paths.len() >= MAX_MATCHES {
                incomplete = true;
                break;
            }
            entries_seen += 1;
            let file_name = entry.file_name();
            let entry_path = entry.path();
            let Ok(file_type) = entry.file_type() else {
                continue;
            };
            if file_name == name
                && (file_type.is_file() || file_type.is_symlink())
                && let Some(canonical) = resolve_under_roots(&entry_path, roots)
                && canonical.is_file()
                && !nested_checkouts
                    .iter()
                    .any(|root| canonical.starts_with(root))
                && seen_files.insert(canonical.clone())
            {
                paths.push(canonical);
            }
            if paths.len() >= MAX_MATCHES {
                incomplete = true;
                break;
            }
            if file_type.is_dir()
                && file_name != ".git"
                && file_name != "node_modules"
                && file_name != "target"
                // A nested linked checkout gets its own budget on explicit request.
                && !nested_checkouts.contains(&entry_path.as_path())
                && let Ok(canonical) = fs::canonicalize(&entry_path)
                && seen_directories.insert(canonical.clone())
            {
                pending.push_back(canonical);
            }
        }
        if incomplete {
            break;
        }
    }
    paths.sort();
    FilenameMatches { paths, incomplete }
}

/// Resolve one of the exact canonical files granted to a pane. This is kept
/// separate from directory roots so a visualization under qmux's private
/// workspace metadata does not grant the preview token access to sibling
/// sessions, state, or credentials.
pub fn resolve_exact_file(requested: &Path, granted: &[PathBuf]) -> Option<PathBuf> {
    let canonical = std::fs::canonicalize(requested).ok()?;
    granted
        .iter()
        .any(|allowed| allowed == &canonical)
        .then_some(canonical)
}

/// Resolves the encoded path portion of a token-bearing preview URL back to the
/// canonical source file it is currently authorized to serve in capability tests.
/// Production callers validate the full origin through `resolve_preview_url`.
#[cfg(test)]
pub fn resolve_tokenized_file_path(
    state: &AppState,
    encoded_url_path: &str,
) -> Result<PathBuf, String> {
    let after_root = encoded_url_path
        .strip_prefix('/')
        .ok_or_else(|| "invalid qmux preview URL".to_string())?;
    let slash = after_root
        .find('/')
        .ok_or_else(|| "invalid qmux preview URL".to_string())?;
    let (token, encoded_path) = after_root.split_at(slash);
    let decoded = percent_decode(encoded_path)
        .ok_or_else(|| "invalid path encoding in qmux preview URL".to_string())?;
    resolve_file_token_path(state, token, Path::new(&decoded))
        .ok_or_else(|| "qmux preview file is no longer authorized".to_string())
}

/// Resolve a displayed preview URL through the same host-bound capability used
/// by serving, including root-relative bundle navigation. Never accept a valid
/// token on another origin or a stale file-server port.
pub fn resolve_preview_url(state: &AppState, url: &tauri::Url) -> Result<PathBuf, String> {
    if url.scheme() != "http"
        || url.port_or_known_default() != state.file_server_port()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("invalid qmux preview origin".into());
    }
    let host = url.host_str().ok_or("missing qmux preview hostname")?;
    let path = url.path();
    let (token, requested) = if let Some(token) = state.preview_token_for_host(host) {
        if let Some(encoded) = path.strip_prefix(&format!("/{token}/")) {
            (
                token,
                PathBuf::from(
                    percent_decode(&format!("/{encoded}"))
                        .ok_or("invalid preview path encoding")?,
                ),
            )
        } else {
            let first = path.trim_start_matches('/').split('/').next().unwrap_or("");
            if first.len() == 64 && first.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                return Err("preview hostname does not match its capability".into());
            }
            let root = state
                .preview_resource_scope(&token)
                .ok_or("missing artifact bundle")?;
            let relative = percent_decode(path.trim_start_matches('/'))
                .ok_or("invalid preview path encoding")?;
            (token, root.join(relative))
        }
    } else {
        let (token, encoded) = path
            .strip_prefix('/')
            .and_then(|path| path.split_once('/'))
            .ok_or("invalid qmux preview path")?;
        if !is_preview_host(host, token) {
            return Err("preview hostname does not match its capability".into());
        }
        let requested =
            percent_decode(&format!("/{encoded}")).ok_or("invalid preview path encoding")?;
        (token.to_string(), PathBuf::from(requested))
    };
    resolve_file_request_path(state, &token, &requested, None)
        .ok_or_else(|| "qmux preview file is no longer authorized".into())
}

fn resolve_file_token_path(state: &AppState, token: &str, requested: &Path) -> Option<PathBuf> {
    if let Some(pane_id) = state.pane_for_file_token(token) {
        let roots = state.pane_file_roots(&pane_id);
        let grants = state.pane_file_preview_grants(&pane_id);
        return resolve_under_roots(requested, &roots)
            .or_else(|| resolve_exact_file(requested, &grants));
    }
    let (_, exact) = state.exact_file_for_preview_token(token)?;
    resolve_exact_file(requested, &[exact])
}

/// Exact previews grant only their source. Additional files require an explicit
/// bundle root; neither request destination nor the pane's roots expands access.
fn resolve_file_request_path(
    state: &AppState,
    token: &str,
    requested: &Path,
    _fetch_dest: Option<&str>,
) -> Option<PathBuf> {
    if state.pane_for_file_token(token).is_some() {
        let canonical = resolve_file_token_path(state, token, requested)?;
        // Pane capabilities are used for inert document previews only.
        return (!is_executable_preview_path(&canonical)).then_some(canonical);
    }
    let (_, source) = state.exact_file_for_preview_token(token)?;
    if let Some(canonical) = resolve_exact_file(requested, &[source]) {
        return Some(canonical);
    }
    let root = state.preview_resource_scope(token)?;
    // The grant is already canonical. Never resolve it again: a replaced root
    // symlink must not redirect the capability to a different directory.
    let mut requested = requested.to_path_buf();
    let mut canonical = fs::canonicalize(&requested).ok()?;
    if canonical.is_dir()
        && state
            .preview_settings(token)
            .is_some_and(|settings| settings.static_site)
    {
        requested.push("index.html");
        canonical = fs::canonicalize(&requested).ok()?;
    }
    if !canonical.starts_with(&root) {
        return None;
    }
    if let Some(settings) = state.preview_settings(token) {
        let requested_relative = requested.strip_prefix(&root).ok()?;
        let canonical_relative = canonical.strip_prefix(&root).ok()?;
        if !settings.static_site
            || !crate::artifact_preview::asset_allowed(requested_relative, settings.allow_json)
            || !crate::artifact_preview::asset_allowed(canonical_relative, settings.allow_json)
        {
            return None;
        }
    }
    Some(canonical)
}

fn valid_codex_inline_vis_filename(file: &str) -> bool {
    let Some(stem) = file.strip_suffix(".html") else {
        return false;
    };
    !stem.is_empty()
        && stem.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

fn valid_visualization_session_id(session_id: &str) -> bool {
    !session_id.is_empty()
        && session_id.len() <= 128
        && session_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
}

fn dated_directories(root: &Path, digits: usize) -> Result<Vec<PathBuf>, String> {
    let entries = fs::read_dir(root).map_err(|err| {
        format!(
            "failed to read visualization directory {}: {err}",
            root.display()
        )
    })?;
    let mut directories = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|err| {
            format!(
                "failed to inspect visualization directory {}: {err}",
                root.display()
            )
        })?;
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.len() == digits
            && name.bytes().all(|byte| byte.is_ascii_digit())
            && entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            directories.push(entry.path());
        }
    }
    directories.sort();
    Ok(directories)
}

/// Resolve the file named by a `codex-inline-vis` directive inside the owning
/// Codex thread's dated visualization directory. The directive supplies only a
/// contract-valid basename; the trusted pane session supplies the directory.
pub fn resolve_codex_inline_visualization(
    visualization_root: &Path,
    session_id: &str,
    file: &str,
) -> Result<PathBuf, String> {
    if !valid_visualization_session_id(session_id) {
        return Err("the attached Codex session has an invalid id".to_string());
    }
    if !valid_codex_inline_vis_filename(file) {
        return Err(format!("invalid codex-inline-vis file '{file}'"));
    }
    let canonical_root = fs::canonicalize(visualization_root).map_err(|_| {
        format!(
            "Codex visualization storage {} was not found",
            visualization_root.display()
        )
    })?;
    let mut matches = Vec::new();
    for year in dated_directories(&canonical_root, 4)? {
        for month in dated_directories(&year, 2)? {
            for day in dated_directories(&month, 2)? {
                let candidate = day.join(session_id).join(file);
                let Ok(canonical) = fs::canonicalize(&candidate) else {
                    continue;
                };
                if canonical.starts_with(&canonical_root) && canonical.is_file() {
                    matches.push(canonical);
                }
            }
        }
    }
    matches.sort();
    matches.dedup();
    match matches.as_slice() {
        [only] => Ok(only.clone()),
        [] => Err(format!(
            "Codex visualization '{file}' was not found for session {session_id}"
        )),
        _ => Err(format!(
            "Codex visualization '{file}' is ambiguous for session {session_id}"
        )),
    }
}

/// Resolves an absolute path carried by the current Codex visualization
/// content-reference contract. Ordinary pane roots cover the attached
/// checkout and temporary output; qmux's configured workspace directory also
/// accepts explicitly referenced fragments. This only authorizes an exact-file
/// preview grant, never a general pane root or access to neighboring files.
pub fn resolve_codex_visualization_reference(
    workspace_root: &Path,
    pane_roots: &[PathBuf],
    reference: &Path,
) -> Result<PathBuf, String> {
    if !reference.is_absolute() {
        return Err("Codex visualization references must use an absolute path".to_string());
    }
    if !reference
        .extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case("html"))
    {
        return Err("Codex visualization references must target an HTML fragment".to_string());
    }
    let mut allowed_roots = pane_roots.to_vec();
    allowed_roots.push(workspace_root.to_path_buf());
    resolve_under_roots(reference, &allowed_roots)
        .filter(|path| path.is_file())
        .ok_or_else(|| "Codex visualization is outside this pane's approved roots".to_string())
}

struct RequestHead {
    method: String,
    target: String,
    range: Option<String>,
    host: Option<String>,
    fetch_dest: Option<String>,
    service_worker: bool,
}

struct Response {
    status: u16,
    reason: &'static str,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Response {
    fn new(status: u16, reason: &'static str) -> Self {
        Self {
            status,
            reason,
            headers: Vec::new(),
            body: Vec::new(),
        }
    }

    fn error(status: u16, reason: &'static str) -> Self {
        let mut response = Self::new(status, reason);
        response.header("Content-Length", "0");
        response
    }

    fn header(&mut self, key: &str, value: &str) {
        self.headers.push((key.to_string(), value.to_string()));
    }
}

fn handle_connection(state: &AppState, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(CONNECTION_READ_TIMEOUT));
    let _ = stream.set_write_timeout(Some(CONNECTION_READ_TIMEOUT));
    let Some(head) = read_request_head(&stream) else {
        return;
    };
    let response = build_response(state, &head);
    let _ = write_response(&mut stream, response);
}

fn read_request_head(stream: &TcpStream) -> Option<RequestHead> {
    let cloned = stream.try_clone().ok()?;
    // Bound the total request-head bytes: once the cap is hit, reads return EOF and the
    // line below sees a truncated request, failing the parse and closing the connection.
    let mut reader = BufReader::new(cloned.take(MAX_REQUEST_HEAD_BYTES));

    let mut request_line = String::new();
    if reader.read_line(&mut request_line).ok()? == 0 {
        return None;
    }
    let mut parts = request_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();

    let mut range = None;
    let mut host = None;
    let mut fetch_dest = None;
    let mut service_worker = false;
    loop {
        let mut header = String::new();
        if reader.read_line(&mut header).ok()? == 0 {
            break;
        }
        let trimmed = header.trim_end_matches(['\r', '\n']);
        if trimmed.is_empty() {
            break;
        }
        if let Some((name, value)) = trimmed.split_once(':') {
            let name = name.trim();
            if name.eq_ignore_ascii_case("range") {
                range = Some(value.trim().to_string());
            } else if name.eq_ignore_ascii_case("host") {
                if host.is_some() {
                    return None;
                }
                host = Some(value.trim().to_string());
            } else if name.eq_ignore_ascii_case("sec-fetch-dest") {
                fetch_dest = Some(value.trim().to_ascii_lowercase());
            } else if name.eq_ignore_ascii_case("service-worker") {
                service_worker = true;
            }
        }
    }

    Some(RequestHead {
        method,
        target,
        range,
        host,
        fetch_dest,
        service_worker,
    })
}

fn query_parameter<'a>(query: Option<&'a str>, name: &str) -> Option<&'a str> {
    query?.split('&').find_map(|part| {
        let (key, value) = part.split_once('=')?;
        (key == name).then_some(value)
    })
}

fn build_response(state: &AppState, head: &RequestHead) -> Response {
    if head.service_worker || head.fetch_dest.as_deref() == Some("serviceworker") {
        return Response::error(403, "Forbidden");
    }
    if head.method == "POST"
        && head.target.split(['?', '#']).next() == Some(crate::artifact_preview::CSP_REPORT_PATH)
    {
        if let Some(host) = head.host.as_deref() {
            let hostname = host.split_once(':').map_or(host, |(name, _)| name);
            state.record_blocked_preview_network(hostname);
        }
        return Response::error(204, "No Content");
    }
    if head.method != "GET" && head.method != "HEAD" {
        return Response::error(405, "Method Not Allowed");
    }
    let is_head = head.method == "HEAD";

    // Split the query string off the target (dropping any fragment) before routing.
    // `?raw=1` opts Markdown, JSON, and plain-text files out of HTML rendering.
    let without_fragment = head.target.split('#').next().unwrap_or("");
    let (path, query) = match without_fragment.split_once('?') {
        Some((path, query)) => (path, Some(query)),
        None => (without_fragment, None),
    };
    let request_path = path;
    // These public, bundled assets contain no pane data and need no capability token.
    // These assets contain no private state; protected documents use their own host.
    if let Some(response) = embedded_font_response(path, is_head) {
        return response;
    }
    let raw_requested = query.is_some_and(|q| q.split('&').any(|p| p == "raw" || p == "raw=1"));
    let codex_inline_vis_requested = query.is_some_and(|q| {
        q.split('&')
            .any(|p| p == "codex-inline-vis" || p == "codex-inline-vis=1")
    });
    let body_font_id = query_parameter(query, "qmux-body-font");
    // A bundle may use /assets/... without exposing the token in every resource
    // path. The host maps to one explicit bundle capability, never pane roots.
    let rewritten_path;
    let path = if let Some(host) = head.host.as_deref() {
        let hostname = host.split_once(':').map_or(host, |(name, _)| name);
        if let Some(token) = state.preview_token_for_host(hostname) {
            if !path.starts_with(&format!("/{token}/")) {
                let first = path.trim_start_matches('/').split('/').next().unwrap_or("");
                if first.len() == 64 && first.bytes().all(|byte| byte.is_ascii_hexdigit()) {
                    return Response::error(403, "Forbidden");
                }
                let Some(relative) = percent_decode(path.trim_start_matches('/')) else {
                    return Response::error(400, "Bad Request");
                };
                let Some(root) = state.preview_resource_scope(&token) else {
                    return Response::error(403, "Forbidden");
                };
                let requested = root.join(relative);
                rewritten_path = format!(
                    "/{token}{}",
                    percent_encode_path(&requested.to_string_lossy())
                );
                rewritten_path.as_str()
            } else {
                path
            }
        } else {
            if let Some(relative) = percent_decode(path.trim_start_matches('/')) {
                state.record_root_relative_preview_asset(hostname, Path::new(&relative));
            }
            path
        }
    } else {
        path
    };
    // The path is "/<token>/<abs path>": the first segment is the preview capability,
    // and everything from the next '/' onward is the percent-encoded absolute path
    // (with its leading slash preserved). Tokens are hex, so they never contain a slash.
    let Some(after_root) = path.strip_prefix('/') else {
        return Response::error(404, "Not Found");
    };
    let Some(slash) = after_root.find('/') else {
        return Response::error(404, "Not Found");
    };
    let (token, encoded_path) = after_root.split_at(slash);
    let Some(host) = head.host.as_deref() else {
        return Response::error(403, "Forbidden");
    };
    let hostname = host.split_once(':').map_or(host, |(name, _)| name);
    if !is_preview_host(hostname, token) {
        return Response::error(403, "Forbidden");
    }

    // Inert previews retain pane-scoped access. Executable previews grant only
    // their exact source or explicit bundle. Unknown capabilities reveal no files.
    if state.pane_for_file_token(token).is_none()
        && state.exact_file_for_preview_token(token).is_none()
    {
        return Response::error(404, "Not Found");
    }
    state.retire_replaced_preview(token);
    // WebKit deliberately hides user-installed fonts from ordinary web origins.
    // Serve only the allowlisted face files used by qmux's display-font picker, and
    // keep them behind the preview capability already present in the page URL.
    if let Some(resource_name) = encoded_path.strip_prefix(LOCAL_BODY_FONT_PATH_PREFIX) {
        return local_body_font_response(resource_name, is_head)
            .unwrap_or_else(|| Response::error(404, "Not Found"));
    }
    let Some(decoded) = percent_decode(encoded_path) else {
        return Response::error(400, "Bad Request");
    };
    let Some(canonical) = resolve_file_request_path(
        state,
        token,
        Path::new(&decoded),
        head.fetch_dest.as_deref(),
    ) else {
        state.record_blocked_preview_asset(token, Path::new(&decoded));
        return Response::error(403, "Forbidden");
    };
    if !decoded.ends_with('/') && Path::new(&decoded).is_dir() && !canonical.is_dir() {
        let mut response = Response::error(301, "Moved Permanently");
        let location = match query {
            Some(query) => format!("{request_path}/?{query}"),
            None => format!("{request_path}/"),
        };
        response.header("Location", &location);
        return response;
    }

    let Ok(file) = open_authorized_file(&canonical) else {
        return Response::error(404, "Not Found");
    };
    let Ok(meta) = file.metadata() else {
        return Response::error(404, "Not Found");
    };
    if meta.is_dir() {
        return Response::error(403, "Forbidden");
    }
    let total = meta.len();
    let content_type = mime_type(&canonical);
    let document_request = matches!(
        head.fetch_dest.as_deref(),
        None | Some("document" | "iframe")
    );
    // Documents run in a native child with a unique capability origin and CSP
    // sandbox. Worker responses retain network restrictions without a document
    // sandbox, which would otherwise interfere with worker execution.
    let mut policy = if is_executable_preview_path(&canonical) {
        file_content_csp(0)
    } else {
        worker_content_csp()
    };
    if state
        .preview_settings(token)
        .is_some_and(|settings| !settings.allow_network)
    {
        policy = policy.replace(" https:", "").replace(" wss:", "");
        policy.push_str("; report-uri ");
        policy.push_str(crate::artifact_preview::CSP_REPORT_PATH);
    }
    let csp = Some(policy);

    // `codex-inline-vis` files are HTML fragments rather than standalone pages.
    // Supply the small host shell and theme tokens they expect, retaining the
    // ordinary artifact sandbox and network policy.
    if codex_inline_vis_requested {
        if !canonical
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("html"))
        {
            return Response::error(400, "Bad Request");
        }
        if total > MAX_CODEX_INLINE_VIS_BYTES {
            return Response::error(413, "Payload Too Large");
        }
        let Ok(source) = read_slice(file, 0, total) else {
            return Response::error(500, "Internal Server Error");
        };
        let page = render_codex_inline_visualization_page(
            &canonical,
            &String::from_utf8_lossy(&source),
            body_font_id,
            token,
        );
        let mut response = Response::new(200, "OK");
        response.header("Content-Type", "text/html; charset=utf-8");
        response.header("Content-Length", &page.len().to_string());
        if let Some(csp) = csp {
            response.header("Content-Security-Policy", &csp);
        }
        if !is_head {
            response.body = page.into_bytes();
        }
        return response;
    }

    // Markdown is rendered into a styled HTML page at serve time (unless `?raw=1` opts
    // out), so the overlay shows a document instead of plain source. Rendering
    // transforms the entity, so byte offsets into the source are meaningless: Range is
    // ignored and the full page is served. A file over the inline cap falls through to
    // the plain-text path and its existing 413/Range flow.
    if document_request && !raw_requested && is_markdown(&canonical) && total <= MAX_INLINE_BYTES {
        let Ok(source) = read_slice(file, 0, total) else {
            return Response::error(500, "Internal Server Error");
        };
        let page = render_markdown_page(
            &canonical,
            &String::from_utf8_lossy(&source),
            body_font_id,
            token,
        );
        let mut response = Response::new(200, "OK");
        response.header("Content-Type", "text/html; charset=utf-8");
        response.header("Content-Length", &page.len().to_string());
        // Raw source HTML may pass through the Markdown renderer. Only qmux's
        // exact bridge hash may execute; source-authored scripts remain inert.
        response.header("Content-Security-Policy", &markdown_page_csp(0));
        if !is_head {
            response.body = page.into_bytes();
        }
        return response;
    }

    // WebKit's native plain-text renderer can paint light text on the iframe's
    // white canvas, and its JSON document does not provide a themed preview.
    // Serve escaped source with explicit foreground/background colors, preserving
    // whitespace and JSON numbers, key order, and even malformed input.
    // As with Markdown, transformed responses ignore source byte ranges.
    if document_request
        && !raw_requested
        && (content_type.starts_with("application/json") || content_type.starts_with("text/plain"))
        && total <= MAX_INLINE_BYTES
    {
        let Ok(source) = read_slice(file, 0, total) else {
            return Response::error(500, "Internal Server Error");
        };
        let page = render_source_page(&canonical, &String::from_utf8_lossy(&source));
        let mut response = Response::new(200, "OK");
        response.header("Content-Type", "text/html; charset=utf-8");
        response.header("Content-Length", &page.len().to_string());
        response.header("Content-Security-Policy", &markdown_page_csp(0));
        if !is_head {
            response.body = page.into_bytes();
        }
        return response;
    }

    if document_request && content_type.starts_with("text/html") && total <= MAX_INLINE_BYTES {
        let scroll_bridge = html_preview_scroll_bridge();
        let content_length = total + scroll_bridge.len() as u64;
        let mut response = Response::new(200, "OK");
        response.header("Content-Type", &content_type);
        response.header("Content-Length", &content_length.to_string());
        if let Some(csp) = &csp {
            response.header("Content-Security-Policy", csp);
        }
        if !is_head {
            let Ok(mut body) = read_slice(file, 0, total) else {
                return Response::error(500, "Internal Server Error");
            };
            body.extend_from_slice(scroll_bridge.as_bytes());
            response.body = body;
        }
        return response;
    }

    if let Some(range_raw) = &head.range {
        let Some((start, requested_end)) = parse_range(range_raw, total) else {
            let mut response = Response::error(416, "Range Not Satisfiable");
            response.header("Content-Range", &format!("bytes */{total}"));
            return response;
        };
        // Cap how much a single range response buffers. Without this, `Range: bytes=0-`
        // on a huge file allocates the whole file in one Vec — bypassing MAX_INLINE_BYTES
        // (which only guards the non-range path). Serving fewer bytes than requested is a
        // valid 206; a client that wants the rest issues the next range from `end + 1`.
        let end = cap_range_end(start, requested_end, MAX_INLINE_BYTES);
        let len = end - start + 1;
        let body = if is_head {
            Vec::new()
        } else {
            match read_slice(file, start, len) {
                Ok(bytes) => bytes,
                Err(_) => return Response::error(500, "Internal Server Error"),
            }
        };
        let mut response = Response::new(206, "Partial Content");
        response.header("Content-Type", &content_type);
        response.header("Content-Length", &len.to_string());
        response.header("Accept-Ranges", "bytes");
        response.header("Content-Range", &format!("bytes {start}-{end}/{total}"));
        if let Some(csp) = &csp {
            response.header("Content-Security-Policy", csp);
        }
        response.body = body;
        return response;
    }

    if total > MAX_INLINE_BYTES {
        // Force the client to range-request a file this large rather than buffering it.
        let mut response = Response::error(413, "Payload Too Large");
        response.header("Accept-Ranges", "bytes");
        return response;
    }
    let body = if is_head {
        Vec::new()
    } else {
        match read_slice(file, 0, total) {
            Ok(bytes) => bytes,
            Err(_) => return Response::error(500, "Internal Server Error"),
        }
    };
    let mut response = Response::new(200, "OK");
    response.header("Content-Type", &content_type);
    response.header("Content-Length", &total.to_string());
    response.header("Accept-Ranges", "bytes");
    if let Some(csp) = &csp {
        response.header("Content-Security-Policy", csp);
    }
    response.body = body;
    response
}

fn embedded_font_response(path: &str, is_head: bool) -> Option<Response> {
    let bytes = match path {
        DM_SANS_ROMAN_LATIN_PATH => DM_SANS_ROMAN_LATIN,
        DM_SANS_ROMAN_LATIN_EXT_PATH => DM_SANS_ROMAN_LATIN_EXT,
        DM_SANS_ITALIC_LATIN_PATH => DM_SANS_ITALIC_LATIN,
        DM_SANS_ITALIC_LATIN_EXT_PATH => DM_SANS_ITALIC_LATIN_EXT,
        VALLEY_SANS_ROMAN_PATH => VALLEY_SANS_ROMAN,
        VALLEY_SANS_ITALIC_PATH => VALLEY_SANS_ITALIC,
        _ => return None,
    };
    let mut response = Response::new(200, "OK");
    response.header("Content-Type", "font/woff2");
    response.header("Content-Length", &bytes.len().to_string());
    response.header("Cache-Control", "public, max-age=31536000, immutable");
    response.header("Access-Control-Allow-Origin", "*");
    if !is_head {
        response.body.extend_from_slice(bytes);
    }
    Some(response)
}

fn local_body_font_response(resource_name: &str, is_head: bool) -> Option<Response> {
    let mut roots = Vec::new();
    if let Some(font_dir) = dirs::font_dir() {
        roots.push(font_dir);
    }
    roots.push(PathBuf::from("/Library/Fonts"));
    local_body_font_response_in(resource_name, is_head, &roots)
}

fn local_body_font_response_in(
    resource_name: &str,
    is_head: bool,
    roots: &[PathBuf],
) -> Option<Response> {
    let resource = LOCAL_BODY_FONT_RESOURCES
        .iter()
        .find(|resource| resource.request_name == resource_name)?;
    let path = roots.iter().find_map(|root| {
        resource
            .file_names
            .iter()
            .map(|file_name| root.join(file_name))
            .find(|candidate| candidate.is_file())
    })?;
    let bytes = fs::read(path).ok()?;
    let mut response = Response::new(200, "OK");
    response.header("Content-Type", resource.content_type);
    response.header("Content-Length", &bytes.len().to_string());
    response.header("Cache-Control", "private, max-age=31536000, immutable");
    response.header("Access-Control-Allow-Origin", "*");
    if !is_head {
        response.body = bytes;
    }
    Some(response)
}

fn html_preview_scroll_bridge() -> String {
    format!("<script>{HTML_PREVIEW_SCROLL_SCRIPT}</script>")
}

/// Artifact code can access HTTPS services, but only its capability origin over
/// HTTP. This is not a public-internet-only network boundary: HTTPS hosts can
/// resolve to private addresses. No CORS bypass is provided.
fn worker_content_csp() -> String {
    "default-src 'none'; \
     script-src 'unsafe-inline' 'unsafe-eval' 'self' https:; \
     style-src 'unsafe-inline' 'self' https:; \
     img-src 'self' https: data: blob:; \
     font-src 'self' https: data:; \
     media-src 'self' https: data: blob:; \
     connect-src 'self' https: wss:; \
     worker-src 'self' blob:; \
     frame-src 'none'; \
     frame-ancestors 'none'; \
     object-src 'none'; \
     base-uri 'self'; \
     form-action 'none'"
        .to_string()
}

fn file_content_csp(_port: u16) -> String {
    format!(
        "{}; sandbox allow-scripts allow-same-origin allow-forms allow-downloads",
        worker_content_csp()
    )
}

/// Markdown/source previews allow only qmux's bridge, not source-authored code.
fn markdown_page_csp(_port: u16) -> String {
    let script_hash = STANDARD.encode(Sha256::digest(HTML_PREVIEW_SCROLL_SCRIPT.as_bytes()));
    format!(
        "default-src 'none'; \
         script-src 'sha256-{script_hash}'; \
         style-src 'unsafe-inline' 'self'; \
         img-src data: blob: 'self'; \
         font-src data: 'self'; \
         media-src blob: 'self'; \
         connect-src 'none'; \
         object-src 'none'; \
         base-uri 'none'; \
         form-action 'none'; \
         frame-ancestors 'none'; \
         sandbox allow-scripts allow-same-origin"
    )
}

fn write_response(stream: &mut TcpStream, response: Response) -> std::io::Result<()> {
    let mut head = format!("HTTP/1.1 {} {}\r\n", response.status, response.reason);
    for (key, value) in &response.headers {
        head.push_str(&format!("{key}: {value}\r\n"));
    }
    // Do not let another origin embed protected bytes or sniff text into code.
    // Capability URLs must not escape in Referer headers or survive revocation
    // through a shared HTTP cache.
    head.push_str("Cross-Origin-Resource-Policy: same-origin\r\n");
    if !response
        .headers
        .iter()
        .any(|(name, _)| name.eq_ignore_ascii_case("Cache-Control"))
    {
        head.push_str("Cache-Control: no-store\r\n");
    }
    head.push_str("X-Content-Type-Options: nosniff\r\n");
    head.push_str("Referrer-Policy: no-referrer\r\n");
    // One request per connection keeps the hand-rolled server simple and correct.
    head.push_str("Connection: close\r\n\r\n");
    stream.write_all(head.as_bytes())?;
    if !response.body.is_empty() {
        stream.write_all(&response.body)?;
    }
    stream.flush()
}

/// Clamps a requested inclusive range end so one response never serves more than `cap`
/// bytes starting at `start`. Returns the end actually served (≤ `requested_end`).
fn cap_range_end(start: u64, requested_end: u64, cap: u64) -> u64 {
    requested_end.min(start.saturating_add(cap - 1))
}

fn read_slice(mut file: File, start: u64, len: u64) -> std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(start))?;
    let mut buffer = vec![0_u8; len as usize];
    file.read_exact(&mut buffer)?;
    Ok(buffer)
}

/// Parses a single-range `Range: bytes=...` value against a known total length.
/// Returns the inclusive `(start, end)` byte range, or `None` if unsatisfiable.
fn parse_range(raw: &str, total: u64) -> Option<(u64, u64)> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    // Only the first range of a (possibly multi-range) request is honored.
    let spec = spec.split(',').next()?.trim();
    let (start_str, end_str) = spec.split_once('-')?;

    if start_str.is_empty() {
        // Suffix range: the last N bytes.
        let suffix: u64 = end_str.parse().ok()?;
        if suffix == 0 || total == 0 {
            return None;
        }
        return Some((total.saturating_sub(suffix), total - 1));
    }

    let start: u64 = start_str.parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_str.is_empty() {
        total - 1
    } else {
        end_str.parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

fn is_markdown(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .as_deref(),
        Some("md" | "markdown")
    )
}

// Minimal self-contained host surface for the HTML fragments emitted through
// `::codex-inline-vis`. Fragment-specific CSS owns the visualization itself;
// these are the shared theme and utility classes the Codex contract expects.
// Resource access follows the same explicit artifact scope as standalone reports.
const CODEX_INLINE_VIS_CSS: &str = "\
__QMUX_FONT_FACE__\
:root { color-scheme: light dark; --font-size-base: 14px; --background: #f7f8f7; --foreground: #1d2421; --card: #ffffff; --card-foreground: #1d2421; --popover: #ffffff; --popover-foreground: #1d2421; --primary: #26322d; --primary-foreground: #ffffff; --secondary: #e8eeeb; --secondary-foreground: #1d2421; --muted: #edf1ef; --muted-foreground: #5e6d66; --accent: #e1e9e5; --accent-foreground: #1d2421; --destructive: #a63d40; --border: #ccd6d1; --input: #aebcb5; --ring: #42554c; --viz-series-1: #187a54; --viz-series-2: #8a5d15; --viz-series-3: #496aa0; --viz-series-4: #8a4e86; --viz-series-5: #ad4e35; --viz-series-6: #4f7777; }\
html { background-color: #f7f8f7; }\
@media (prefers-color-scheme: dark) { :root { --background: #111514; --foreground: #e5e9e7; --card: #181d1b; --card-foreground: #e5e9e7; --popover: #202624; --popover-foreground: #e5e9e7; --primary: #d7dfdb; --primary-foreground: #111514; --secondary: #29302d; --secondary-foreground: #e5e9e7; --muted: #242b28; --muted-foreground: #99a49f; --accent: #303936; --accent-foreground: #eef2f0; --destructive: #d06b6b; --border: #36403c; --input: #46514c; --ring: #a9b8b1; --viz-series-1: #8fd5b6; --viz-series-2: #d8b77a; --viz-series-3: #8eacd8; --viz-series-4: #c595c2; --viz-series-5: #df927d; --viz-series-6: #8eb8b8; } html { background-color: #111514; } }\
* { box-sizing: border-box; }\
html, body { min-height: 100%; }\
body { margin: 0; padding: 16px; color: var(--foreground); background: var(--background); font-family: __QMUX_BODY_FONT__; font-size: var(--font-size-base); font-variant-ligatures: no-common-ligatures; }\
button, input, select, textarea { font: inherit; }\
svg, canvas, img { max-width: 100%; }\
.card { border: 1px solid var(--border); border-radius: 10px; color: var(--card-foreground); background: var(--card); }\
.viz-row, .viz-controls { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }\
.viz-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 180px), 1fr)); gap: 10px; }\
.viz-stat { padding: 12px; }\
.viz-stat-value { color: var(--foreground); font-size: 1.4em; font-weight: 500; }\
.viz-badge { display: inline-flex; align-items: center; min-height: 22px; padding: 2px 7px; border-radius: 999px; color: var(--accent-foreground); background: var(--accent); }\
.btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; min-height: 30px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 7px; color: var(--secondary-foreground); background: var(--secondary); cursor: pointer; }\
.btn:not(:disabled):hover { border-color: var(--input); background: var(--accent); }\
.btn-primary { border-color: var(--primary); color: var(--primary-foreground); background: var(--primary); }\
.btn-ghost { border-color: transparent; color: var(--muted-foreground); background: transparent; }\
.btn-block { width: 100%; }\
.btn:disabled { cursor: not-allowed; opacity: 0.4; }\
.viz-tile { width: 100%; min-height: 52px; }\
.form-label { display: block; margin-bottom: 6px; color: var(--foreground); }\
.form-control, .form-select { display: block; width: 100%; min-height: 30px; padding: 4px 8px; border: 1px solid var(--input); border-radius: 7px; color: var(--foreground); background: var(--secondary); }\
.form-check { display: flex; align-items: center; gap: 7px; }\
.table-responsive { width: 100%; overflow-x: auto; }\
.table { width: 100%; border-collapse: collapse; }\
.table th, .table td { padding: 8px 10px; border-bottom: 1px solid var(--border); text-align: left; }\
.table-sm th, .table-sm td { padding: 5px 7px; }\
.text-small { font-size: max(11px, 0.85em); }\
.text-muted { color: var(--muted-foreground); }\
.text-destructive { color: var(--destructive); }\
.text-end { text-align: end !important; font-variant-numeric: tabular-nums; }\
.text-center { text-align: center !important; }\
.text-nowrap { white-space: nowrap; }\
.sr-only { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0, 0, 0, 0); white-space: nowrap; border: 0; }\
.qmux-visualization-error { margin: 0 0 12px; padding: 9px 11px; border: 1px solid color-mix(in srgb, var(--destructive) 60%, var(--border)); border-radius: 7px; color: var(--foreground); background: color-mix(in srgb, var(--destructive) 12%, var(--background)); }\
.qmux-visualization-error[hidden] { display: none; }\
[data-lucide] { display: inline-flex; width: 16px; height: 16px; align-items: center; justify-content: center; font-style: normal; }\
[data-lucide]:empty::before { content: '\\25c7'; font-size: 11px; }\
:focus-visible { outline: 2px solid var(--ring); outline-offset: 2px; }";

// The parent attachment can report resolution failures, but once this page is
// loaded only the isolated document can see a CSP-blocked dependency or a
// fragment script crash. Keep the warning deliberately generic: source paths
// and exception details do not need to escape into rendered UI.
const CODEX_INLINE_VIS_ERROR_REPORTER: &str = r#"<div id="qmux-visualization-error" class="qmux-visualization-error" role="alert" hidden></div>
<script>
(() => {
  const reveal = (message) => {
    const notice = document.getElementById("qmux-visualization-error");
    if (!notice) return;
    notice.textContent = message;
    notice.hidden = false;
  };
  window.addEventListener("error", (event) => {
    reveal(event.target === window
      ? "This visualization encountered an error."
      : "This visualization could not load one of its resources.");
  }, true);
  window.addEventListener("unhandledrejection", () => {
    reveal("This visualization encountered an error.");
  });
})();
</script>"#;

fn render_codex_inline_visualization_page(
    path: &Path,
    source: &str,
    body_font_id: Option<&str>,
    preview_token: &str,
) -> String {
    let title = escape_html(
        path.file_stem()
            .and_then(|name| name.to_str())
            .unwrap_or("Codex visualization"),
    );
    let css = CODEX_INLINE_VIS_CSS
        .replace(
            "__QMUX_FONT_FACE__",
            &markdown_font_face_css(body_font_id, preview_token),
        )
        .replace("__QMUX_BODY_FONT__", markdown_body_font(body_font_id));
    let scroll_bridge = html_preview_scroll_bridge();
    format!(
        "<!doctype html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <title>{title}</title>\n<style>{css}</style>\n</head>\n\
         <body>\n{CODEX_INLINE_VIS_ERROR_REPORTER}\n{source}\n{scroll_bridge}\n</body>\n</html>\n"
    )
}

/// Inline stylesheet for rendered Markdown. Explicit scheme-aware foreground and
/// canvas colors avoid UA defaults painting light text over a white native view.
/// Painting the root also gives rubber-band scrolling the right backdrop.
const MARKDOWN_PAGE_CSS: &str = "\
__QMUX_FONT_FACE__\
:root { color-scheme: light dark; }\
html, body { background: #ffffff; color: #1f2328; }\
body { margin: 0; font-family: __QMUX_BODY_FONT__; font-variant-ligatures: no-common-ligatures; line-height: 1.6; }\
@media (prefers-color-scheme: dark) { html, body { background: #1e2227; color: #e2e6ea; } }\
main { max-width: 48rem; margin: 0 auto; padding: 2rem 1.5rem 4rem; }\
h1, h2 { border-bottom: 1px solid rgba(127, 127, 127, 0.3); padding-bottom: 0.3em; }\
code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.9em; background: rgba(127, 127, 127, 0.15); padding: 0.1em 0.3em; border-radius: 4px; }\
pre { background: rgba(127, 127, 127, 0.12); padding: 0.75rem 1rem; border-radius: 6px; overflow-x: auto; }\
pre code { background: none; padding: 0; font-size: 0.85em; }\
blockquote { margin-left: 0; padding-left: 1em; border-left: 3px solid rgba(127, 127, 127, 0.4); opacity: 0.85; }\
table { border-collapse: collapse; display: block; overflow-x: auto; }\
th, td { border: 1px solid rgba(127, 127, 127, 0.35); padding: 0.35em 0.7em; }\
img { max-width: 100%; }\
hr { border: none; border-top: 1px solid rgba(127, 127, 127, 0.3); }";

const VALLEY_SANS_MARKDOWN_FONT_FACE_CSS: &str = "\
@font-face { font-family: 'Valley Sans'; src: url('/__qmux/fonts/ValleySans-Variable.woff2') format('woff2'); font-style: normal; font-weight: 100 900; font-display: swap; }\
@font-face { font-family: 'Valley Sans'; src: url('/__qmux/fonts/ValleySans-VariableItalic.woff2') format('woff2'); font-style: italic; font-weight: 100 900; font-display: swap; }";

const DM_SANS_MARKDOWN_FONT_FACE_CSS: &str = "\
@font-face { font-family: 'DM Sans'; src: url('/__qmux/fonts/DMSans-Variable-LatinExt.woff2') format('woff2'); font-style: normal; font-weight: 100 1000; font-display: swap; unicode-range: U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF; }\
@font-face { font-family: 'DM Sans'; src: url('/__qmux/fonts/DMSans-Variable-Latin.woff2') format('woff2'); font-style: normal; font-weight: 100 1000; font-display: swap; unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD; }\
@font-face { font-family: 'DM Sans'; src: url('/__qmux/fonts/DMSans-VariableItalic-LatinExt.woff2') format('woff2'); font-style: italic; font-weight: 100 1000; font-display: swap; unicode-range: U+0100-02BA, U+02BD-02C5, U+02C7-02CC, U+02CE-02D7, U+02DD-02FF, U+0304, U+0308, U+0329, U+1D00-1DBF, U+1E00-1E9F, U+1EF2-1EFF, U+2020, U+20A0-20AB, U+20AD-20C0, U+2113, U+2C60-2C7F, U+A720-A7FF; }\
@font-face { font-family: 'DM Sans'; src: url('/__qmux/fonts/DMSans-VariableItalic-Latin.woff2') format('woff2'); font-style: italic; font-weight: 100 1000; font-display: swap; unicode-range: U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD; }";

fn markdown_font_face_css(font_id: Option<&str>, preview_token: &str) -> String {
    match font_id {
        Some("dm-sans") => DM_SANS_MARKDOWN_FONT_FACE_CSS.to_string(),
        Some("valley-sans") => VALLEY_SANS_MARKDOWN_FONT_FACE_CSS.to_string(),
        Some("anthropic-sans-text") => format!(
            "@font-face {{ font-family: 'Anthropic Sans Text'; src: url('/{preview_token}{LOCAL_BODY_FONT_PATH_PREFIX}AnthropicSansText-Regular.otf') format('opentype'); font-style: normal; font-weight: 400; font-display: swap; }}\
@font-face {{ font-family: 'Anthropic Sans Text'; src: url('/{preview_token}{LOCAL_BODY_FONT_PATH_PREFIX}AnthropicSansText-Italic.otf') format('opentype'); font-style: italic; font-weight: 400; font-display: swap; }}\
@font-face {{ font-family: 'Anthropic Sans Text'; src: url('/{preview_token}{LOCAL_BODY_FONT_PATH_PREFIX}AnthropicSansText-Bold.otf') format('opentype'); font-style: normal; font-weight: 700; font-display: swap; }}\
@font-face {{ font-family: 'Anthropic Sans Text'; src: url('/{preview_token}{LOCAL_BODY_FONT_PATH_PREFIX}AnthropicSansText-BoldItalic.otf') format('opentype'); font-style: italic; font-weight: 700; font-display: swap; }}"
        ),
        Some("inter") => format!(
            "@font-face {{ font-family: 'Inter'; src: url('/{preview_token}{LOCAL_BODY_FONT_PATH_PREFIX}Inter-Variable.ttf') format('truetype'); font-style: normal; font-weight: 100 900; font-display: swap; }}\
@font-face {{ font-family: 'Inter'; src: url('/{preview_token}{LOCAL_BODY_FONT_PATH_PREFIX}Inter-Italic-Variable.ttf') format('truetype'); font-style: italic; font-weight: 100 900; font-display: swap; }}"
        ),
        _ => String::new(),
    }
}

fn markdown_body_font(font_id: Option<&str>) -> &'static str {
    match font_id {
        Some("inter") => {
            "'Inter', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
        }
        Some("dm-sans") => {
            "'DM Sans', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
        }
        Some("anthropic-sans-text") => {
            "'Anthropic Sans Text', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
        }
        Some("valley-sans") => {
            "'Valley Sans', ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
        }
        _ => "ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif",
    }
}

/// Renders Markdown source into a standalone page. Raw HTML may pass through;
/// markdown_page_csp denies source-authored code and external connections.
fn render_markdown_page(
    path: &Path,
    source: &str,
    body_font_id: Option<&str>,
    preview_token: &str,
) -> String {
    use pulldown_cmark::{Options, Parser, html};

    let mut options = Options::empty();
    options.insert(Options::ENABLE_TABLES);
    options.insert(Options::ENABLE_STRIKETHROUGH);
    options.insert(Options::ENABLE_TASKLISTS);
    options.insert(Options::ENABLE_FOOTNOTES);

    let mut body = String::with_capacity(source.len() * 2);
    html::push_html(&mut body, Parser::new_ext(source, options));

    let title = escape_html(
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("Markdown"),
    );
    let markdown_page_css = MARKDOWN_PAGE_CSS
        .replace(
            "__QMUX_FONT_FACE__",
            &markdown_font_face_css(body_font_id, preview_token),
        )
        .replace("__QMUX_BODY_FONT__", markdown_body_font(body_font_id));
    let scroll_bridge = html_preview_scroll_bridge();
    format!(
        "<!doctype html>\n<html>\n<head>\n<meta charset=\"utf-8\">\n\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\n\
         <title>{title}</title>\n<style>{markdown_page_css}</style>\n</head>\n\
         <body>\n<main>\n{body}</main>\n{scroll_bridge}\n</body>\n</html>\n"
    )
}

fn render_source_page(path: &Path, source: &str) -> String {
    let title = escape_html(
        path.file_name()
            .and_then(|name| name.to_str())
            .unwrap_or("Text"),
    );
    let body = escape_html(source);
    let scroll_bridge = html_preview_scroll_bridge();
    format!(
        "<!doctype html>\n<html><head><meta charset=\"utf-8\">\
         <meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">\
         <title>{title}</title><style>\
         :root {{ color-scheme: light dark; }}\
         html, body {{ background: #ffffff; color: #1f2328; }}\
         body {{ margin: 0; }}\
         @media (prefers-color-scheme: dark) {{ html, body {{ background: #1e2227; color: #e2e6ea; }} }}\
         pre {{ margin: 0; padding: 1.5rem; white-space: pre-wrap; overflow-wrap: anywhere; \
         font: 13px/1.6 ui-monospace, SFMono-Regular, Menlo, monospace; }}\
         </style></head><body><main><pre><code>{body}</code></pre></main>\
         {scroll_bridge}</body></html>\n"
    )
}

/// Escapes text for interpolation into HTML.
fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            other => out.push(other),
        }
    }
    out
}

fn mime_type(path: &Path) -> String {
    let ext = path
        .extension()
        .and_then(|ext| ext.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let mime = match ext.as_str() {
        "html" | "htm" => "text/html; charset=utf-8",
        "css" => "text/css; charset=utf-8",
        "js" | "mjs" => "text/javascript; charset=utf-8",
        "json" => "application/json; charset=utf-8",
        "wasm" => "application/wasm",
        "svg" => "image/svg+xml",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "ico" => "image/x-icon",
        "woff" => "font/woff",
        "woff2" => "font/woff2",
        "ttf" => "font/ttf",
        "otf" => "font/otf",
        "pdf" => "application/pdf",
        "mp4" => "video/mp4",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "wav" => "audio/wav",
        "txt" | "log" | "md" | "markdown" | "csv" | "xml" | "yaml" | "yml" | "toml" => {
            "text/plain; charset=utf-8"
        }
        _ => "application/octet-stream",
    };
    mime.to_string()
}

/// Whether the protected browser surface has an explicit rendering type for a
/// local file. Unknown extensions stay `application/octet-stream`; navigating
/// the overlay to them would only trigger a download, so callers should reveal
/// those files in the OS file manager instead.
pub(crate) fn is_browser_previewable_path(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(qmux_proto::is_browser_preview_extension)
}

pub(crate) fn is_executable_preview_path(path: &Path) -> bool {
    let content_type = mime_type(path);
    content_type.starts_with("text/html") || content_type.starts_with("image/svg")
}

/// Percent-encodes a path, leaving `/` (the separator) and the RFC 3986 unreserved
/// set intact so the encoded form is a normal multi-segment URL path.
fn percent_encode_path(path: &str) -> String {
    let mut out = String::with_capacity(path.len());
    for byte in path.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~' | b'/') {
            out.push(byte as char);
        } else {
            out.push('%');
            out.push(hex_digit(byte >> 4));
            out.push(hex_digit(byte & 0x0f));
        }
    }
    out
}

fn percent_decode(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' => {
                if i + 2 >= bytes.len() {
                    return None;
                }
                let hi = hex_value(bytes[i + 1])?;
                let lo = hex_value(bytes[i + 2])?;
                out.push(hi << 4 | lo);
                i += 3;
            }
            other => {
                out.push(other);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn hex_digit(nibble: u8) -> char {
    match nibble {
        0..=9 => (b'0' + nibble) as char,
        _ => (b'A' + (nibble - 10)) as char,
    }
}

fn hex_value(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    include!(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../tests/nativeArtifactPreview.rs"
    ));
    use crate::state::{PaneBackend, PaneInfo, PaneKind, PaneRuntime, PaneStatus};
    use crate::workspace::{GroupInfo, WorkspaceScope};
    use portable_pty::{Child, ChildKiller, ExitStatus, PtySize, native_pty_system};
    use std::io;
    use std::sync::{Arc, Mutex};

    #[derive(Debug)]
    struct FakeChild;

    impl ChildKiller for FakeChild {
        fn kill(&mut self) -> io::Result<()> {
            Ok(())
        }

        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(FakeChild)
        }
    }

    impl Child for FakeChild {
        fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            Ok(None)
        }

        fn wait(&mut self) -> io::Result<ExitStatus> {
            Ok(ExitStatus::with_exit_code(0))
        }

        fn process_id(&self) -> Option<u32> {
            None
        }
    }

    #[test]
    fn file_content_csp_allows_base_urls_only_on_the_file_server_origin() {
        let csp = file_content_csp(12345);
        let base_uri = csp
            .split(';')
            .map(str::trim)
            .find(|directive| directive.starts_with("base-uri "))
            .unwrap();
        // Each native preview retains its own capability origin.
        assert_eq!(base_uri, "base-uri 'self'");
        assert!(csp.contains("connect-src 'self' https: wss:"), "{csp}");
        assert!(csp.contains("form-action 'none'"), "{csp}");
        assert!(markdown_page_csp(12345).contains("base-uri 'none'"));
    }

    #[test]
    fn markdown_page_csp_allows_only_the_scroll_bridge_script() {
        let csp = markdown_page_csp(12345);
        let script_hash = STANDARD.encode(Sha256::digest(HTML_PREVIEW_SCROLL_SCRIPT.as_bytes()));
        // Only the exact qmux-injected bridge may execute; scripts embedded in the
        // Markdown remain blocked because the policy still excludes unsafe-inline.
        assert!(
            csp.contains(&format!("script-src 'sha256-{script_hash}'")),
            "{csp}"
        );
        assert!(!csp.contains("script-src 'unsafe-inline'"), "{csp}");
        assert!(csp.contains("default-src 'none'"), "{csp}");
        assert!(csp.contains("style-src 'unsafe-inline'"), "{csp}");
        assert!(csp.contains("connect-src 'none'"), "{csp}");
        // The general file-content CSP, by contrast, still permits (contained) inline
        // script for self-hosted reports.
        assert!(file_content_csp(12345).contains("script-src 'unsafe-inline'"));
    }

    #[test]
    fn codex_visualization_page_reports_fragment_load_failures_generically() {
        let source = "<div id=\"visualization-source\">Ready</div>";
        let page = render_codex_inline_visualization_page(
            Path::new("/tmp/activity.fragment.html"),
            source,
            None,
            "test-token",
        );
        assert!(page.contains(source));
        assert!(page.contains("qmux-visualization-error"));
        assert!(page.contains("could not load one of its resources"));
        assert!(page.contains("unhandledrejection"));
        assert!(!page.contains("/tmp/activity.fragment.html"));
    }

    #[test]
    fn browser_previewability_is_an_explicit_mime_allowlist() {
        assert!(is_browser_previewable_path(Path::new("report.HTML")));
        assert!(is_browser_previewable_path(Path::new("notes.md")));
        assert!(is_browser_previewable_path(Path::new("diagram.svg")));
        assert!(is_executable_preview_path(Path::new("report.html")));
        assert!(is_executable_preview_path(Path::new("diagram.svg")));
        assert!(!is_executable_preview_path(Path::new("notes.md")));
        assert!(!is_browser_previewable_path(Path::new("release.dmg")));
        assert!(!is_browser_previewable_path(Path::new("installer.pkg")));
        assert!(!is_browser_previewable_path(Path::new("archive.zip")));
        assert!(!is_browser_previewable_path(Path::new("unknown")));
    }

    #[test]
    fn embedded_body_fonts_are_cacheable_and_cors_readable() {
        let response = embedded_font_response(DM_SANS_ROMAN_LATIN_PATH, false).unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, DM_SANS_ROMAN_LATIN);
        assert!(
            response
                .headers
                .contains(&("Content-Type".to_string(), "font/woff2".to_string()))
        );
        assert!(
            response
                .headers
                .contains(&("Access-Control-Allow-Origin".to_string(), "*".to_string()))
        );

        let head = embedded_font_response(DM_SANS_ITALIC_LATIN_EXT_PATH, true).unwrap();
        assert!(head.body.is_empty());
        assert!(head.headers.contains(&(
            "Content-Length".to_string(),
            DM_SANS_ITALIC_LATIN_EXT.len().to_string()
        )));

        let valley = embedded_font_response(VALLEY_SANS_ROMAN_PATH, false).unwrap();
        assert_eq!(valley.body, VALLEY_SANS_ROMAN);
        assert!(embedded_font_response("/__qmux/fonts/unknown.woff2", false).is_none());
    }

    #[test]
    fn local_body_fonts_are_allowlisted_and_cors_readable() {
        let base = non_temp_test_dir("local-body-font");
        std::fs::create_dir_all(&base).unwrap();
        let bytes = b"test font bytes";
        std::fs::write(base.join("AnthropicSans-Text-Regular-Static.otf"), bytes).unwrap();

        let response = local_body_font_response_in(
            "AnthropicSansText-Regular.otf",
            false,
            std::slice::from_ref(&base),
        )
        .unwrap();
        assert_eq!(response.status, 200);
        assert_eq!(response.body, bytes);
        assert!(
            response
                .headers
                .contains(&("Access-Control-Allow-Origin".to_string(), "*".to_string()))
        );
        assert!(local_body_font_response_in("../secret", false, &[base.clone()]).is_none());
        assert!(local_body_font_response_in("unknown.otf", false, &[base.clone()]).is_none());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn preview_origins_require_the_matching_capability_hostname() {
        let token = "a".repeat(64);
        assert!(is_preview_host(
            &format!("{}.localhost", "a".repeat(32)),
            &token
        ));
        for host in ["localhost", "127.0.0.1", "a.localhost", "evil.example"] {
            assert!(!is_preview_host(host, &token));
        }
        assert!(!is_preview_host(&preview_hostname(&token), &"b".repeat(64)));
        let unicode = format!("{}é", "a".repeat(31));
        assert!(!is_preview_host(&preview_hostname(&unicode), &unicode));
        assert!(preview_hostname(&token).split('.').next().unwrap().len() <= 63);
    }

    #[test]
    fn percent_round_trips_paths_with_spaces_and_specials() {
        let original = "/Users/x/my proj/réport (1).md";
        let encoded = percent_encode_path(original);
        assert!(!encoded.contains(' '));
        assert!(encoded.contains('/'));
        assert_eq!(percent_decode(&encoded).as_deref(), Some(original));
    }

    #[test]
    fn percent_decode_rejects_truncated_escapes() {
        assert!(percent_decode("%2").is_none());
        assert!(percent_decode("%zz").is_none());
    }

    #[test]
    fn parse_range_handles_open_closed_and_suffix() {
        assert_eq!(parse_range("bytes=0-99", 1000), Some((0, 99)));
        assert_eq!(parse_range("bytes=500-", 1000), Some((500, 999)));
        assert_eq!(parse_range("bytes=-100", 1000), Some((900, 999)));
        // End past the file is clamped.
        assert_eq!(parse_range("bytes=900-5000", 1000), Some((900, 999)));
        // Start past the end, or an empty file, is unsatisfiable.
        assert_eq!(parse_range("bytes=1000-", 1000), None);
        assert_eq!(parse_range("bytes=-10", 0), None);
    }

    #[test]
    fn cap_range_end_limits_a_single_response_to_the_inline_cap() {
        // An open-ended range over a large total is capped to `cap` bytes from start.
        assert_eq!(cap_range_end(0, 999, 100), 99);
        assert_eq!(cap_range_end(50, 999, 100), 149);
        // A range already within the cap is served whole.
        assert_eq!(cap_range_end(0, 40, 100), 40);
        // Clamping saturates near u64::MAX rather than overflowing.
        assert_eq!(cap_range_end(u64::MAX - 1, u64::MAX, 100), u64::MAX);
    }

    #[test]
    fn rendered_markdown_uses_safe_prose_typography_and_known_body_font_stacks() {
        let path = Path::new("doc.md");
        let source = "# Hello";
        assert_eq!(
            query_parameter(Some("raw=1&qmux-body-font=inter"), "qmux-body-font"),
            Some("inter")
        );

        let default_page = render_markdown_page(path, source, None, "test-token");
        assert!(default_page.contains("font-family: ui-sans-serif, system-ui"));
        assert!(default_page.contains("font-variant-ligatures: no-common-ligatures"));

        let selected_page =
            render_markdown_page(path, source, Some("anthropic-sans-text"), "test-token");
        assert!(selected_page.contains("font-family: 'Anthropic Sans Text', ui-sans-serif"));
        assert!(
            selected_page
                .contains("/test-token/__qmux/local-body-fonts/AnthropicSansText-Regular.otf")
        );
        assert!(!selected_page.contains("__QMUX_BODY_FONT__"));
        assert!(!selected_page.contains("ValleySans-Variable.woff2"));

        let dm_sans_page = render_markdown_page(path, source, Some("dm-sans"), "test-token");
        assert!(dm_sans_page.contains("font-family: 'DM Sans', ui-sans-serif"));
        assert!(dm_sans_page.contains("DMSans-Variable-Latin.woff2"));
        assert!(dm_sans_page.contains("DMSans-Variable-LatinExt.woff2"));
        assert!(dm_sans_page.contains("DMSans-VariableItalic-Latin.woff2"));
        assert!(dm_sans_page.contains("DMSans-VariableItalic-LatinExt.woff2"));
        assert!(!dm_sans_page.contains("__QMUX_BODY_FONT__"));
        assert!(!dm_sans_page.contains("__QMUX_FONT_FACE__"));

        let valley_page = render_markdown_page(path, source, Some("valley-sans"), "test-token");
        assert!(valley_page.contains("font-family: 'Valley Sans', ui-sans-serif"));
        assert!(valley_page.contains("ValleySans-Variable.woff2"));
        assert!(valley_page.contains("ValleySans-VariableItalic.woff2"));
        assert!(!valley_page.contains("__QMUX_BODY_FONT__"));
        assert!(!valley_page.contains("__QMUX_FONT_FACE__"));

        let unknown_page =
            render_markdown_page(path, source, Some("body{};color:red"), "test-token");
        assert!(unknown_page.contains("font-family: ui-sans-serif, system-ui"));
        assert!(!unknown_page.contains("body{};color:red"));
    }

    /// Issues a GET and returns the full response head (status line + headers) and body.
    fn http_get_full_with_headers(
        port: u16,
        path: &str,
        range: Option<&str>,
        headers: &[(&str, &str)],
    ) -> (String, Vec<u8>) {
        use std::io::{Read, Write};
        use std::net::TcpStream;
        let mut stream = TcpStream::connect((Ipv4Addr::LOCALHOST, port)).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let method_path = path;
        let token = path.trim_start_matches('/').split('/').next().unwrap();
        let mut request = format!(
            "GET {method_path} HTTP/1.1\r\nHost: {}:{port}\r\n",
            preview_hostname(token)
        );
        if let Some(range) = range {
            request.push_str(&format!("Range: {range}\r\n"));
        }
        for (name, value) in headers {
            request.push_str(&format!("{name}: {value}\r\n"));
        }
        request.push_str("\r\n");
        stream.write_all(request.as_bytes()).unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).unwrap();
        let split = raw
            .windows(4)
            .position(|w| w == b"\r\n\r\n")
            .map(|i| i + 4)
            .unwrap_or(raw.len());
        let head = String::from_utf8_lossy(&raw[..split]).to_string();
        (head, raw[split..].to_vec())
    }

    fn http_get_full(port: u16, path: &str, range: Option<&str>) -> (String, Vec<u8>) {
        http_get_full_with_headers(port, path, range, &[])
    }

    fn http_get(port: u16, path: &str, range: Option<&str>) -> (String, Vec<u8>) {
        let (head, body) = http_get_full(port, path, range);
        let status = head.lines().next().unwrap_or("").to_string();
        (status, body)
    }

    fn url_path(port: u16, token: &str, abs: &Path) -> String {
        file_url(port, token, abs)
            .strip_prefix(&format!("http://{}:{port}", preview_hostname(token)))
            .unwrap()
            .to_string()
    }

    /// Scratch space outside the production temp-directory allowlist, used by
    /// tests that need to distinguish a pane root from a forbidden sibling.
    fn non_temp_test_dir(label: &str) -> PathBuf {
        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target/qmux-file-server-tests")
            .join(format!("{label}-{}", std::process::id()))
    }

    #[test]
    fn filename_search_finds_nested_files_and_reports_ambiguity() {
        let base = non_temp_test_dir("filename-search");
        let _ = std::fs::remove_dir_all(&base);
        let project = base.join("project");
        let first = project.join("dev/vault-recovery-step.html");
        let second = project.join("design/vault-recovery-step.html");
        std::fs::create_dir_all(first.parent().unwrap()).unwrap();
        std::fs::create_dir_all(second.parent().unwrap()).unwrap();
        std::fs::write(&first, "first").unwrap();
        let roots = [project.clone()];

        let unique = find_filename_under_roots("vault-recovery-step.html", &roots, &[]);
        assert_eq!(unique.paths, vec![first.canonicalize().unwrap()]);
        assert!(!unique.incomplete);

        std::fs::write(&second, "second").unwrap();
        let multiple = find_filename_under_roots("vault-recovery-step.html", &roots, &[]);
        assert_eq!(
            multiple.paths,
            vec![
                second.canonicalize().unwrap(),
                first.canonicalize().unwrap()
            ]
        );
        assert!(!multiple.incomplete);
        assert!(
            find_filename_under_roots("../vault-recovery-step.html", &roots, &[])
                .paths
                .is_empty()
        );
        let _ = std::fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn filename_search_does_not_follow_symlinks_outside_roots() {
        let base = non_temp_test_dir("filename-search-symlinks");
        let _ = std::fs::remove_dir_all(&base);
        let project = base.join("project");
        let outside = base.join("outside");
        std::fs::create_dir_all(&project).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("preview.html"), "private").unwrap();
        std::os::unix::fs::symlink(&outside, project.join("linked-dir")).unwrap();
        std::os::unix::fs::symlink(outside.join("preview.html"), project.join("preview.html"))
            .unwrap();
        let matches = find_filename_under_roots("preview.html", &[project], &[]);
        assert!(matches.paths.is_empty());
        assert!(!matches.incomplete);
        let _ = std::fs::remove_dir_all(base);
    }

    /// Builds an `AppState` with a live pane scoped to `root`, matching the
    /// production invariant required before a pane file token may serve files.
    fn test_state(root: &Path, base: &Path, pane_id: &str) -> AppState {
        use crate::config::{
            AdapterConfigs, ClaudeAdapterConfig, CodexAdapterConfig, GrokAdapterConfig,
            MuseAdapterConfig, OpencodeAdapterConfig, QmuxConfig,
        };
        let config = QmuxConfig {
            remotes: Default::default(),
            workspace_root: base.join("state"),
            socket_path: base.join("x.sock"),
            adapters: AdapterConfigs {
                program_resume: Default::default(),
                pi: Default::default(),
                claude: ClaudeAdapterConfig {
                    binary: Some("claude".to_string()),
                },
                codex: CodexAdapterConfig {
                    binary: Some("codex".to_string()),
                },
                opencode: OpencodeAdapterConfig {
                    binary: Some("opencode".to_string()),
                },
                grok: GrokAdapterConfig {
                    binary: Some("grok".to_string()),
                },
                muse: MuseAdapterConfig {
                    binary: Some("muse".to_string()),
                },
                cursor: Default::default(),
                devin: Default::default(),
                antigravity: Default::default(),
                fx: Default::default(),
            },
            legacy_claude_binary: None,
            claude_plugin_dir: PathBuf::new(),
            opencode_plugin_dir: PathBuf::new(),
            pi_extension_dir: PathBuf::new(),
            cursor_plugin_dir: PathBuf::new(),
        };
        let state = AppState::new(config);
        state
            .insert_group_after(
                GroupInfo {
                    id: "group-1".to_string(),
                    name: "group-1".to_string(),
                    name_override: None,
                    dir: root.display().to_string(),
                    managed_dir: base.join("managed").display().to_string(),
                    base_repo: None,
                    base_ref: None,
                    parent_id: None,
                    created_at: 1,
                    collapsed: false,
                    scope: WorkspaceScope::Terminal,
                    imported_research_archive_id: None,
                    remote: None,
                    agents: Vec::new(),
                },
                None,
            )
            .unwrap();

        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        drop(pair.slave);
        state
            .insert_pane(PaneRuntime {
                info: PaneInfo {
                    id: pane_id.to_string(),
                    title: "Shell".to_string(),
                    last_osc_title: None,
                    kind: PaneKind::Shell,
                    agent_id: None,
                    group_id: "group-1".to_string(),
                    cwd: root.display().to_string(),
                    active_workspace: None,
                    remote_session: None,
                    remote_connection: None,
                    cols: 80,
                    rows: 24,
                    status: PaneStatus::Running,
                    last_active_at: 1,
                    recovered: false,
                    remote_client: None,
                    depth: 0,
                },
                backend: PaneBackend::HostPty(crate::state::HostPtyBackend {
                    child: Arc::new(Mutex::new(Box::new(FakeChild))),
                    master: Arc::new(Mutex::new(pair.master)),
                    writer: Arc::new(Mutex::new(Box::new(io::sink()))),
                    backlog: Default::default(),
                    native_surface: false,
                }),
                cwd_observation_seq: 0,
            })
            .unwrap();
        state
    }

    #[test]
    fn serves_files_under_root_with_range_and_blocks_the_rest() {
        let base = non_temp_test_dir("serve");
        let root = base.join("ws");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("hello.txt"), b"hello world").unwrap();
        std::fs::write(outside.join("secret.txt"), b"secret").unwrap();

        let state = test_state(&root, &base, "pane-1");
        let info = start_file_server(state.clone()).unwrap();
        let token = state.pane_file_token("pane-1").unwrap();

        let hello = std::fs::canonicalize(root.join("hello.txt")).unwrap();

        // Raw GET returns the file, with byte ranges into the original source.
        let raw_path = format!("{}?raw=1", url_path(info.port, &token, &hello));
        let (status, body) = http_get(info.port, &raw_path, None);
        assert!(status.contains("200"), "status: {status}");
        assert_eq!(body, b"hello world");

        // Range GET returns the requested slice with 206.
        let (status, body) = http_get(info.port, &raw_path, Some("bytes=0-4"));
        assert!(status.contains("206"), "status: {status}");
        assert_eq!(body, b"hello");

        // A file outside every root is forbidden (even though it exists).
        let (status, _) = http_get(
            info.port,
            &url_path(info.port, &token, &outside.join("secret.txt")),
            None,
        );
        assert!(status.contains("403"), "status: {status}");

        // An unknown token can't reach any file.
        let correct = url_path(info.port, &token, &hello);
        let wrong = format!(
            "/deadbeef{}",
            correct.strip_prefix(&format!("/{token}")).unwrap()
        );
        let (status, _) = http_get(info.port, &wrong, None);
        assert!(status.contains("403"), "status: {status}");

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn html_previews_include_the_scroll_bridge() {
        let base = non_temp_test_dir("html-scroll");
        let root = base.join("ws");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(root.join("page.html"), b"<!doctype html><p>hello</p>").unwrap();

        let state = test_state(&root, &base, "pane-html-scroll");
        let info = start_file_server(state.clone()).unwrap();
        let page = std::fs::canonicalize(root.join("page.html")).unwrap();
        let token = state
            .exact_file_preview_token("pane-html-scroll", &page)
            .unwrap();
        let (head, body) = http_get_full(info.port, &url_path(info.port, &token, &page), None);
        let body = String::from_utf8(body).unwrap();

        assert!(head.starts_with("HTTP/1.1 200"), "head: {head}");
        assert!(body.contains("<p>hello</p>"));
        assert!(body.contains("qmux-preview-scroll"));
        assert!(body.contains("qmux-preview-canvas"));

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn source_preview_escapes_source_without_reparsing() {
        for source in [
            "\n{\"z\":9007199254740993,\"z\":1e999,\"html\":\"</code></pre><script>alert(1)</script>&\"}",
            "{ incomplete JSON",
            "Plain text\n  indented\t<&>\n</code></pre><script>alert(1)</script>",
            "",
        ] {
            let page = render_source_page(Path::new("<data>.JSON"), source);
            assert!(page.contains("<title>&lt;data&gt;.JSON</title>"));
            assert!(page.contains(&format!("<code>{}</code>", escape_html(source))));
            assert!(!page.contains("<script>alert(1)</script>"));
            assert!(page.contains("prefers-color-scheme: dark"));
            assert!(page.contains("html, body { background: #ffffff; color: #1f2328; }"));
            assert!(page.contains("html, body { background: #1e2227; color: #e2e6ea; }"));
            assert!(page.contains("qmux-preview-scroll"));
        }
    }

    #[test]
    fn json_preview_supports_raw_ranges_and_head() {
        let base = std::env::temp_dir().join(format!("qmux-fs-json-{}", std::process::id()));
        let root = base.join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let source = b"{\"hello\": \"world\"}";
        let file = root.join("data.JSON");
        std::fs::write(&file, source).unwrap();
        let state = test_state(&root, &base, "pane-json");
        let token = state.pane_file_token("pane-json").unwrap();
        let path = url_path(0, &token, &std::fs::canonicalize(&file).unwrap());
        let mut request = RequestHead {
            method: "GET".into(),
            target: path.clone(),
            range: Some("bytes=0-4".into()),
            host: Some(preview_hostname(&token)),
            service_worker: false,
            fetch_dest: Some("iframe".into()),
        };
        let preview = build_response(&state, &request);
        assert_eq!(preview.status, 200);
        assert!(
            preview
                .headers
                .contains(&("Content-Type".into(), "text/html; charset=utf-8".into()))
        );
        assert!(String::from_utf8_lossy(&preview.body).contains("&quot;hello&quot;"));
        request.method = "HEAD".into();
        let head = build_response(&state, &request);
        assert_eq!(head.headers, preview.headers);
        assert!(head.body.is_empty());
        request.method = "GET".into();
        request.target = format!("{path}?raw=1");
        let range = build_response(&state, &request);
        assert_eq!(range.status, 206);
        assert_eq!(range.body, &source[..5]);
        request.range = None;
        let raw = build_response(&state, &request);
        assert_eq!(raw.status, 200);
        assert!(raw.headers.contains(&(
            "Content-Type".into(),
            "application/json; charset=utf-8".into()
        )));
        assert_eq!(raw.body, source);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn plain_text_previews_are_themed_and_support_raw_ranges_and_head() {
        let base = non_temp_test_dir("text-preview");
        let root = base.join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let source = "HANDOFF — notes\n  keep\twhitespace\n<script>alert(1)</script>&\n";
        let state = test_state(&root, &base, "pane-text");
        state.set_file_server(45678);
        let token = state.pane_file_token("pane-text").unwrap();

        for extension in ["txt", "TXT", "log", "csv", "xml", "yaml", "yml", "toml"] {
            let file = root.join(format!("notes.{extension}"));
            std::fs::write(&file, source).unwrap();
            let path = url_path(45678, &token, &file.canonicalize().unwrap());
            let mut request = RequestHead {
                method: "GET".into(),
                target: path.clone(),
                range: Some("bytes=0-4".into()),
                host: Some(preview_hostname(&token)),
                service_worker: false,
                fetch_dest: Some("iframe".into()),
            };
            let preview = build_response(&state, &request);
            assert_eq!(preview.status, 200);
            assert!(
                preview
                    .headers
                    .contains(&("Content-Type".into(), "text/html; charset=utf-8".into()))
            );
            assert!(
                preview
                    .headers
                    .contains(&("Content-Length".into(), preview.body.len().to_string()))
            );
            assert!(
                preview
                    .headers
                    .contains(&("Content-Security-Policy".into(), markdown_page_csp(45678)))
            );
            let page = String::from_utf8(preview.body).unwrap();
            assert!(page.contains(&format!("<code>{}</code>", escape_html(source))));
            assert!(!page.contains("<script>alert(1)</script>"));
            assert!(page.contains("background: #ffffff; color: #1f2328"));
            assert!(page.contains("background: #1e2227; color: #e2e6ea"));

            request.method = "HEAD".into();
            let head = build_response(&state, &request);
            assert_eq!(head.headers, preview.headers);
            assert!(head.body.is_empty());

            request.method = "GET".into();
            request.target = format!("{path}?raw=1");
            let range = build_response(&state, &request);
            assert_eq!(range.status, 206);
            assert_eq!(range.body, &source.as_bytes()[..5]);
            request.range = None;
            let raw = build_response(&state, &request);
            assert_eq!(raw.status, 200);
            assert!(
                raw.headers
                    .contains(&("Content-Type".into(), "text/plain; charset=utf-8".into()))
            );
            assert_eq!(raw.body, source.as_bytes());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn renders_markdown_as_html_unless_raw_is_requested() {
        let base = std::env::temp_dir().join(format!("qmux-fs-md-{}", std::process::id()));
        let root = base.join("ws");
        std::fs::create_dir_all(&root).unwrap();
        let source = "# Hello\n\nSome *text* in a table:\n\n| a | b |\n| - | - |\n| 1 | 2 |\n";
        std::fs::write(root.join("doc.md"), source).unwrap();

        let state = test_state(&root, &base, "pane-md");
        let info = start_file_server(state.clone()).unwrap();
        let token = state.pane_file_token("pane-md").unwrap();
        let doc = std::fs::canonicalize(root.join("doc.md")).unwrap();
        let path = url_path(info.port, &token, &doc);

        // A plain GET returns a rendered HTML page.
        let (head, body) = http_get_full(info.port, &path, None);
        let body_text = String::from_utf8(body).unwrap();
        assert!(head.starts_with("HTTP/1.1 200"), "head: {head}");
        assert!(head.contains("Content-Type: text/html"), "head: {head}");
        assert!(body_text.contains("<h1>Hello</h1>"), "body: {body_text}");
        assert!(body_text.contains("<table>"), "body: {body_text}");
        assert!(
            body_text.contains("qmux-preview-scroll"),
            "body: {body_text}"
        );

        // The display-font query reaches the standalone document and points its
        // user-installed face at the capability-protected local-font route.
        let (head, body) = http_get_full(
            info.port,
            &format!("{path}?qmux-body-font=anthropic-sans-text"),
            None,
        );
        let body_text = String::from_utf8(body).unwrap();
        assert!(head.starts_with("HTTP/1.1 200"), "head: {head}");
        assert!(body_text.contains("font-family: 'Anthropic Sans Text'"));
        assert!(body_text.contains(&format!(
            "/{token}/__qmux/local-body-fonts/AnthropicSansText-Regular.otf"
        )));

        // `?raw=1` opts out and serves the source as plain text.
        let (head, body) = http_get_full(info.port, &format!("{path}?raw=1"), None);
        assert!(head.starts_with("HTTP/1.1 200"), "head: {head}");
        assert!(head.contains("Content-Type: text/plain"), "head: {head}");
        assert_eq!(body, source.as_bytes());

        // Range on Markdown is ignored: the full rendered page comes back as a 200.
        let (head, body) = http_get_full(info.port, &path, Some("bytes=0-4"));
        assert!(head.starts_with("HTTP/1.1 200"), "head: {head}");
        assert!(
            String::from_utf8(body).unwrap().contains("<h1>Hello</h1>"),
            "range response should carry the full rendered page"
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolves_only_thread_scoped_codex_inline_visualizations() {
        let base =
            std::env::temp_dir().join(format!("qmux-fs-inline-vis-resolve-{}", std::process::id()));
        let root = base.join("visualizations");
        let thread = root
            .join("2026")
            .join("08")
            .join("08")
            .join("019fe2fe-2ef7-7aa2-a632-3f1d6d2bf391");
        std::fs::create_dir_all(&thread).unwrap();
        let visual = thread.join("artifact-tray-options.html");
        std::fs::write(&visual, "<div>preview</div>").unwrap();

        assert_eq!(
            resolve_codex_inline_visualization(
                &root,
                "019fe2fe-2ef7-7aa2-a632-3f1d6d2bf391",
                "artifact-tray-options.html",
            )
            .unwrap(),
            std::fs::canonicalize(&visual).unwrap()
        );
        assert!(
            resolve_codex_inline_visualization(
                &root,
                "019fe2fe-2ef7-7aa2-a632-3f1d6d2bf391",
                "../artifact.html",
            )
            .is_err()
        );
        assert!(resolve_codex_inline_visualization(&root, "../../other", "artifact.html").is_err());

        let duplicate = root
            .join("2026")
            .join("08")
            .join("09")
            .join("019fe2fe-2ef7-7aa2-a632-3f1d6d2bf391");
        std::fs::create_dir_all(&duplicate).unwrap();
        std::fs::write(duplicate.join("artifact-tray-options.html"), "duplicate").unwrap();
        assert!(
            resolve_codex_inline_visualization(
                &root,
                "019fe2fe-2ef7-7aa2-a632-3f1d6d2bf391",
                "artifact-tray-options.html",
            )
            .unwrap_err()
            .contains("ambiguous")
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolves_current_codex_visualization_references_only_under_approved_roots() {
        let base = std::env::temp_dir().join(format!(
            "qmux-fs-visualization-reference-{}",
            std::process::id()
        ));
        let workspace = base.join("workspaces");
        let designs = workspace.join("designs");
        let pane_root = base.join("pane");
        let outside = base.join("outside");
        for directory in [&designs, &pane_root, &outside] {
            std::fs::create_dir_all(directory).unwrap();
        }
        let durable = designs.join("activity/recent-activity.fragment.html");
        std::fs::create_dir_all(durable.parent().unwrap()).unwrap();
        std::fs::write(&durable, "<div>durable</div>").unwrap();
        let temporary = pane_root.join("chart.html");
        std::fs::write(&temporary, "<div>temporary</div>").unwrap();
        let secret = outside.join("secret.html");
        std::fs::write(&secret, "<div>secret</div>").unwrap();

        let shared = workspace.join("markdown-style-mockups/markdown-styles.html");
        std::fs::create_dir_all(shared.parent().unwrap()).unwrap();
        std::fs::write(&shared, "<div>shared workspace fragment</div>").unwrap();
        let pane_roots = vec![pane_root.clone()];
        assert_eq!(
            resolve_codex_visualization_reference(&workspace, &pane_roots, &shared).unwrap(),
            std::fs::canonicalize(&shared).unwrap()
        );
        // Authorization applies to the named HTML file, not arbitrary metadata.
        let metadata = workspace.join("state.json");
        std::fs::write(&metadata, "{}").unwrap();
        assert!(resolve_codex_visualization_reference(&workspace, &pane_roots, &metadata).is_err());
        let directory = workspace.join("directory.html");
        std::fs::create_dir_all(&directory).unwrap();
        assert!(
            resolve_codex_visualization_reference(&workspace, &pane_roots, &directory).is_err()
        );
        assert!(
            resolve_codex_visualization_reference(
                &workspace,
                &pane_roots,
                &workspace.join("../outside/secret.html")
            )
            .is_err()
        );
        #[cfg(unix)]
        {
            let escape = workspace.join("escape.html");
            std::os::unix::fs::symlink(&secret, &escape).unwrap();
            assert!(
                resolve_codex_visualization_reference(&workspace, &pane_roots, &escape).is_err()
            );
        }
        assert_eq!(
            resolve_codex_visualization_reference(&workspace, &pane_roots, &durable).unwrap(),
            std::fs::canonicalize(&durable).unwrap()
        );
        assert_eq!(
            resolve_codex_visualization_reference(&workspace, &pane_roots, &temporary).unwrap(),
            std::fs::canonicalize(&temporary).unwrap()
        );
        assert!(resolve_codex_visualization_reference(&workspace, &pane_roots, &secret).is_err());
        assert!(
            resolve_codex_visualization_reference(
                &workspace,
                &pane_roots,
                Path::new("relative.html")
            )
            .is_err()
        );
        assert!(
            resolve_codex_visualization_reference(
                &workspace,
                &pane_roots,
                &pane_root.join("chart.svg")
            )
            .is_err()
        );

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn outside_links_resolve_from_the_message_and_confirm_only_the_displayed_path() {
        use crate::{LocalLinkTarget, resolve_local_link_target, resolve_local_os_action_path};
        let base = non_temp_test_dir("outside-links");
        let project = base.join("project");
        let other = base.join("other");
        let docs = other.join("docs");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(&docs).unwrap();
        fs::write(other.join(".git"), "gitdir: example").unwrap();
        fs::write(project.join("report.html"), "wrong").unwrap();
        let report = docs.join("report.html");
        fs::write(&report, "right").unwrap();
        let state = test_state(&project, &base, "pane");
        state.set_file_server(8123);
        for (name, cwd) in [
            ("report.html", docs.to_str()),
            ("../other/docs/report.html", None),
            ("../docs/report.html", docs.to_str()),
            (report.to_str().unwrap(), None),
        ] {
            assert_eq!(
                resolve_local_os_action_path(&state, "pane", name, cwd).unwrap(),
                report
            );
            let target = resolve_local_link_target(&state, "pane", name, cwd).unwrap();
            let prompt = crate::open_local_link(&state, "pane", target, None).unwrap();
            assert_eq!(
                prompt,
                serde_json::json!({
                    "disposition": "outsidePreviewFolders", "path": report, "folder": other,
                })
            );
        }
        assert!(
            matches!(resolve_local_link_target(&state, "pane", "../other", None),
            Ok(LocalLinkTarget::Reveal(path)) if path == other)
        );
        assert_eq!(
            resolve_local_os_action_path(&state, "pane", "~/", docs.to_str()).unwrap(),
            dirs::home_dir().unwrap().canonicalize().unwrap()
        );
        assert!(
            state
                .outside_link_folder(&dirs::home_dir().unwrap().join("report.html"))
                .is_none()
        );
        assert!(
            state
                .outside_link_preview_token("pane", &report, Some(&base))
                .is_err()
        );
        assert!(
            state
                .outside_link_preview_token("missing", &report, None)
                .is_err()
        );
        assert!(
            state
                .outside_link_preview_token("pane", &other, None)
                .is_err()
        );
        let once = state
            .outside_link_preview_token("pane", &report, None)
            .unwrap();
        assert!(state.exact_file_for_preview_token(&once).is_some());
        assert!(!state.preview_click_approved("pane", &report));
        #[cfg(unix)]
        {
            fs::remove_file(&report).unwrap();
            std::os::unix::fs::symlink(project.join("report.html"), &report).unwrap();
            assert!(
                state
                    .outside_link_preview_token("pane", &report, Some(&other))
                    .is_err()
            );
            assert!(resolve_file_request_path(&state, &once, &report, None).is_none());
        }
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn outside_folder_approval_only_suppresses_prompts_for_this_panes_clicks() {
        use crate::{LocalLinkTarget, resolve_local_link_target};
        let base = non_temp_test_dir("approved-links");
        let project = base.join("project");
        let other = base.join("other");
        let report = other.join("docs/report.html");
        let asset = other.join("assets/app.js");
        let outside = base.join("other-extra.md");
        fs::create_dir_all(&project).unwrap();
        fs::create_dir_all(report.parent().unwrap()).unwrap();
        fs::create_dir_all(other.join(".git")).unwrap();
        fs::create_dir_all(asset.parent().unwrap()).unwrap();
        for path in [&report, &asset, &outside] {
            fs::write(path, "test").unwrap();
        }
        let state = test_state(&project, &base, "pane");
        state.set_file_server(8123);
        let token = state
            .outside_link_preview_token("pane", &report, Some(&other))
            .unwrap();
        let info = state.artifact_preview_info(&token).unwrap();
        assert!(info.session_only && !info.remembered && !info.settings.allow_network);
        assert!(state.preview_click_approved("pane", &asset));
        assert!(!state.preview_click_approved("another-pane", &asset));
        assert!(
            matches!(resolve_local_link_target(&state, "pane", "../other/assets/app.js", None),
            Ok(LocalLinkTarget::Preview(target)) if target.sandbox && target.path.as_ref() == Some(&asset))
        );
        assert!(matches!(
            resolve_local_link_target(&state, "pane", "../other-extra.md", None),
            Ok(LocalLinkTarget::OutsidePreviewFolders(_))
        ));
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&outside, other.join("linked.md")).unwrap();
            assert!(
                matches!(resolve_local_link_target(&state, "pane", "../other/linked.md", None),
                Ok(LocalLinkTarget::OutsidePreviewFolders(path)) if path == outside)
            );
        }
        assert!(resolve_under_roots(&asset, &state.pane_file_search_roots("pane")).is_none());
        assert!(
            crate::control_socket::resolve_browser_target(
                &state,
                "pane",
                asset.to_str().unwrap(),
                None
            )
            .is_err()
        );
        assert!(
            resolve_file_request_path(
                &state,
                &state.pane_file_token("pane").unwrap(),
                &asset,
                None
            )
            .is_none()
        );
        assert!(resolve_file_request_path(&state, &token, &report, None).is_some());
        assert!(resolve_file_request_path(&state, &token, &asset, Some("script")).is_none());
        state.record_blocked_preview_asset(&token, &asset);
        assert_eq!(
            state.artifact_preview_info(&token).unwrap().suggested_root,
            Some(other.clone())
        );
        assert!(
            state
                .configure_artifact_preview(
                    &token,
                    crate::artifact_preview::Settings {
                        static_site: true,
                        site_root: Some(base.clone()),
                        ..Default::default()
                    },
                    false,
                )
                .is_err()
        );
        let site_url = state
            .configure_artifact_preview(
                &token,
                crate::artifact_preview::Settings {
                    static_site: true,
                    site_root: Some(other.clone()),
                    ..Default::default()
                },
                true,
            )
            .unwrap();
        let site = state
            .artifact_policy_token(&url::Url::parse(&site_url).unwrap())
            .unwrap();
        assert!(resolve_file_request_path(&state, &site, &asset, Some("script")).is_some());
        assert!(resolve_file_request_path(&state, &site, &outside, None).is_none());
        assert!(
            !crate::persistence::load_preferences(&state.config().workspace_root)
                .unwrap()
                .artifact_preview_folders
                .contains_key(report.parent().unwrap().to_str().unwrap())
        );
        state.remove_pane("pane").unwrap();
        assert!(!state.preview_click_approved("pane", &asset));
        assert!(state.exact_file_for_preview_token(&site).is_none());
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn static_site_suggests_only_the_shared_project_folder_and_requires_approval() {
        use crate::artifact_preview::Settings;
        let base = non_temp_test_dir("site-suggestion");
        let project = base.join("project");
        let root = project.join("multitool");
        let source = root.join("dev/app-surface.html");
        for name in [
            "dev/app-surface.html",
            "dev/frame.js",
            "ui/styles.css",
            "ui/src/app.css",
            "vendor/lib.js",
            "assets/icon.png",
            ".hidden/app.js",
            "private.env",
        ] {
            let file = root.join(name);
            fs::create_dir_all(file.parent().unwrap()).unwrap();
            fs::write(file, "test").unwrap();
        }
        fs::write(base.join("outside.js"), "test").unwrap();
        let state = test_state(&project, &base, "pane");
        state.set_file_server(12345);
        let token = state.exact_file_preview_token("pane", &source).unwrap();
        let get = |token: &str, path: &Path| {
            build_response(
                &state,
                &RequestHead {
                    method: "GET".into(),
                    target: url_path(0, token, path),
                    range: None,
                    host: Some(preview_hostname(token)),
                    fetch_dest: Some("style".into()),
                    service_worker: false,
                },
            )
            .status
        };
        for path in [
            base.join("outside.js"),
            root.join(".hidden/app.js"),
            root.join("private.env"),
            root.join("dev/frame.js"),
            root.join("ui/styles.css"),
            root.join("ui/src/app.css"),
        ] {
            assert_eq!(get(&token, &path), 403);
        }
        let info = state.artifact_preview_info(&token).unwrap();
        assert_eq!(info.blocked_assets, 3);
        assert!(info.blocked_styles_and_scripts);
        assert_eq!(info.blocked_paths, ["dev/", "ui/"]);
        assert_eq!(info.suggested_root.as_ref(), Some(&root));
        let site = |site_root| Settings {
            static_site: true,
            site_root,
            ..Default::default()
        };
        assert!(
            state
                .configure_artifact_preview(&token, site(Some(project.clone())), false)
                .is_err()
        );
        let configure = |token, settings| {
            let url = state
                .configure_artifact_preview(token, settings, true)
                .unwrap();
            state
                .artifact_policy_token(&tauri::Url::parse(&url).unwrap())
                .unwrap()
        };
        assert_eq!(get(&token, &root.join("assets/icon.png")), 403);
        assert_eq!(get(&token, &root.join("vendor/lib.js")), 403);
        let info = state.artifact_preview_info(&token).unwrap();
        assert_eq!(info.blocked_assets, 5);
        assert_eq!(info.blocked_paths, ["assets/", "dev/", "ui/"]);
        let narrow = configure(&token, site(None));
        assert_eq!(get(&narrow, &root.join("dev/frame.js")), 200);
        assert_eq!(get(&narrow, &root.join("ui/styles.css")), 403);
        assert_eq!(
            state
                .artifact_preview_info(&narrow)
                .unwrap()
                .suggested_root
                .as_ref(),
            Some(&root)
        );
        let wide = configure(&narrow, site(Some(root.clone())));
        assert_eq!(get(&wide, &root.join("ui/styles.css")), 200);
        assert_eq!(get(&wide, &base.join("outside.js")), 403);
        assert_eq!(get(&wide, &root.join(".hidden/app.js")), 403);
        assert_eq!(
            state.artifact_preview_info(&wide).unwrap().blocked_assets,
            0
        );
        let other = root.join("dev/other.html");
        fs::write(&other, "test").unwrap();
        let saved = state.exact_file_preview_token("pane", &other).unwrap();
        assert_eq!(get(&saved, &root.join("ui/styles.css")), 200);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn static_site_policy_filters_assets_rotates_origins_and_remembers_folder() {
        use crate::artifact_preview::Settings;
        let base = non_temp_test_dir("static-site");
        let _ = fs::remove_dir_all(&base);
        let root = base.join("site");
        fs::create_dir_all(root.join(".private")).unwrap();
        let source = root.join("index.html");
        fs::write(&source, "<link rel=stylesheet href=./style.css>").unwrap();
        for name in [
            "style.css",
            "app.js",
            "worker.mjs",
            "font.woff2",
            "photo.png",
            "app.wasm",
            "data.json",
            "secrets.env",
            "source.ts",
            "app.js.map",
            ".private/key.js",
            "other.html",
        ] {
            fs::write(root.join(name), "test").unwrap();
        }
        fs::write(base.join("outside.js"), "secret").unwrap();
        let state = test_state(&root, &base, "static-pane");
        state.set_file_server(12345);
        let old = state
            .exact_file_preview_token("static-pane", &source)
            .unwrap();
        let mut request = RequestHead {
            method: "GET".into(),
            target: url_path(0, &old, &root.join("style.css")),
            range: None,
            host: Some(preview_hostname(&old)),
            fetch_dest: Some("style".into()),
            service_worker: false,
        };
        assert_eq!(build_response(&state, &request).status, 403);
        assert_eq!(state.artifact_preview_info(&old).unwrap().blocked_assets, 1);
        request.target = "/app.js".into();
        assert_ne!(build_response(&state, &request).status, 200);
        assert_eq!(state.artifact_preview_info(&old).unwrap().blocked_assets, 2);
        let settings = Settings {
            static_site: true,
            ..Default::default()
        };
        let next = state
            .configure_artifact_preview(&old, settings.clone(), true)
            .unwrap();
        assert!(state.exact_file_for_preview_token(&old).is_some());
        let token = state
            .artifact_policy_token(&tauri::Url::parse(&next).unwrap())
            .unwrap();
        request.host = Some(preview_hostname(&token));
        request.target = "/".into();
        assert_eq!(build_response(&state, &request).status, 200);
        assert!(state.exact_file_for_preview_token(&old).is_none());
        for name in [
            "style.css",
            "app.js",
            "worker.mjs",
            "font.woff2",
            "photo.png",
            "app.wasm",
            "data.json",
            "other.html",
        ] {
            request.target = format!("/{name}");
            let response = build_response(&state, &request);
            assert_eq!(response.status, 200, "{name}");
            let csp = &response
                .headers
                .iter()
                .find(|(name, _)| name == "Content-Security-Policy")
                .unwrap()
                .1;
            // Static sites always receive network access.
            assert!(csp.contains("https:"));
            assert!(csp.contains("wss:"));
        }
        for name in [
            "secrets.env",
            "source.ts",
            "app.js.map",
            ".private/key.js",
            "../outside.js",
            "%2e%2e/outside.js",
        ] {
            request.target = format!("/{name}");
            assert_eq!(build_response(&state, &request).status, 403, "{name}");
        }
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(base.join("outside.js"), root.join("escape.js")).unwrap();
            request.target = "/escape.js".into();
            assert_eq!(build_response(&state, &request).status, 403);
            std::os::unix::fs::symlink(root.join(".private/key.js"), root.join("hidden.js"))
                .unwrap();
            request.target = "/hidden.js".into();
            assert_eq!(build_response(&state, &request).status, 403);
        }
        let second = root.join("second.html");
        fs::write(&second, "second").unwrap();
        let second_token = state
            .exact_file_preview_token("static-pane", &second)
            .unwrap();
        assert_eq!(
            state.preview_settings(&second_token),
            Some(Settings {
                static_site: true,
                allow_json: true,
                allow_network: true,
                site_root: None,
            })
        );
        let next = state
            .configure_artifact_preview(
                &token,
                Settings {
                    static_site: true,
                    allow_json: true,
                    allow_network: true,
                    site_root: None,
                },
                false,
            )
            .unwrap();
        let token = state
            .artifact_policy_token(&tauri::Url::parse(&next).unwrap())
            .unwrap();
        request.host = Some(preview_hostname(&token));
        request.target = "/data.json".into();
        request.fetch_dest = Some("empty".into());
        let response = build_response(&state, &request);
        assert_eq!(response.status, 200);
        assert!(
            response
                .headers
                .iter()
                .any(|(name, value)| name == "Content-Security-Policy" && value.contains("https:"))
        );
        assert!(!state.artifact_preview_info(&token).unwrap().remembered);
        // A single file never reads JSON, even if a caller asks for it.
        let next = state
            .configure_artifact_preview(
                &token,
                Settings {
                    allow_json: true,
                    ..Default::default()
                },
                false,
            )
            .unwrap();
        let token = state
            .artifact_policy_token(&tauri::Url::parse(&next).unwrap())
            .unwrap();
        assert_eq!(state.preview_settings(&token), Some(Settings::default()));
        request.host = Some(preview_hostname(&token));
        request.target = url_path(0, &token, &root.join("app.js"));
        assert_eq!(build_response(&state, &request).status, 403);
        let strict = state
            .strict_file_preview_token("static-pane", &source)
            .unwrap();
        assert!(state.artifact_preview_info(&strict).is_none());
        assert!(
            state
                .configure_artifact_preview(
                    &strict,
                    Settings {
                        static_site: true,
                        ..Default::default()
                    },
                    false
                )
                .is_err()
        );
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn artifact_preview_reports_current_page_and_revokes_superseded_grants() {
        use crate::artifact_preview::Settings;
        let base = non_temp_test_dir("static-site-follow-ups");
        let _ = fs::remove_dir_all(&base);
        let root = base.join("site");
        fs::create_dir_all(&root).unwrap();
        let source = root.join("index.html");
        let other = root.join("other.html");
        fs::write(&source, "index").unwrap();
        fs::write(&other, "other").unwrap();
        let state = test_state(&root, &base, "follow-pane");
        state.set_file_server(12345);
        let token = state
            .exact_file_preview_token("follow-pane", &source)
            .unwrap();
        let mut request = RequestHead {
            method: "GET".into(),
            target: "/missing.css".into(),
            range: None,
            host: Some(preview_hostname(&token)),
            fetch_dest: Some("style".into()),
            service_worker: false,
        };
        assert_eq!(build_response(&state, &request).status, 404);
        request.target = url_path(0, &token, &root.join("missing.css"));
        assert_eq!(build_response(&state, &request).status, 403);
        assert_eq!(
            state.artifact_preview_info(&token).unwrap().blocked_assets,
            0
        );

        let visualization = state
            .visualization_preview_token("follow-pane", &source)
            .unwrap();
        assert_ne!(visualization, token);
        assert!(state.artifact_preview_info(&visualization).is_none());
        assert!(
            state
                .preview_settings(&visualization)
                .unwrap()
                .allow_network
        );

        let next = state
            .configure_artifact_preview(
                &token,
                Settings {
                    static_site: true,
                    ..Default::default()
                },
                false,
            )
            .unwrap();
        let site = state
            .artifact_policy_token(&tauri::Url::parse(&next).unwrap())
            .unwrap();
        let other_url = tauri::Url::parse(&file_url(12345, &site, &other)).unwrap();
        assert_eq!(
            state
                .artifact_preview_info_for_url(&other_url)
                .unwrap()
                .source,
            fs::canonicalize(&other).unwrap().to_string_lossy()
        );
        let root_relative = tauri::Url::parse(&format!(
            "http://{}:12345/other.html",
            preview_hostname(&site)
        ))
        .unwrap();
        assert_eq!(
            state
                .artifact_preview_info_for_url(&root_relative)
                .unwrap()
                .source,
            fs::canonicalize(&other).unwrap().to_string_lossy()
        );

        let reopened = state
            .exact_file_preview_token("follow-pane", &source)
            .unwrap();
        assert_ne!(reopened, site);
        assert!(state.exact_file_for_preview_token(&site).is_none());
        assert!(state.exact_file_for_preview_token(&visualization).is_some());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn artifact_preview_serves_folder_indexes_and_reports_blocked_network() {
        use crate::artifact_preview::{CSP_REPORT_PATH, Settings};
        let base = non_temp_test_dir("static-site-index");
        let _ = fs::remove_dir_all(&base);
        let root = base.join("site");
        fs::create_dir_all(root.join("docs")).unwrap();
        let source = root.join("index.html");
        fs::write(&source, "index").unwrap();
        fs::write(root.join("docs/index.html"), "docs").unwrap();
        let state = test_state(&root, &base, "index-pane");
        state.set_file_server(12345);
        let token = state
            .exact_file_preview_token("index-pane", &source)
            .unwrap();
        let mut request = RequestHead {
            method: "GET".into(),
            target: url_path(0, &token, &source),
            range: None,
            host: Some(preview_hostname(&token)),
            fetch_dest: Some("document".into()),
            service_worker: false,
        };
        let response = build_response(&state, &request);
        assert!(response.headers.iter().any(|(name, value)| {
            name == "Content-Security-Policy"
                && value.ends_with(&format!("; report-uri {CSP_REPORT_PATH}"))
        }));
        assert!(!state.artifact_preview_info(&token).unwrap().network_blocked);
        let report = RequestHead {
            method: "POST".into(),
            target: CSP_REPORT_PATH.into(),
            range: None,
            host: Some(format!("{}:12345", preview_hostname(&token))),
            fetch_dest: None,
            service_worker: false,
        };
        assert_eq!(build_response(&state, &report).status, 204);
        assert!(state.artifact_preview_info(&token).unwrap().network_blocked);

        let pending = state
            .configure_artifact_preview(&token, Settings::default(), false)
            .unwrap();
        let pending = state
            .artifact_policy_token(&tauri::Url::parse(&pending).unwrap())
            .unwrap();
        let next = state
            .configure_artifact_preview(
                &token,
                Settings {
                    static_site: true,
                    ..Default::default()
                },
                false,
            )
            .unwrap();
        assert!(state.exact_file_for_preview_token(&pending).is_none());
        let site = state
            .artifact_policy_token(&tauri::Url::parse(&next).unwrap())
            .unwrap();
        assert!(!state.artifact_preview_info(&site).unwrap().network_blocked);
        request.host = Some(preview_hostname(&site));
        request.target = "/docs".into();
        let response = build_response(&state, &request);
        assert_eq!(response.status, 301);
        assert!(
            response
                .headers
                .iter()
                .any(|(name, value)| name == "Location" && value == "/docs/")
        );
        assert!(state.exact_file_for_preview_token(&token).is_none());
        request.target = "/docs/".into();
        let response = build_response(&state, &request);
        assert_eq!(response.status, 200);
        assert!(String::from_utf8_lossy(&response.body).contains("docs"));
        assert!(!response.headers.iter().any(|(name, value)| {
            name == "Content-Security-Policy" && value.contains("report-uri")
        }));
        request.target = "/".into();
        assert!(String::from_utf8_lossy(&build_response(&state, &request).body).contains("index"));
        assert_eq!(build_response(&state, &report).status, 204);
        assert!(!state.artifact_preview_info(&site).unwrap().network_blocked);
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn bundles_allow_raw_resources_but_enforce_host_scope_and_worker_policy() {
        let base = non_temp_test_dir("bundle-policy");
        let root = base.join("bundle");
        fs::create_dir_all(&root).unwrap();
        let source = root.join("index.html");
        fs::write(&source, "<!doctype html><p>bundle</p>").unwrap();
        fs::write(root.join("data.json"), "{\"ok\":true}").unwrap();
        fs::write(root.join("worker.js"), "postMessage(1)").unwrap();
        fs::write(base.join("outside.json"), "private").unwrap();
        let state = test_state(&root, &base, "bundle-pane");
        let token = state
            .bundle_file_preview_token("bundle-pane", &source, &root)
            .unwrap();
        state.set_file_server(12345);
        let root_relative = tauri::Url::parse(&format!(
            "http://{}:12345/data.json",
            preview_hostname(&token)
        ))
        .unwrap();
        assert_eq!(
            resolve_preview_url(&state, &root_relative).unwrap(),
            fs::canonicalize(root.join("data.json")).unwrap()
        );
        let mut wrong_port = root_relative.clone();
        wrong_port.set_port(Some(54321)).unwrap();
        assert!(resolve_preview_url(&state, &wrong_port).is_err());
        let source_url = tauri::Url::parse(&file_url(12345, &token, &source)).unwrap();
        assert_eq!(
            resolve_preview_url(&state, &source_url).unwrap(),
            fs::canonicalize(&source).unwrap()
        );
        let mut request = RequestHead {
            method: "GET".into(),
            target: "/data.json".into(),
            range: None,
            host: Some(preview_hostname(&token)),
            fetch_dest: Some("empty".into()),
            service_worker: false,
        };
        let response = build_response(&state, &request);
        assert_eq!(response.status, 200);
        assert_eq!(response.body, b"{\"ok\":true}");
        assert!(response.headers.contains(&(
            "Content-Type".into(),
            "application/json; charset=utf-8".into()
        )));
        request.target = "/worker.js".into();
        request.fetch_dest = Some("worker".into());
        let worker = build_response(&state, &request);
        assert_eq!(worker.status, 200);
        let csp = &worker
            .headers
            .iter()
            .find(|(name, _)| name == "Content-Security-Policy")
            .unwrap()
            .1;
        assert!(csp.contains("connect-src 'self' https: wss:"));
        assert!(!csp.contains("sandbox"));
        request.service_worker = true;
        assert_eq!(build_response(&state, &request).status, 403);
        request.service_worker = false;
        request.target = "/../outside.json".into();
        assert_eq!(build_response(&state, &request).status, 403);
        request.target = url_path(0, &token, &source);
        request.host = Some("127.0.0.1".into());
        assert_eq!(build_response(&state, &request).status, 403);
        request.host = Some(preview_hostname(&token));
        request.target = format!("/{}{}", "f".repeat(64), source.display());
        assert_eq!(build_response(&state, &request).status, 403);
        let _ = fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn safe_open_rejects_replaced_symlinks_and_special_files() {
        use std::os::unix::fs::symlink;
        let base = fs::canonicalize(std::env::temp_dir())
            .unwrap()
            .join(format!("qmux-safe-open-{}", std::process::id()));
        fs::create_dir_all(base.join("bundle")).unwrap();
        let source = base.join("bundle/data.txt");
        fs::write(&source, "allowed").unwrap();
        fs::write(base.join("outside.txt"), "outside").unwrap();
        let canonical = fs::canonicalize(&source).unwrap();
        assert!(open_authorized_file(&canonical).is_ok());
        fs::remove_file(&source).unwrap();
        symlink(base.join("outside.txt"), &source).unwrap();
        assert!(open_authorized_file(&canonical).is_err());
        fs::remove_file(&source).unwrap();
        let fifo = std::ffi::CString::new(source.to_str().unwrap()).unwrap();
        // SAFETY: fifo is a valid C path and the mode is a permission bitmask.
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert!(open_authorized_file(&canonical).is_err());
        fs::rename(base.join("bundle"), base.join("old-bundle")).unwrap();
        symlink(&base, base.join("bundle")).unwrap();
        assert!(open_authorized_file(&base.join("bundle/outside.txt")).is_err());
        let _ = fs::remove_dir_all(base);
    }

    #[cfg(unix)]
    #[test]
    fn replaced_bundle_root_cannot_redirect_the_grant() {
        use std::os::unix::fs::symlink;
        let base = non_temp_test_dir("bundle-root-swap");
        let root = base.join("bundle");
        let outside = base.join("outside");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&outside).unwrap();
        let source = root.join("index.html");
        fs::write(&source, "allowed").unwrap();
        fs::write(outside.join("secret.json"), "private").unwrap();
        let state = test_state(&root, &base, "swap-pane");
        let token = state
            .bundle_file_preview_token("swap-pane", &source, &root)
            .unwrap();
        fs::rename(&root, base.join("old-bundle")).unwrap();
        symlink(&outside, &root).unwrap();
        assert!(
            resolve_file_request_path(&state, &token, &root.join("secret.json"), Some("empty"))
                .is_none()
        );
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn strict_snapshot_token_cannot_inherit_local_pane_roots() {
        let base = non_temp_test_dir("strict-snapshot");
        let root = base.join("ws");
        fs::create_dir_all(&root).unwrap();
        let source = root.join("report.html");
        let sibling = root.join("secret.js");
        fs::write(&source, "hello").unwrap();
        fs::write(&sibling, "secret").unwrap();
        let state = test_state(&root, &base, "strict-pane");
        let token = state
            .strict_file_preview_token("strict-pane", &source)
            .unwrap();
        assert!(resolve_file_request_path(&state, &token, &source, None).is_some());
        assert!(resolve_file_request_path(&state, &token, &sibling, Some("script")).is_none());
        let ordinary = state
            .exact_file_preview_token("strict-pane", &source)
            .unwrap();
        // Strict snapshots cannot share a capability with a configurable local preview.
        assert_ne!(token, ordinary);
        assert!(state.artifact_preview_info(&token).is_none());
        assert!(state.artifact_preview_info(&ordinary).is_some());
        assert!(resolve_file_request_path(&state, &ordinary, &sibling, Some("script")).is_none());
        state.revoke_snapshot_preview(&fs::canonicalize(&source).unwrap());
        assert!(resolve_file_request_path(&state, &token, &source, None).is_none());
        let _ = fs::remove_dir_all(base);
    }

    #[test]
    fn exact_preview_token_cannot_read_sibling_documents_or_typed_assets() {
        let base = non_temp_test_dir("inline-vis");
        let root = base.join("ws");
        let visuals = base.join("private-visuals");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&visuals).unwrap();
        let visual = visuals.join("preview.html");
        let sibling = visuals.join("other.html");
        let stylesheet = root.join("preview.css");
        let script = root.join("preview.js");
        let text = root.join("notes.txt");
        std::fs::write(&visual, "<div class=\"card\">preview</div>").unwrap();
        std::fs::write(&sibling, "private sibling").unwrap();
        std::fs::write(&stylesheet, ".card { color: green; }").unwrap();
        std::fs::write(&script, "document.body.dataset.ready = 'true';").unwrap();
        std::fs::write(&text, "private notes").unwrap();

        let state = test_state(&root, &base, "pane-vis");
        let canonical = state.grant_pane_file_preview("pane-vis", &visual).unwrap();
        let info = start_file_server(state.clone()).unwrap();
        state.set_file_server(info.port);
        let token = state
            .exact_file_preview_token("pane-vis", &canonical)
            .unwrap();
        let path = format!(
            "{}?codex-inline-vis=1",
            url_path(info.port, &token, &canonical)
        );
        let (head, body) = http_get_full(info.port, &path, None);
        let body = String::from_utf8(body).unwrap();
        assert!(head.starts_with("HTTP/1.1 200"), "head: {head}");
        assert!(head.contains("Content-Security-Policy"), "head: {head}");
        assert!(head.contains("script-src 'unsafe-inline'"), "head: {head}");
        assert!(body.starts_with("<!doctype html>"), "body: {body}");
        assert!(body.contains("--background:"), "body: {body}");
        assert!(body.contains("<div class=\"card\">preview</div>"));

        let (status, _) = http_get(info.port, &url_path(info.port, &token, &sibling), None);
        assert!(status.contains("403"), "status: {status}");

        for (path, destination) in [
            (&stylesheet, "style"),
            (&script, "script"),
            (&text, "empty"),
        ] {
            let (head, _) = http_get_full_with_headers(
                info.port,
                &url_path(info.port, &token, path),
                None,
                &[("Sec-Fetch-Dest", destination)],
            );
            assert!(head.starts_with("HTTP/1.1 403"), "head: {head}");
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn tokenized_url_paths_resolve_only_authorized_source_files() {
        let base = non_temp_test_dir("external-source");
        let root = base.join("ws");
        let outside = base.join("outside");
        let granted_dir = base.join("private-visuals");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&granted_dir).unwrap();
        let report = root.join("report with spaces.html");
        let secret = outside.join("secret.html");
        let granted = granted_dir.join("visual.html");
        std::fs::write(&report, "report").unwrap();
        std::fs::write(&secret, "secret").unwrap();
        std::fs::write(&granted, "visual").unwrap();

        let state = test_state(&root, &base, "pane-external");
        let token = state.pane_file_token("pane-external").unwrap();
        let report = std::fs::canonicalize(report).unwrap();
        let secret = std::fs::canonicalize(secret).unwrap();
        let granted = state
            .grant_pane_file_preview("pane-external", &granted)
            .unwrap();

        assert_eq!(
            resolve_tokenized_file_path(&state, &url_path(8123, &token, &report)).unwrap(),
            report
        );
        assert_eq!(
            resolve_tokenized_file_path(&state, &url_path(8123, &token, &granted)).unwrap(),
            granted
        );
        assert!(resolve_tokenized_file_path(&state, &url_path(8123, &token, &secret)).is_err());
        assert!(resolve_tokenized_file_path(&state, &url_path(8123, "unknown", &report)).is_err());

        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn resolve_under_roots_blocks_traversal_outside_roots() {
        let base = std::env::temp_dir().join(format!("qmux-fs-{}", std::process::id()));
        let root = base.join("root");
        let outside = base.join("outside");
        std::fs::create_dir_all(&root).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(root.join("ok.txt"), b"ok").unwrap();
        std::fs::write(outside.join("secret.txt"), b"secret").unwrap();

        let roots = vec![root.clone()];
        assert!(resolve_under_roots(&root.join("ok.txt"), &roots).is_some());
        // A path that resolves outside every root is rejected, including via `..`.
        assert!(resolve_under_roots(&outside.join("secret.txt"), &roots).is_none());
        assert!(resolve_under_roots(&root.join("../outside/secret.txt"), &roots).is_none());

        let _ = std::fs::remove_dir_all(&base);
    }
}
