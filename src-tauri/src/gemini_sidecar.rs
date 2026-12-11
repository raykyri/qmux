use crate::events::QmuxEvent;
use crate::persistence::{load_preferences, update_preferences};
use crate::side_branch::{
    DEFAULT_GEMINI_MODEL, FrozenPrefixBlob, ParentTranscriptTurn, SideBranch, SideBranchError,
    SideBranchErrorKind, SideBranchMessage, SideBranchRole, SideBranchSummary, SideBranchToolTrace,
    build_l1_system_instruction, build_l2_workspace_snapshot, canonicalize_l3_turns,
    compute_prefix_hash, delete_branch_cascade, derive_branch_title, estimate_prefix_tokens,
    load_branches, load_prefix_blob, migrate_branch_scope, mutate_branches, new_id, now_ms,
    recover_orphaned_placeholders, save_prefix_blob,
};
use crate::side_branch_tools::{execute_read_only_tool, gemini_tool_declarations};
use crate::state::AppState;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const GEMINI_API_BASE: &str = "https://generativelanguage.googleapis.com/v1beta";
#[cfg(target_os = "macos")]
const KEYCHAIN_SERVICE: &str = "app.qmux.gemini-api";
#[cfg(target_os = "macos")]
const KEYCHAIN_ACCOUNT: &str = "api-key";

const EXPLICIT_CACHE_TOKEN_THRESHOLD: usize = 32_000;
const EXPLICIT_CACHE_MIN_TOKENS: usize = 4_096;
const EXPLICIT_CACHE_TTL_SECS: u64 = 900;
const EXPLICIT_CACHE_REFRESH_WINDOW_SECS: u64 = 180;
const MAX_TOOL_ROUNDS: usize = 8;

#[derive(Clone, Debug)]
struct ExplicitCacheEntry {
    name: String,
    expires_at: Instant,
}

#[derive(Clone)]
struct ActiveRun {
    run_id: u64,
    cancel: Arc<AtomicBool>,
}

static RUN_SEQ: AtomicU64 = AtomicU64::new(1);
static EXPLICIT_CACHE: LazyLock<Mutex<HashMap<(String, String), ExplicitCacheEntry>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static ACTIVE_RUNS: LazyLock<Mutex<HashMap<String, ActiveRun>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static SCOPE_REDIRECTS: LazyLock<Mutex<HashMap<String, String>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
static LAST_AUTH_ERROR: LazyLock<Mutex<Option<String>>> = LazyLock::new(|| Mutex::new(None));
static SHARED_HTTP_CLIENT: LazyLock<Result<reqwest::Client, String>> = LazyLock::new(|| {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(15))
        .build()
        .map_err(|err| format!("failed to initialize HTTP client: {err}"))
});

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GeminiKeySource {
    Keychain,
    Env,
    None,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeminiConfigStatus {
    pub configured: bool,
    pub source: GeminiKeySource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub env_var_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub masked_hint: Option<String>,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_auth_error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GeminiTestResult {
    pub ok: bool,
    pub model: String,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<SideBranchError>,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateSideBranchRequest {
    pub scope_key: String,
    pub pane_id: Option<String>,
    pub workspace_cwd: Option<String>,
    pub parent_branch_id: Option<String>,
    pub anchor_turn_key: String,
    pub anchor_turn_index: usize,
    pub anchor_quote: Option<String>,
    pub parent_turns: Vec<ParentTranscriptTurn>,
    pub prompt: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendSideBranchMessageRequest {
    pub scope_key: String,
    pub pane_id: Option<String>,
    pub branch_id: String,
    pub prompt: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetrySideBranchRequest {
    pub scope_key: String,
    pub pane_id: Option<String>,
    pub branch_id: String,
    pub message_id: String,
}

#[cfg(target_os = "macos")]
fn keychain_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT)
        .map_err(|err| format!("failed to access macOS Keychain: {err}"))
}

#[cfg(target_os = "macos")]
fn load_keychain_key() -> Result<Option<String>, String> {
    match keychain_entry()?.get_password() {
        Ok(raw) => {
            let trimmed = raw.trim().to_string();
            Ok(if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            })
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(err) => Err(format!(
            "failed to read Gemini key from macOS Keychain: {err}"
        )),
    }
}

#[cfg(not(target_os = "macos"))]
fn load_keychain_key() -> Result<Option<String>, String> {
    Ok(None)
}

#[cfg(target_os = "macos")]
fn save_keychain_key(key: &str) -> Result<(), String> {
    keychain_entry()?
        .set_password(key)
        .map_err(|err| format!("failed to save Gemini key to macOS Keychain: {err}"))
}

#[cfg(not(target_os = "macos"))]
fn save_keychain_key(_key: &str) -> Result<(), String> {
    Err("Secure Gemini API key storage requires macOS Keychain or GEMINI_API_KEY.".to_string())
}

#[cfg(target_os = "macos")]
fn delete_keychain_key() -> Result<(), String> {
    match keychain_entry()?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(err) => Err(format!(
            "failed to remove Gemini key from macOS Keychain: {err}"
        )),
    }
}

#[cfg(not(target_os = "macos"))]
fn delete_keychain_key() -> Result<(), String> {
    Ok(())
}

fn env_api_key() -> Option<(String, &'static str)> {
    for var in ["GEMINI_API_KEY", "GOOGLE_API_KEY"] {
        if let Ok(val) = std::env::var(var) {
            let trimmed = val.trim().to_string();
            if !trimmed.is_empty() {
                return Some((trimmed, var));
            }
        }
    }
    None
}

fn resolve_api_key() -> (Option<String>, GeminiKeySource, Option<&'static str>) {
    if let Ok(Some(key)) = load_keychain_key() {
        return (Some(key), GeminiKeySource::Keychain, None);
    }
    if let Some((key, var_name)) = env_api_key() {
        return (Some(key), GeminiKeySource::Env, Some(var_name));
    }
    (None, GeminiKeySource::None, None)
}

pub fn mask_api_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 8 {
        return "••••••••".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}••••••••{tail}")
}

/// Normalizes and validates a Gemini model identifier so user input can never
/// break URL path structure or inject query/fragment characters.
pub fn normalize_model_id(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let stripped = trimmed.strip_prefix("models/").unwrap_or(trimmed).trim();
    if stripped.is_empty() {
        return Ok(DEFAULT_GEMINI_MODEL.to_string());
    }
    if stripped.len() > 128
        || !stripped
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return Err(
            "Model name may only contain letters, numbers, hyphens, underscores, and dots."
                .to_string(),
        );
    }
    Ok(stripped.to_string())
}

fn configured_model(workspace_root: &Path) -> String {
    load_preferences(workspace_root)
        .ok()
        .and_then(|prefs| prefs.side_branch_gemini_model)
        .and_then(|m| normalize_model_id(&m).ok())
        .unwrap_or_else(|| DEFAULT_GEMINI_MODEL.to_string())
}

fn get_last_auth_error() -> Option<String> {
    LAST_AUTH_ERROR
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .clone()
}

fn set_last_auth_error(err: Option<String>) {
    *LAST_AUTH_ERROR.lock().unwrap_or_else(|p| p.into_inner()) = err;
}

pub fn build_gemini_status(workspace_root: &Path) -> GeminiConfigStatus {
    let (key, source, env_var) = resolve_api_key();
    let masked_hint = match (&key, source) {
        (Some(k), GeminiKeySource::Keychain) => Some(mask_api_key(k)),
        _ => None,
    };
    GeminiConfigStatus {
        configured: key.is_some(),
        source,
        env_var_name: env_var.map(str::to_string),
        masked_hint,
        model: configured_model(workspace_root),
        last_auth_error: get_last_auth_error(),
    }
}

fn shared_http_client() -> Result<reqwest::Client, String> {
    SHARED_HTTP_CLIENT.clone()
}

/// Classifies Gemini REST API HTTP errors into structured recovery kinds.
pub fn classify_gemini_http_error(
    status: u16,
    body: &str,
    retry_after_header: Option<&str>,
    model: &str,
) -> SideBranchError {
    let parsed: Option<Value> = serde_json::from_str(body).ok();
    let api_message = parsed
        .as_ref()
        .and_then(|v| v.pointer("/error/message"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let api_status = parsed
        .as_ref()
        .and_then(|v| v.pointer("/error/status"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let lower = format!("{api_message} {api_status} {body}").to_lowercase();

    if status == 401
        || lower.contains("api_key_invalid")
        || lower.contains("api key not valid")
        || lower.contains("api key expired")
        || lower.contains("invalid api key")
    {
        return SideBranchError {
            kind: SideBranchErrorKind::AuthRejected,
            message: if api_message.is_empty() {
                "Gemini API key was rejected.".to_string()
            } else {
                api_message
            },
            retry_after_sec: None,
            model: Some(model.to_string()),
        };
    }

    let explicit_tier_msg = lower.contains("paid tier")
        || lower.contains("free tier")
        || lower.contains("requires a paid")
        || lower.contains("billing must be enabled")
        || lower.contains("enable billing");

    // Standard 429 quota messages often say "check your plan and billing details"
    // even on paid accounts, so only treat 429 as PaidTierRequired on explicit
    // free-tier/paid-tier language; reserve generic "billing" matching for 403/400.
    if explicit_tier_msg || ((status == 403 || status == 400) && lower.contains("billing")) {
        return SideBranchError {
            kind: SideBranchErrorKind::PaidTierRequired,
            message: if api_message.is_empty() {
                format!("{model} requires a paid Gemini API key.")
            } else {
                api_message
            },
            retry_after_sec: None,
            model: Some(model.to_string()),
        };
    }

    if status == 429 || api_status == "RESOURCE_EXHAUSTED" {
        let retry_after_sec = parse_retry_after(retry_after_header, parsed.as_ref());
        return SideBranchError {
            kind: SideBranchErrorKind::RateLimited,
            message: if api_message.is_empty() {
                "Gemini rate limit reached.".to_string()
            } else {
                api_message
            },
            retry_after_sec,
            model: Some(model.to_string()),
        };
    }

    if status == 404 || api_status == "NOT_FOUND" {
        return SideBranchError {
            kind: SideBranchErrorKind::ModelNotFound,
            message: if api_message.is_empty() {
                format!("Model {model} wasn't found.")
            } else {
                api_message
            },
            retry_after_sec: None,
            model: Some(model.to_string()),
        };
    }

    if status == 403 {
        return SideBranchError {
            kind: SideBranchErrorKind::AuthRejected,
            message: if api_message.is_empty() {
                "Gemini API key was rejected (403).".to_string()
            } else {
                api_message
            },
            retry_after_sec: None,
            model: Some(model.to_string()),
        };
    }

    SideBranchError {
        kind: SideBranchErrorKind::ApiError,
        message: if api_message.is_empty() {
            format!("Gemini API returned HTTP {status}.")
        } else {
            api_message
        },
        retry_after_sec: None,
        model: Some(model.to_string()),
    }
}

fn parse_retry_after(header: Option<&str>, parsed_body: Option<&Value>) -> Option<u64> {
    if let Some(raw) = header {
        if let Ok(sec) = raw.trim().parse::<u64>() {
            return Some(sec.clamp(1, 300));
        }
    }
    if let Some(details) = parsed_body
        .and_then(|v| v.pointer("/error/details"))
        .and_then(Value::as_array)
    {
        for detail in details {
            if let Some(delay) = detail.get("retryDelay").and_then(Value::as_str) {
                if let Some(sec_str) = delay.strip_suffix('s') {
                    if let Ok(sec) = sec_str.trim().parse::<f64>() {
                        return Some((sec.ceil() as u64).clamp(1, 300));
                    }
                }
            }
        }
    }
    None
}

pub fn should_promote_explicit_cache(sibling_count: usize, est_prefix_tokens: usize) -> bool {
    if est_prefix_tokens < EXPLICIT_CACHE_MIN_TOKENS {
        return false;
    }
    sibling_count >= 2 || est_prefix_tokens >= EXPLICIT_CACHE_TOKEN_THRESHOLD
}

/// Incremental UTF-8 safe SSE line parser for `streamGenerateContent?alt=sse`.
#[derive(Default)]
pub struct SseParser {
    buf: Vec<u8>,
}

impl SseParser {
    pub fn push_chunk(&mut self, bytes: &[u8]) -> Vec<String> {
        self.buf.extend_from_slice(bytes);
        let mut events = Vec::new();
        while let Some(pos) = self.buf.iter().position(|&b| b == b'\n') {
            let mut line_bytes = self.buf.drain(..=pos).collect::<Vec<u8>>();
            if line_bytes.ends_with(b"\n") {
                line_bytes.pop();
            }
            if line_bytes.ends_with(b"\r") {
                line_bytes.pop();
            }
            let line = String::from_utf8_lossy(&line_bytes);
            if let Some(data) = line.strip_prefix("data:") {
                let trimmed = data.trim();
                if !trimmed.is_empty() && trimmed != "[DONE]" {
                    events.push(trimmed.to_string());
                }
            }
        }
        events
    }

    pub fn flush(&mut self) -> Vec<String> {
        if self.buf.is_empty() {
            return Vec::new();
        }
        let leftover = std::mem::take(&mut self.buf);
        let line = String::from_utf8_lossy(&leftover);
        if let Some(data) = line.strip_prefix("data:") {
            let trimmed = data.trim();
            if !trimmed.is_empty() && trimmed != "[DONE]" {
                return vec![trimmed.to_string()];
            }
        }
        Vec::new()
    }
}

fn emit_side_branch_event(
    app: &AppHandle,
    event_type: &str,
    pane_id: Option<&str>,
    payload: Value,
) {
    let event = QmuxEvent::new(event_type, pane_id.map(str::to_string), None, payload);
    let _ = app.emit("qmux-event", event);
}

fn register_run(branch_id: &str) -> ActiveRun {
    let run = ActiveRun {
        run_id: RUN_SEQ.fetch_add(1, Ordering::Relaxed),
        cancel: Arc::new(AtomicBool::new(false)),
    };
    let mut map = ACTIVE_RUNS.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(prev) = map.insert(branch_id.to_string(), run.clone()) {
        prev.cancel.store(true, Ordering::SeqCst);
    }
    run
}

fn has_active_run(branch_id: &str) -> bool {
    let map = ACTIVE_RUNS.lock().unwrap_or_else(|p| p.into_inner());
    map.contains_key(branch_id)
}

fn record_scope_redirect(from_scope: &str, to_scope: &str) {
    if from_scope == to_scope {
        return;
    }
    let mut map = SCOPE_REDIRECTS.lock().unwrap_or_else(|p| p.into_inner());
    map.insert(from_scope.to_string(), to_scope.to_string());
}

fn resolve_scope_key(scope_key: &str) -> String {
    let map = SCOPE_REDIRECTS.lock().unwrap_or_else(|p| p.into_inner());
    let mut current = scope_key;
    for _ in 0..8 {
        match map.get(current) {
            Some(next) if next != current => current = next.as_str(),
            _ => break,
        }
    }
    current.to_string()
}

fn is_active_run(branch_id: &str, run_id: u64) -> bool {
    let map = ACTIVE_RUNS.lock().unwrap_or_else(|p| p.into_inner());
    map.get(branch_id)
        .map(|r| r.run_id == run_id)
        .unwrap_or(false)
}

fn unregister_run(branch_id: &str, run_id: u64) -> bool {
    let mut map = ACTIVE_RUNS.lock().unwrap_or_else(|p| p.into_inner());
    if map
        .get(branch_id)
        .map(|r| r.run_id == run_id)
        .unwrap_or(false)
    {
        map.remove(branch_id);
        true
    } else {
        false
    }
}

/// Shared L2 + L3 prefix contents. Intentionally excludes branch-specific
/// `anchor_quote` so sibling branches forked from the same turn share a single
/// implicit/explicit cache entry cleanly.
fn build_l2_l3_contents(prefix: &FrozenPrefixBlob) -> Vec<Value> {
    let mut contents = Vec::new();
    let mut context_sections = Vec::new();
    if !prefix.l2_snapshot.trim().is_empty() {
        context_sections.push(format!(
            "[Workspace Snapshot]\n{}",
            prefix.l2_snapshot.trim()
        ));
    }
    if !prefix.l3_turns.is_empty() {
        let mut transcript_buf = String::from("[Parent Transcript Up To Fork Point]\n");
        for (idx, turn) in prefix.l3_turns.iter().enumerate() {
            transcript_buf.push_str(&format!(
                "Turn {} ({}):\n{}\n\n",
                idx + 1,
                turn.role,
                turn.text
            ));
        }
        context_sections.push(transcript_buf);
    }

    if !context_sections.is_empty() {
        contents.push(json!({
            "role": "user",
            "parts": [{ "text": context_sections.join("\n\n") }]
        }));
        contents.push(json!({
            "role": "model",
            "parts": [{ "text": "Understood. I have the frozen workspace snapshot and parent transcript context up to the fork point." }]
        }));
    }
    contents
}

/// Builds L4 branch turns, prepending any branch-specific `anchor_quote` onto
/// the first user turn and coalescing consecutive same-role turns so empty
/// failed/cancelled replies never violate Gemini's alternating-role contract.
fn build_l4_contents(messages: &[SideBranchMessage], anchor_quote: Option<&str>) -> Vec<Value> {
    let mut turns: Vec<(&'static str, String)> = Vec::new();
    let mut quote_remaining = anchor_quote
        .map(str::trim)
        .filter(|q| !q.is_empty())
        .map(str::to_string);

    for msg in messages {
        if msg.error.is_some()
            && msg.role == SideBranchRole::Assistant
            && msg.text.trim().is_empty()
        {
            continue;
        }
        let trimmed = msg.text.trim();
        if trimmed.is_empty() {
            continue;
        }
        let role = match msg.role {
            SideBranchRole::User => "user",
            SideBranchRole::Assistant => "model",
        };
        let mut text = trimmed.to_string();
        if role == "user" {
            if let Some(q) = quote_remaining.take() {
                text = format!("[Selected Passage]\n{q}\n\n{text}");
            }
        }
        if let Some((last_role, last_text)) = turns.last_mut() {
            if *last_role == role {
                last_text.push_str("\n\n");
                last_text.push_str(&text);
                continue;
            }
        }
        turns.push((role, text));
    }

    turns
        .into_iter()
        .map(|(role, text)| {
            json!({
                "role": role,
                "parts": [{ "text": text }]
            })
        })
        .collect()
}

async fn ensure_explicit_cache(
    client: &reqwest::Client,
    api_key: &str,
    model: &str,
    prefix: &FrozenPrefixBlob,
    l1_system: &str,
    l1_tools: &Value,
    sibling_count: usize,
) -> Option<String> {
    let tools_str = l1_tools.to_string();
    let est_tokens =
        estimate_prefix_tokens(l1_system, &tools_str, &prefix.l2_snapshot, &prefix.l3_turns);
    if !should_promote_explicit_cache(sibling_count, est_tokens) {
        return None;
    }

    let key = (prefix.prefix_hash.clone(), model.to_string());
    let existing = {
        let map = EXPLICIT_CACHE.lock().unwrap_or_else(|p| p.into_inner());
        map.get(&key).cloned()
    };

    if let Some(entry) = existing {
        let now = Instant::now();
        if entry.expires_at > now {
            if entry.expires_at.saturating_duration_since(now)
                < Duration::from_secs(EXPLICIT_CACHE_REFRESH_WINDOW_SECS)
            {
                let patch_url = format!("{GEMINI_API_BASE}/{}?updateMask=ttl", entry.name);
                match client
                    .patch(&patch_url)
                    .header("x-goog-api-key", api_key)
                    .timeout(Duration::from_secs(10))
                    .json(&json!({ "ttl": format!("{EXPLICIT_CACHE_TTL_SECS}s") }))
                    .send()
                    .await
                {
                    Ok(resp) if resp.status().is_success() => {
                        let mut map = EXPLICIT_CACHE.lock().unwrap_or_else(|p| p.into_inner());
                        map.insert(
                            key,
                            ExplicitCacheEntry {
                                name: entry.name.clone(),
                                expires_at: Instant::now()
                                    + Duration::from_secs(EXPLICIT_CACHE_TTL_SECS),
                            },
                        );
                        return Some(entry.name);
                    }
                    _ => {
                        evict_explicit_cache(&prefix.prefix_hash, model);
                    }
                }
            } else {
                return Some(entry.name);
            }
        }
    }

    let prefix_contents = build_l2_l3_contents(prefix);
    let url = format!("{GEMINI_API_BASE}/cachedContents");
    let body = json!({
        "model": format!("models/{model}"),
        "systemInstruction": { "parts": [{ "text": l1_system }] },
        "tools": l1_tools,
        "contents": prefix_contents,
        "ttl": format!("{EXPLICIT_CACHE_TTL_SECS}s"),
    });
    let resp = client
        .post(&url)
        .header("x-goog-api-key", api_key)
        .timeout(Duration::from_secs(15))
        .json(&body)
        .send()
        .await
        .ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let val: Value = resp.json().await.ok()?;
    let name = val.get("name").and_then(Value::as_str)?.to_string();
    let mut map = EXPLICIT_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    map.insert(
        key,
        ExplicitCacheEntry {
            name: name.clone(),
            expires_at: Instant::now() + Duration::from_secs(EXPLICIT_CACHE_TTL_SECS),
        },
    );
    Some(name)
}

fn evict_explicit_cache(prefix_hash: &str, model: &str) {
    let mut map = EXPLICIT_CACHE.lock().unwrap_or_else(|p| p.into_inner());
    map.remove(&(prefix_hash.to_string(), model.to_string()));
}

#[derive(Debug)]
struct PendingToolCall {
    id: Option<String>,
    name: String,
    args: Value,
}

#[derive(Default)]
struct RoundStreamOutput {
    model_parts: Vec<Value>,
    tool_calls: Vec<PendingToolCall>,
    stream_error: Option<SideBranchError>,
    emitted_text: bool,
}

async fn run_gemini_turn(
    app: AppHandle,
    workspace_root: PathBuf,
    scope_key: String,
    pane_id: Option<String>,
    branch_id: String,
    assistant_msg_id: String,
    run: ActiveRun,
) {
    let result = run_gemini_turn_inner(
        &app,
        &workspace_root,
        &scope_key,
        pane_id.as_deref(),
        &branch_id,
        &assistant_msg_id,
        &run,
    )
    .await;

    // If a newer retry superseded this run, drop our stale completion so we
    // never overwrite the active retry's placeholder or stream state.
    let still_owner = unregister_run(&branch_id, run.run_id);
    if !still_owner {
        return;
    }

    let final_scope = resolve_scope_key(&scope_key);

    match result {
        Ok(final_message) => {
            let _ = mutate_branches(&workspace_root, &final_scope, |branches| {
                if let Some(branch) = branches.iter_mut().find(|b| b.id == branch_id) {
                    if let Some(msg) = branch
                        .messages
                        .iter_mut()
                        .find(|m| m.id == assistant_msg_id)
                    {
                        *msg = final_message.clone();
                    } else {
                        branch.messages.push(final_message.clone());
                    }
                    branch.updated_at_ms = now_ms();
                }
                Ok(())
            });
            emit_side_branch_event(
                &app,
                "sideBranch.done",
                pane_id.as_deref(),
                json!({
                    "scopeKey": final_scope,
                    "branchId": branch_id,
                    "message": final_message,
                }),
            );
        }
        Err((err, partial_text, tool_calls)) => {
            if err.kind == SideBranchErrorKind::AuthRejected {
                set_last_auth_error(Some(err.message.clone()));
            }
            let failed_msg = SideBranchMessage {
                id: assistant_msg_id.clone(),
                role: SideBranchRole::Assistant,
                text: partial_text.clone(),
                tool_calls: tool_calls.clone(),
                created_at_ms: now_ms(),
                error: Some(err.clone()),
            };
            let _ = mutate_branches(&workspace_root, &final_scope, |branches| {
                if let Some(branch) = branches.iter_mut().find(|b| b.id == branch_id) {
                    if let Some(msg) = branch
                        .messages
                        .iter_mut()
                        .find(|m| m.id == assistant_msg_id)
                    {
                        *msg = failed_msg.clone();
                    } else {
                        branch.messages.push(failed_msg.clone());
                    }
                    branch.updated_at_ms = now_ms();
                }
                Ok(())
            });
            emit_side_branch_event(
                &app,
                "sideBranch.error",
                pane_id.as_deref(),
                json!({
                    "scopeKey": final_scope,
                    "branchId": branch_id,
                    "messageId": assistant_msg_id,
                    "error": err,
                    "partialText": partial_text,
                    "toolCalls": tool_calls,
                }),
            );
        }
    }
}

async fn run_gemini_turn_inner(
    app: &AppHandle,
    workspace_root: &Path,
    scope_key: &str,
    pane_id: Option<&str>,
    branch_id: &str,
    assistant_msg_id: &str,
    run: &ActiveRun,
) -> Result<SideBranchMessage, (SideBranchError, String, Vec<SideBranchToolTrace>)> {
    let model = configured_model(workspace_root);
    let (Some(api_key), _, _) = resolve_api_key() else {
        return Err((
            SideBranchError {
                kind: SideBranchErrorKind::Unconfigured,
                message: "No Gemini API key is configured.".to_string(),
                retry_after_sec: None,
                model: Some(model),
            },
            String::new(),
            Vec::new(),
        ));
    };

    let effective_scope = resolve_scope_key(scope_key);
    let all_branches = load_branches(workspace_root, &effective_scope).map_err(|e| {
        (
            SideBranchError {
                kind: SideBranchErrorKind::ApiError,
                message: e,
                retry_after_sec: None,
                model: Some(model.clone()),
            },
            String::new(),
            Vec::new(),
        )
    })?;

    let branch = all_branches
        .iter()
        .find(|b| b.id == branch_id)
        .cloned()
        .ok_or_else(|| {
            (
                SideBranchError {
                    kind: SideBranchErrorKind::ApiError,
                    message: "Side branch no longer exists.".to_string(),
                    retry_after_sec: None,
                    model: Some(model.clone()),
                },
                String::new(),
                Vec::new(),
            )
        })?;

    let sibling_count = all_branches
        .iter()
        .filter(|b| b.prefix_hash == branch.prefix_hash)
        .count();

    let client = shared_http_client().map_err(|e| {
        (
            SideBranchError {
                kind: SideBranchErrorKind::NetworkError,
                message: e,
                retry_after_sec: None,
                model: Some(model.clone()),
            },
            String::new(),
            Vec::new(),
        )
    })?;

    let prefix_blob = load_prefix_blob(workspace_root, &branch).map_err(|e| {
        (
            SideBranchError {
                kind: SideBranchErrorKind::ApiError,
                message: e,
                retry_after_sec: None,
                model: Some(model.clone()),
            },
            String::new(),
            Vec::new(),
        )
    })?;

    let l1_system = build_l1_system_instruction();
    let l1_tools = gemini_tool_declarations();
    let mut cached_name = ensure_explicit_cache(
        &client,
        &api_key,
        &model,
        &prefix_blob,
        l1_system,
        &l1_tools,
        sibling_count,
    )
    .await;

    // Only include conversation history BEFORE the target assistant message
    // so retrying an older failed turn never leaks future messages as context.
    let history_msgs: Vec<SideBranchMessage> = branch
        .messages
        .iter()
        .take_while(|m| m.id != assistant_msg_id)
        .cloned()
        .collect();
    let mut l4_contents = build_l4_contents(&history_msgs, branch.anchor_quote.as_deref());
    let prefix_contents = build_l2_l3_contents(&prefix_blob);

    let mut accumulated_text = String::new();
    let mut tool_traces: Vec<SideBranchToolTrace> = Vec::new();
    let root_cwd = branch.workspace_cwd.as_deref().map(PathBuf::from);

    for round in 0..=MAX_TOOL_ROUNDS {
        if run.cancel.load(Ordering::SeqCst) || !is_active_run(branch_id, run.run_id) {
            break;
        }

        let mut used_cache_retry = false;
        let round_out: RoundStreamOutput = loop {
            let url = format!("{GEMINI_API_BASE}/models/{model}:streamGenerateContent?alt=sse");
            let payload = if let Some(ref cache_name) = cached_name {
                json!({
                    "cachedContent": cache_name,
                    "contents": l4_contents,
                })
            } else {
                let mut combined = prefix_contents.clone();
                combined.extend(l4_contents.clone());
                json!({
                    "systemInstruction": { "parts": [{ "text": l1_system }] },
                    "tools": l1_tools,
                    "contents": combined,
                })
            };

            let resp = match client
                .post(&url)
                .header("x-goog-api-key", &api_key)
                .json(&payload)
                .send()
                .await
            {
                Ok(r) => r,
                Err(err) => {
                    let kind = if accumulated_text.is_empty() {
                        SideBranchErrorKind::NetworkError
                    } else {
                        SideBranchErrorKind::StreamInterrupted
                    };
                    return Err((
                        SideBranchError {
                            kind,
                            message: if err.is_timeout() {
                                "Network request timed out connecting to generativelanguage.googleapis.com."
                                    .to_string()
                            } else {
                                format!("Couldn't reach Gemini API: {err}")
                            },
                            retry_after_sec: None,
                            model: Some(model),
                        },
                        accumulated_text,
                        tool_traces,
                    ));
                }
            };

            let status = resp.status();
            if !status.is_success() {
                let retry_after = resp
                    .headers()
                    .get("retry-after")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);
                let body = resp.text().await.unwrap_or_default();

                // Transparent fallback when an explicit CachedContent expired or evicted remotely.
                if cached_name.is_some()
                    && !used_cache_retry
                    && (status.as_u16() == 404 || body.to_lowercase().contains("cachedcontent"))
                {
                    evict_explicit_cache(&branch.prefix_hash, &model);
                    cached_name = None;
                    used_cache_retry = true;
                    continue;
                }

                let err = classify_gemini_http_error(
                    status.as_u16(),
                    &body,
                    retry_after.as_deref(),
                    &model,
                );
                return Err((err, accumulated_text, tool_traces));
            }

            set_last_auth_error(None);

            let mut parser = SseParser::default();
            let mut out = RoundStreamOutput::default();
            let mut resp = resp;
            let needs_round_separator = round > 0 && !accumulated_text.is_empty();

            loop {
                if run.cancel.load(Ordering::SeqCst) || !is_active_run(branch_id, run.run_id) {
                    break;
                }
                match resp.chunk().await {
                    Ok(Some(chunk)) => {
                        for data in parser.push_chunk(&chunk) {
                            process_sse_data(
                                app,
                                scope_key,
                                pane_id,
                                branch_id,
                                assistant_msg_id,
                                &model,
                                &data,
                                needs_round_separator,
                                &mut accumulated_text,
                                &mut out,
                            );
                        }
                    }
                    Ok(None) => {
                        for data in parser.flush() {
                            process_sse_data(
                                app,
                                scope_key,
                                pane_id,
                                branch_id,
                                assistant_msg_id,
                                &model,
                                &data,
                                needs_round_separator,
                                &mut accumulated_text,
                                &mut out,
                            );
                        }
                        break;
                    }
                    Err(err) => {
                        return Err((
                            SideBranchError {
                                kind: if accumulated_text.is_empty() {
                                    SideBranchErrorKind::NetworkError
                                } else {
                                    SideBranchErrorKind::StreamInterrupted
                                },
                                message: format!("Stream interrupted before completion: {err}"),
                                retry_after_sec: None,
                                model: Some(model),
                            },
                            accumulated_text,
                            tool_traces,
                        ));
                    }
                }
            }

            break out;
        };

        if let Some(stream_err) = round_out.stream_error {
            return Err((stream_err, accumulated_text, tool_traces));
        }

        if round_out.tool_calls.is_empty()
            || run.cancel.load(Ordering::SeqCst)
            || !is_active_run(branch_id, run.run_id)
        {
            break;
        }

        // Preserve full raw model parts (including `thoughtSignature`, `functionCall.id`,
        // and any pre-call text) required by Gemini thinking models.
        let model_parts = round_out.model_parts;
        let mut response_parts = Vec::new();

        for call in round_out.tool_calls.into_iter().take(4) {
            if run.cancel.load(Ordering::SeqCst) || !is_active_run(branch_id, run.run_id) {
                break;
            }
            let tool_call_id = call.id.clone().unwrap_or_else(|| new_id("tool"));

            emit_side_branch_event(
                app,
                "sideBranch.toolStart",
                pane_id,
                json!({
                    "scopeKey": resolve_scope_key(scope_key),
                    "branchId": branch_id,
                    "messageId": assistant_msg_id,
                    "toolCallId": tool_call_id,
                    "name": call.name,
                    "summary": call.name,
                }),
            );

            let cwd_clone = root_cwd.clone();
            let name_clone = call.name.clone();
            let args_clone = call.args.clone();
            let exec = tauri::async_runtime::spawn_blocking(move || {
                execute_read_only_tool(cwd_clone.as_deref(), &name_clone, &args_clone)
            })
            .await
            .unwrap_or_else(|err| crate::side_branch_tools::ToolExecutionResult {
                summary: call.name.clone(),
                output: format!("tool execution panicked: {err}"),
                output_preview: format!("tool execution panicked: {err}"),
                duration_ms: 0,
                is_error: true,
            });

            let trace = SideBranchToolTrace {
                id: tool_call_id,
                name: call.name.clone(),
                summary: exec.summary,
                duration_ms: exec.duration_ms,
                output_preview: exec.output_preview,
                is_error: exec.is_error,
            };
            tool_traces.push(trace.clone());

            emit_side_branch_event(
                app,
                "sideBranch.toolDone",
                pane_id,
                json!({
                    "scopeKey": resolve_scope_key(scope_key),
                    "branchId": branch_id,
                    "messageId": assistant_msg_id,
                    "toolCall": trace,
                }),
            );

            let mut fn_resp = json!({
                "name": call.name,
                "response": {
                    "output": exec.output,
                    "isError": exec.is_error,
                }
            });
            if let Some(call_id) = call.id {
                fn_resp["id"] = json!(call_id);
            }
            response_parts.push(json!({ "functionResponse": fn_resp }));
        }

        if response_parts.is_empty() {
            break;
        }
        l4_contents.push(json!({ "role": "model", "parts": model_parts }));
        l4_contents.push(json!({ "role": "user", "parts": response_parts }));
    }

    Ok(SideBranchMessage {
        id: assistant_msg_id.to_string(),
        role: SideBranchRole::Assistant,
        text: accumulated_text,
        tool_calls: tool_traces,
        created_at_ms: now_ms(),
        error: None,
    })
}

#[allow(clippy::too_many_arguments)]
fn process_sse_data(
    app: &AppHandle,
    scope_key: &str,
    pane_id: Option<&str>,
    branch_id: &str,
    assistant_msg_id: &str,
    model: &str,
    data: &str,
    needs_round_separator: bool,
    accumulated_text: &mut String,
    out: &mut RoundStreamOutput,
) {
    let Ok(val) = serde_json::from_str::<Value>(data) else {
        return;
    };

    if val.get("error").is_some() {
        let code = val
            .pointer("/error/code")
            .and_then(Value::as_u64)
            .unwrap_or(500) as u16;
        out.stream_error = Some(classify_gemini_http_error(code, data, None, model));
        return;
    }

    if let Some(block_reason) = val
        .pointer("/promptFeedback/blockReason")
        .and_then(Value::as_str)
    {
        if !block_reason.is_empty() && block_reason != "BLOCK_REASON_UNSPECIFIED" {
            out.stream_error = Some(SideBranchError {
                kind: SideBranchErrorKind::ApiError,
                message: format!("Gemini blocked this request ({block_reason})."),
                retry_after_sec: None,
                model: Some(model.to_string()),
            });
            return;
        }
    }

    if let Some(parts) = val
        .pointer("/candidates/0/content/parts")
        .and_then(Value::as_array)
    {
        for part in parts {
            // Preserve every raw part (including `thoughtSignature` and `functionCall.id`)
            // so tool-call turns echo back cleanly to Gemini thinking models.
            out.model_parts.push(part.clone());

            if let Some(text) = part.get("text").and_then(Value::as_str) {
                let is_thought = part
                    .get("thought")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                if !text.is_empty() && !is_thought {
                    let delta = if needs_round_separator && !out.emitted_text {
                        format!("\n\n{text}")
                    } else {
                        text.to_string()
                    };
                    out.emitted_text = true;
                    accumulated_text.push_str(&delta);
                    emit_side_branch_event(
                        app,
                        "sideBranch.delta",
                        pane_id,
                        json!({
                            "scopeKey": resolve_scope_key(scope_key),
                            "branchId": branch_id,
                            "messageId": assistant_msg_id,
                            "textDelta": delta,
                        }),
                    );
                }
            }
            if let Some(fc) = part.get("functionCall") {
                if let Some(name) = fc.get("name").and_then(Value::as_str) {
                    let id = fc.get("id").and_then(Value::as_str).map(str::to_string);
                    let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                    out.tool_calls.push(PendingToolCall {
                        id,
                        name: name.to_string(),
                        args,
                    });
                }
            }
        }
    } else if let Some(finish) = val
        .pointer("/candidates/0/finishReason")
        .and_then(Value::as_str)
    {
        if matches!(
            finish,
            "SAFETY" | "RECITATION" | "PROHIBITED_CONTENT" | "BLOCKLIST" | "SPII"
        ) {
            out.stream_error = Some(SideBranchError {
                kind: SideBranchErrorKind::ApiError,
                message: format!("Response stopped by Gemini ({finish})."),
                retry_after_sec: None,
                model: Some(model.to_string()),
            });
        }
    }
}

// =========================================================================
// Tauri Commands
// =========================================================================

#[tauri::command]
pub fn side_branch_gemini_status(
    state: tauri::State<'_, AppState>,
) -> Result<GeminiConfigStatus, String> {
    Ok(build_gemini_status(&state.config().workspace_root))
}

#[tauri::command]
pub fn side_branch_gemini_key_set(
    state: tauri::State<'_, AppState>,
    key: String,
) -> Result<GeminiConfigStatus, String> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        delete_keychain_key()?;
    } else {
        save_keychain_key(trimmed)?;
    }
    set_last_auth_error(None);
    Ok(build_gemini_status(&state.config().workspace_root))
}

#[tauri::command]
pub fn side_branch_gemini_model_set(
    state: tauri::State<'_, AppState>,
    model: String,
) -> Result<GeminiConfigStatus, String> {
    let workspace_root = state.config().workspace_root.clone();
    let normalized = normalize_model_id(&model)?;
    let stored = if normalized == DEFAULT_GEMINI_MODEL {
        None
    } else {
        Some(normalized)
    };
    update_preferences(&workspace_root, |prefs| {
        prefs.side_branch_gemini_model = stored;
    })?;
    Ok(build_gemini_status(&workspace_root))
}

#[tauri::command]
pub async fn side_branch_gemini_test(
    state: tauri::State<'_, AppState>,
) -> Result<GeminiTestResult, String> {
    let workspace_root = state.config().workspace_root.clone();
    let model = configured_model(&workspace_root);
    let (Some(api_key), _, _) = resolve_api_key() else {
        return Ok(GeminiTestResult {
            ok: false,
            model: model.clone(),
            latency_ms: 0,
            error: Some(SideBranchError {
                kind: SideBranchErrorKind::Unconfigured,
                message: "No Gemini API key is configured.".to_string(),
                retry_after_sec: None,
                model: Some(model),
            }),
        });
    };

    let client = shared_http_client()?;
    let url = format!("{GEMINI_API_BASE}/models/{model}");
    let started = Instant::now();
    let resp = match client
        .get(&url)
        .header("x-goog-api-key", &api_key)
        .timeout(Duration::from_secs(12))
        .send()
        .await
    {
        Ok(r) => r,
        Err(err) => {
            return Ok(GeminiTestResult {
                ok: false,
                model: model.clone(),
                latency_ms: started.elapsed().as_millis() as u64,
                error: Some(SideBranchError {
                    kind: SideBranchErrorKind::NetworkError,
                    message: format!("Couldn't reach Gemini API: {err}"),
                    retry_after_sec: None,
                    model: Some(model),
                }),
            });
        }
    };
    let latency_ms = started.elapsed().as_millis() as u64;
    let status = resp.status();
    if status.is_success() {
        set_last_auth_error(None);
        return Ok(GeminiTestResult {
            ok: true,
            model,
            latency_ms,
            error: None,
        });
    }
    let retry_after = resp
        .headers()
        .get("retry-after")
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    let body = resp.text().await.unwrap_or_default();
    let err = classify_gemini_http_error(status.as_u16(), &body, retry_after.as_deref(), &model);
    if err.kind == SideBranchErrorKind::AuthRejected {
        set_last_auth_error(Some(err.message.clone()));
    }
    Ok(GeminiTestResult {
        ok: false,
        model,
        latency_ms,
        error: Some(err),
    })
}

#[tauri::command]
pub fn side_branch_list(
    state: tauri::State<'_, AppState>,
    scope_key: String,
) -> Result<Vec<SideBranchSummary>, String> {
    let workspace_root = &state.config().workspace_root;
    let effective_scope = resolve_scope_key(&scope_key);
    let mut branches = load_branches(workspace_root, &effective_scope)?;
    if recover_orphaned_placeholders(&mut branches, has_active_run) {
        let _ = mutate_branches(workspace_root, &effective_scope, |stored| {
            recover_orphaned_placeholders(stored, has_active_run);
            Ok(())
        });
    }
    Ok(branches.iter().map(SideBranchSummary::from).collect())
}

#[tauri::command]
pub fn side_branch_migrate_scope(
    state: tauri::State<'_, AppState>,
    from_scope_key: String,
    to_scope_key: String,
) -> Result<Vec<SideBranchSummary>, String> {
    let workspace_root = &state.config().workspace_root;
    let resolved_from = resolve_scope_key(&from_scope_key);
    let resolved_to = resolve_scope_key(&to_scope_key);
    let mut branches = migrate_branch_scope(workspace_root, &resolved_from, &resolved_to)?;
    record_scope_redirect(&from_scope_key, &resolved_to);
    record_scope_redirect(&resolved_from, &resolved_to);
    if recover_orphaned_placeholders(&mut branches, has_active_run) {
        let _ = mutate_branches(workspace_root, &resolved_to, |stored| {
            recover_orphaned_placeholders(stored, has_active_run);
            Ok(())
        });
    }
    Ok(branches.iter().map(SideBranchSummary::from).collect())
}

#[tauri::command]
pub fn side_branch_create_and_send(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    request: CreateSideBranchRequest,
) -> Result<SideBranchSummary, String> {
    let prompt = request.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err("Prompt cannot be empty.".to_string());
    }
    let workspace_root = state.config().workspace_root.clone();
    let scope_key = resolve_scope_key(&request.scope_key);
    let l1_system = build_l1_system_instruction();
    let l1_tools_json = gemini_tool_declarations().to_string();

    // Pre-read existing sibling L2 snapshot & ancestor L3 turns outside the
    // write lock so git subprocesses never block the store mutex.
    let existing_branches = load_branches(&workspace_root, &scope_key)?;
    let reusable_l2 = existing_branches
        .iter()
        .find(|b| {
            b.parent_branch_id == request.parent_branch_id
                && b.anchor_turn_index == request.anchor_turn_index
                && b.workspace_cwd == request.workspace_cwd
        })
        .and_then(|b| load_prefix_blob(&workspace_root, b).ok())
        .map(|blob| blob.l2_snapshot)
        .filter(|s| !s.is_empty());
    let l2_snapshot = reusable_l2.unwrap_or_else(|| {
        build_l2_workspace_snapshot(request.workspace_cwd.as_deref().map(Path::new))
    });

    // Nested side branches inherit their parent's frozen main-transcript turns
    // followed by the parent branch's turns up to the fork point.
    let mut combined_parent_turns = Vec::new();
    if let Some(ref parent_id) = request.parent_branch_id {
        if let Some(parent_branch) = existing_branches.iter().find(|b| &b.id == parent_id) {
            if let Ok(parent_blob) = load_prefix_blob(&workspace_root, parent_branch) {
                combined_parent_turns.extend(parent_blob.l3_turns);
            }
        }
    }
    combined_parent_turns.extend(request.parent_turns);
    let canonical_turns = canonicalize_l3_turns(&combined_parent_turns);

    let branch_id = new_id("sb");
    let user_msg_id = new_id("sbm");
    let assistant_msg_id = new_id("sbm");
    let now = now_ms();
    let prefix_hash =
        compute_prefix_hash(l1_system, &l1_tools_json, &l2_snapshot, &canonical_turns);

    // Persist the content-addressed L2+L3 blob BEFORE committing the branch
    // reference so a crash can never leave a dangling prefix_hash.
    let prefix_blob = FrozenPrefixBlob {
        prefix_hash: prefix_hash.clone(),
        l2_snapshot,
        l3_turns: canonical_turns,
    };
    save_prefix_blob(&workspace_root, &prefix_blob)?;

    let created = mutate_branches(&workspace_root, &scope_key, |branches| {
        let title = derive_branch_title(&prompt, request.anchor_quote.as_deref(), branches.len());
        let branch = SideBranch {
            id: branch_id.clone(),
            scope_key: scope_key.clone(),
            parent_branch_id: request.parent_branch_id.clone(),
            anchor_turn_key: request.anchor_turn_key.clone(),
            anchor_turn_index: request.anchor_turn_index,
            anchor_quote: request.anchor_quote.clone(),
            title,
            created_at_ms: now,
            updated_at_ms: now,
            prefix_hash,
            workspace_cwd: request.workspace_cwd.clone(),
            frozen_l2_snapshot: String::new(),
            frozen_l3_turns: Vec::new(),
            messages: vec![
                SideBranchMessage {
                    id: user_msg_id.clone(),
                    role: SideBranchRole::User,
                    text: prompt.clone(),
                    tool_calls: Vec::new(),
                    created_at_ms: now,
                    error: None,
                },
                SideBranchMessage {
                    id: assistant_msg_id.clone(),
                    role: SideBranchRole::Assistant,
                    text: String::new(),
                    tool_calls: Vec::new(),
                    created_at_ms: now,
                    error: None,
                },
            ],
        };
        branches.push(branch.clone());
        Ok(SideBranchSummary::from(&branch))
    })?;

    let run = register_run(&branch_id);
    tauri::async_runtime::spawn(run_gemini_turn(
        app,
        workspace_root,
        scope_key,
        request.pane_id,
        branch_id,
        assistant_msg_id,
        run,
    ));

    Ok(created)
}

#[tauri::command]
pub fn side_branch_send(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    request: SendSideBranchMessageRequest,
) -> Result<SideBranchSummary, String> {
    let prompt = request.prompt.trim().to_string();
    if prompt.is_empty() {
        return Err("Prompt cannot be empty.".to_string());
    }
    let workspace_root = state.config().workspace_root.clone();
    let scope_key = resolve_scope_key(&request.scope_key);
    let user_msg_id = new_id("sbm");
    let assistant_msg_id = new_id("sbm");
    let now = now_ms();

    let updated = mutate_branches(&workspace_root, &scope_key, |branches| {
        let branch = branches
            .iter_mut()
            .find(|b| b.id == request.branch_id)
            .ok_or_else(|| "Side branch not found.".to_string())?;
        branch.messages.push(SideBranchMessage {
            id: user_msg_id.clone(),
            role: SideBranchRole::User,
            text: prompt.clone(),
            tool_calls: Vec::new(),
            created_at_ms: now,
            error: None,
        });
        branch.messages.push(SideBranchMessage {
            id: assistant_msg_id.clone(),
            role: SideBranchRole::Assistant,
            text: String::new(),
            tool_calls: Vec::new(),
            created_at_ms: now,
            error: None,
        });
        branch.updated_at_ms = now;
        Ok(SideBranchSummary::from(&*branch))
    })?;

    let run = register_run(&request.branch_id);
    tauri::async_runtime::spawn(run_gemini_turn(
        app,
        workspace_root,
        scope_key,
        request.pane_id,
        request.branch_id,
        assistant_msg_id,
        run,
    ));

    Ok(updated)
}

#[tauri::command]
pub fn side_branch_retry(
    app: AppHandle,
    state: tauri::State<'_, AppState>,
    request: RetrySideBranchRequest,
) -> Result<SideBranchSummary, String> {
    let workspace_root = state.config().workspace_root.clone();
    let scope_key = resolve_scope_key(&request.scope_key);
    let now = now_ms();

    let updated = mutate_branches(&workspace_root, &scope_key, |branches| {
        let branch = branches
            .iter_mut()
            .find(|b| b.id == request.branch_id)
            .ok_or_else(|| "Side branch not found.".to_string())?;
        let msg = branch
            .messages
            .iter_mut()
            .find(|m| m.id == request.message_id && m.role == SideBranchRole::Assistant)
            .ok_or_else(|| "Assistant message not found.".to_string())?;
        msg.text.clear();
        msg.tool_calls.clear();
        msg.error = None;
        msg.created_at_ms = now;
        branch.updated_at_ms = now;
        Ok(SideBranchSummary::from(&*branch))
    })?;

    let run = register_run(&request.branch_id);
    tauri::async_runtime::spawn(run_gemini_turn(
        app,
        workspace_root,
        scope_key,
        request.pane_id,
        request.branch_id,
        request.message_id,
        run,
    ));

    Ok(updated)
}

#[tauri::command]
pub fn side_branch_cancel(branch_id: String) -> Result<(), String> {
    if let Some(run) = ACTIVE_RUNS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&branch_id)
        .cloned()
    {
        run.cancel.store(true, Ordering::SeqCst);
    }
    Ok(())
}

#[tauri::command]
pub fn side_branch_delete(
    state: tauri::State<'_, AppState>,
    scope_key: String,
    branch_id: String,
) -> Result<Vec<String>, String> {
    let resolved_scope = resolve_scope_key(&scope_key);
    let removed =
        delete_branch_cascade(&state.config().workspace_root, &resolved_scope, &branch_id)?;
    for id in &removed {
        let _ = side_branch_cancel(id.clone());
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_api_keys_safely() {
        assert_eq!(mask_api_key("AIzaSyD12345678903k9Q"), "AIza••••••••3k9Q");
        assert_eq!(mask_api_key("short"), "••••••••");
    }

    #[test]
    fn normalizes_and_validates_model_ids() {
        assert_eq!(normalize_model_id("").unwrap(), DEFAULT_GEMINI_MODEL);
        assert_eq!(
            normalize_model_id("models/gemini-4-neon").unwrap(),
            "gemini-4-neon"
        );
        assert!(normalize_model_id("gemini-4-neon?key=bad").is_err());
        assert!(normalize_model_id("../etc/passwd").is_err());
    }

    #[test]
    fn classifies_gemini_http_errors() {
        let e401 = classify_gemini_http_error(
            401,
            r#"{"error":{"message":"API key not valid","status":"UNAUTHENTICATED"}}"#,
            None,
            "gemini-4-neon",
        );
        assert_eq!(e401.kind, SideBranchErrorKind::AuthRejected);

        let e403_paid = classify_gemini_http_error(
            403,
            r#"{"error":{"message":"Model gemini-4-neon requires a paid tier with billing enabled"}}"#,
            None,
            "gemini-4-neon",
        );
        assert_eq!(e403_paid.kind, SideBranchErrorKind::PaidTierRequired);

        // Standard paid-tier 429 quota message mentions "billing details" and must stay RateLimited!
        let e429 = classify_gemini_http_error(
            429,
            r#"{"error":{"message":"You exceeded your current quota, please check your plan and billing details","status":"RESOURCE_EXHAUSTED","details":[{"retryDelay":"11.2s"}]}}"#,
            None,
            "gemini-4-neon",
        );
        assert_eq!(e429.kind, SideBranchErrorKind::RateLimited);
        assert_eq!(e429.retry_after_sec, Some(12));

        let e404 = classify_gemini_http_error(
            404,
            r#"{"error":{"message":"models/bad is not found","status":"NOT_FOUND"}}"#,
            None,
            "bad",
        );
        assert_eq!(e404.kind, SideBranchErrorKind::ModelNotFound);
    }

    #[test]
    fn sse_parser_handles_split_utf8_and_crlf() {
        let mut parser = SseParser::default();
        let part1 = "data: {\"text\":\"hé".as_bytes();
        let part2 = "llo\"}\r\ndata: {\"text\":\"world\"}\n".as_bytes();
        assert!(parser.push_chunk(part1).is_empty());
        let events = parser.push_chunk(part2);
        assert_eq!(events, vec!["{\"text\":\"héllo\"}", "{\"text\":\"world\"}"]);
    }

    #[test]
    fn explicit_cache_promotion_thresholds() {
        assert!(!should_promote_explicit_cache(1, 2_000));
        assert!(!should_promote_explicit_cache(2, 2_000));
        assert!(should_promote_explicit_cache(2, 5_000));
        assert!(!should_promote_explicit_cache(1, 10_000));
        assert!(should_promote_explicit_cache(1, 35_000));
    }

    #[test]
    fn l4_prepends_quote_and_coalesces_consecutive_user_turns() {
        let msgs = vec![
            SideBranchMessage {
                id: "1".into(),
                role: SideBranchRole::User,
                text: "First question".into(),
                tool_calls: vec![],
                created_at_ms: 1,
                error: None,
            },
            SideBranchMessage {
                id: "2".into(),
                role: SideBranchRole::Assistant,
                text: "".into(),
                tool_calls: vec![],
                created_at_ms: 2,
                error: Some(SideBranchError {
                    kind: SideBranchErrorKind::NetworkError,
                    message: "offline".into(),
                    retry_after_sec: None,
                    model: None,
                }),
            },
            SideBranchMessage {
                id: "3".into(),
                role: SideBranchRole::User,
                text: "Second question".into(),
                tool_calls: vec![],
                created_at_ms: 3,
                error: None,
            },
        ];
        let l4 = build_l4_contents(&msgs, Some("quoted text"));
        assert_eq!(l4.len(), 1);
        let text = l4[0]["parts"][0]["text"].as_str().unwrap();
        assert!(text.contains("[Selected Passage]\nquoted text"));
        assert!(text.contains("First question"));
        assert!(text.contains("Second question"));
    }
}
