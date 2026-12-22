//! Directory-scoped, indexed conversation history.
//!
//! Claude, Codex, Grok, and Antigravity keep durable JSONL transcripts outside
//! qmux. This module maintains a persistent `(path -> metadata)` index so
//! repeated directory listings and session-dropdown opens avoid re-parsing
//! unchanged transcripts, merges live qmux ownership onto returned rows, and
//! enforces an opaque `history_id` authorization boundary for both read-only
//! transcript inspection and resuming/forking.

use crate::adapters::{SpawnAgentRequest, antigravity, grok};
use crate::persistence::STATE_DIR;
use crate::state::{AppState, PaneInfo};
use crate::transcript::Turn;
use crate::workspace::{AgentStatus, WorkspaceScope};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const INDEX_VERSION: u32 = 2;
const INDEX_FILE: &str = "history-index.json";
const DEFAULT_PAGE_LIMIT: usize = 40;
const MAX_PAGE_LIMIT: usize = 100;
const CACHE_WARM_TTL: Duration = Duration::from_secs(5);
const MAX_HEAD_BYTES: u64 = 8 * 1024 * 1024;
const MAX_CLAUDE_LINE_BYTES: usize = MAX_HEAD_BYTES as usize;
const MAX_CODEX_LINE_BYTES: usize = 512 * 1024;
const MAX_GROK_LINE_BYTES: usize = 512 * 1024;
const MAX_ANTIGRAVITY_LINE_BYTES: usize = 1024 * 1024;
const MAX_FX_LINE_BYTES: usize = 512 * 1024;
const MAX_TAIL_BYTES: u64 = 64 * 1024;
const ADAPTER_ORDER: &[&str] = &["claude", "codex", "fx", "antigravity", "grok"];

static INDEX_TMP_SEQ: AtomicU64 = AtomicU64::new(0);
static INDEX_CACHE: LazyLock<Mutex<HashMap<PathBuf, IndexCache>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: String,
    pub adapter: String,
    pub session_id: String,
    pub cwd: String,
    pub title: String,
    pub preview: Option<String>,
    pub transcript_path: String,
    pub last_active_at: u128,
    pub created_at: Option<u128>,
    pub cwd_exists: bool,
    pub active: bool,
    pub pane_id: Option<String>,
    pub agent_id: Option<String>,
    pub status: Option<AgentStatus>,
    pub model: Option<String>,
    pub effort: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryHistoryCursor {
    pub last_active_at: u128,
    pub id: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryHistoryRequest {
    pub cwd: String,
    #[serde(default)]
    pub query: Option<String>,
    #[serde(default)]
    pub adapter: Option<String>,
    #[serde(default)]
    pub cursor: Option<DirectoryHistoryCursor>,
    #[serde(default)]
    pub limit: Option<usize>,
    #[serde(default)]
    pub refresh: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DirectoryHistoryPage {
    pub entries: Vec<HistoryEntry>,
    pub available_adapters: Vec<String>,
    pub next_cursor: Option<DirectoryHistoryCursor>,
    pub has_more: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryTranscript {
    pub entry: HistoryEntry,
    pub turns: Vec<Turn>,
    pub truncated: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum HistoryLaunchMode {
    Resume,
    Fork,
    ForkWorktree,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryLaunchRequest {
    pub history_id: String,
    pub mode: HistoryLaunchMode,
    #[serde(default)]
    pub prompt: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct IndexedRecord {
    path: String,
    mtime_ms: u128,
    size: u64,
    adapter: String,
    session_id: String,
    cwd: String,
    canonical_cwd: String,
    title: String,
    preview: Option<String>,
    created_at: Option<u128>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct PersistedIndex {
    version: u32,
    records: Vec<IndexedRecord>,
}

#[derive(Default)]
struct IndexCache {
    loaded_from_disk: bool,
    records_by_path: HashMap<String, IndexedRecord>,
    /// Unparseable/non-conversation `.jsonl` files keyed by `(mtime_ms, size)` so
    /// subsequent stat-only reconciles skip re-opening them.
    ignored_files: HashMap<String, (u128, u64)>,
    last_global_reconcile: Option<Instant>,
    reconciled_grok_cwds: HashMap<String, Instant>,
}

impl IndexCache {
    fn is_warm_for(&self, canonical_cwd: &str, now: Instant) -> bool {
        let Some(last_global) = self.last_global_reconcile else {
            return false;
        };
        if now.duration_since(last_global) > CACHE_WARM_TTL {
            return false;
        }
        self.reconciled_grok_cwds
            .get(canonical_cwd)
            .is_some_and(|at| now.duration_since(*at) <= CACHE_WARM_TTL)
    }
}

/// Global history for the standalone dialog, backed by the incremental index.
pub fn list(state: &AppState) -> Result<Vec<HistoryEntry>, String> {
    let idx_path = index_file_path(state);
    let records = {
        let mut guard = INDEX_CACHE
            .lock()
            .map_err(|_| "history index lock poisoned".to_string())?;
        let cache = guard.entry(idx_path.clone()).or_default();
        if !cache.loaded_from_disk {
            load_persisted_index(&idx_path, cache);
            cache.loaded_from_disk = true;
        }
        let mut dirty = reconcile_global_stores(cache)?;
        cache.last_global_reconcile = Some(Instant::now());
        dirty |= reconcile_all_grok_stores(cache);
        dirty |= reconcile_all_antigravity(state, cache);
        let records = cache.records_by_path.values().cloned().collect::<Vec<_>>();
        if dirty {
            let _ = save_persisted_index(&idx_path, &records);
        }
        records
    };
    let mut entries = records_to_entries(records);
    merge_qmux_state(state, &mut entries)?;
    entries.sort_by(|left, right| {
        right
            .last_active_at
            .cmp(&left.last_active_at)
            .then_with(|| left.id.cmp(&right.id))
    });
    entries.truncate(500);
    Ok(entries)
}

pub fn list_directory(
    state: &AppState,
    request: DirectoryHistoryRequest,
) -> Result<DirectoryHistoryPage, String> {
    let raw_cwd = request.cwd.trim();
    if raw_cwd.is_empty() {
        return Ok(DirectoryHistoryPage {
            entries: Vec::new(),
            available_adapters: Vec::new(),
            next_cursor: None,
            has_more: false,
        });
    }
    let target_canonical = canonical_cwd_string(Path::new(raw_cwd));
    let limit = request
        .limit
        .unwrap_or(DEFAULT_PAGE_LIMIT)
        .clamp(1, MAX_PAGE_LIMIT);

    let records = load_directory_records(state, raw_cwd, &target_canonical, request.refresh)?;
    let mut entries = records_to_entries(records);
    merge_qmux_state(state, &mut entries)?;

    let mut available_set = HashSet::<String>::new();
    for entry in &entries {
        available_set.insert(entry.adapter.clone());
    }
    let available_adapters = ADAPTER_ORDER
        .iter()
        .filter(|adapter| available_set.contains(**adapter))
        .map(|adapter| (*adapter).to_string())
        .collect::<Vec<_>>();

    let adapter_filter = request
        .adapter
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty() && *value != "all");
    let query = request
        .query
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(str::to_lowercase);

    entries.retain(|entry| {
        if let Some(adapter) = adapter_filter
            && entry.adapter != adapter
        {
            return false;
        }
        if let Some(needle) = query.as_deref() {
            let matches = entry.title.to_lowercase().contains(needle)
                || entry
                    .preview
                    .as_deref()
                    .is_some_and(|preview| preview.to_lowercase().contains(needle))
                || entry.session_id.to_lowercase().contains(needle)
                || entry
                    .model
                    .as_deref()
                    .is_some_and(|model| model.to_lowercase().contains(needle));
            if !matches {
                return false;
            }
        }
        true
    });

    entries.sort_by(|left, right| {
        right
            .last_active_at
            .cmp(&left.last_active_at)
            .then_with(|| left.id.cmp(&right.id))
    });

    if let Some(cursor) = request.cursor.as_ref() {
        entries.retain(|entry| {
            entry.last_active_at < cursor.last_active_at
                || (entry.last_active_at == cursor.last_active_at && entry.id > cursor.id)
        });
    }

    let has_more = entries.len() > limit;
    entries.truncate(limit);
    let next_cursor = if has_more {
        entries.last().map(|last| DirectoryHistoryCursor {
            last_active_at: last.last_active_at,
            id: last.id.clone(),
        })
    } else {
        None
    };

    Ok(DirectoryHistoryPage {
        entries,
        available_adapters,
        next_cursor,
        has_more,
    })
}

pub fn read_transcript(state: &AppState, history_id: &str) -> Result<HistoryTranscript, String> {
    let requested_id = history_id.trim();
    if requested_id.is_empty() {
        return Err("history entry is required".to_string());
    }
    let mut entry = resolve_entry_by_id(state, requested_id, false)?
        .ok_or_else(|| "that conversation is no longer available".to_string())?;
    if !Path::new(&entry.transcript_path).is_file() {
        entry = resolve_entry_by_id(state, requested_id, true)?
            .filter(|found| Path::new(&found.transcript_path).is_file())
            .ok_or_else(|| "that conversation transcript is no longer available".to_string())?;
    }
    merge_qmux_state(state, std::slice::from_mut(&mut entry))?;
    let (turns, truncated) = crate::transcript::read_transcript_turns_readonly(
        state,
        &entry.adapter,
        &entry.transcript_path,
        &entry.id,
    )?;
    Ok(HistoryTranscript {
        entry,
        turns,
        truncated,
    })
}

pub fn launch(
    state: &AppState,
    request: HistoryLaunchRequest,
    recovery: Option<crate::fork_directory::Recovery>,
    window: &tauri::Window,
) -> Result<PaneInfo, crate::fork_directory::LaunchError> {
    let requested_id = request.history_id.trim();
    if requested_id.is_empty() {
        return Err("history entry is required".to_string().into());
    }

    // Reconcile at the mutation boundary so callers never get to supply an
    // arbitrary filesystem path or launch a deleted transcript.
    let mut entry = resolve_entry_by_id(state, requested_id, true)?
        .ok_or_else(|| "that conversation is no longer available".to_string())?;
    merge_qmux_state(state, std::slice::from_mut(&mut entry))?;

    if !entry.cwd_exists && request.mode == HistoryLaunchMode::Resume {
        return Err(format!(
            "the original working directory no longer exists: {}",
            entry.cwd
        )
        .into());
    }
    if entry.active && request.mode == HistoryLaunchMode::Resume {
        return Err(
            "that conversation is already open; focus it or fork it instead"
                .to_string()
                .into(),
        );
    }

    let fork = request.mode != HistoryLaunchMode::Resume;
    let use_worktree = request.mode == HistoryLaunchMode::ForkWorktree;
    let adapter = state.adapters().get(&entry.adapter)?;
    if fork && !adapter.supports_fork() {
        return Err("This adapter does not support forking.".to_string().into());
    }
    let destination = if fork {
        crate::fork_directory::resolve(
            state,
            &entry.id,
            &entry.cwd,
            use_worktree,
            recovery,
            window,
        )?
        .unwrap_or(entry.cwd)
    } else {
        entry.cwd
    };
    let group_id = matching_local_group(state, &destination)?;
    let pane = adapter.launch(
        state,
        SpawnAgentRequest {
            adapter_id: entry.adapter,
            prompt: request.prompt.unwrap_or_default(),
            group_id,
            base_repo: Some(destination.clone()),
            base_ref: Some("HEAD".to_string()),
            cwd: (!use_worktree).then_some(destination),
            model: entry.model,
            initial_size: None,
            use_worktree: Some(use_worktree),
            options: Value::Null,
            parent_id: None,
            resume_session_id: Some(entry.session_id),
            fork_session: fork,
        },
    )?;
    // Preserve the durable conversation title immediately before transcript hooks
    // have a chance to rediscover it.
    Ok(state.rename_pane(&pane.id, entry.title).unwrap_or(pane))
}

fn index_file_path(state: &AppState) -> PathBuf {
    state
        .config()
        .workspace_root
        .join(STATE_DIR)
        .join(INDEX_FILE)
}

fn load_directory_records(
    state: &AppState,
    raw_cwd: &str,
    canonical_cwd: &str,
    force_refresh: bool,
) -> Result<Vec<IndexedRecord>, String> {
    let idx_path = index_file_path(state);
    let now = Instant::now();
    let mut guard = INDEX_CACHE
        .lock()
        .map_err(|_| "history index lock poisoned".to_string())?;
    let cache = guard.entry(idx_path.clone()).or_default();
    if !cache.loaded_from_disk {
        load_persisted_index(&idx_path, cache);
        cache.loaded_from_disk = true;
    }

    let mut dirty = false;
    if force_refresh || !cache.is_warm_for(canonical_cwd, now) {
        if force_refresh
            || cache
                .last_global_reconcile
                .is_none_or(|at| now.duration_since(at) > CACHE_WARM_TTL)
        {
            dirty |= reconcile_global_stores(cache)?;
            cache.last_global_reconcile = Some(now);
        }
        if force_refresh
            || cache
                .reconciled_grok_cwds
                .get(canonical_cwd)
                .is_none_or(|at| now.duration_since(*at) > CACHE_WARM_TTL)
        {
            dirty |= reconcile_grok_for_cwd(cache, raw_cwd, canonical_cwd);
            cache
                .reconciled_grok_cwds
                .insert(canonical_cwd.to_string(), now);
        }
    }

    // Antigravity sessions are attributed via qmux's live agents & recent sessions
    // (small in-memory list), so reconcile them cheaply on every directory query.
    dirty |= reconcile_antigravity_for_cwd(state, cache, canonical_cwd);

    if dirty {
        let snapshot = cache.records_by_path.values().cloned().collect::<Vec<_>>();
        let _ = save_persisted_index(&idx_path, &snapshot);
    }

    let matched = cache
        .records_by_path
        .values()
        .filter(|record| record.canonical_cwd == canonical_cwd)
        .cloned()
        .collect::<Vec<_>>();
    Ok(matched)
}

fn resolve_entry_by_id(
    state: &AppState,
    history_id: &str,
    force_refresh: bool,
) -> Result<Option<HistoryEntry>, String> {
    let idx_path = index_file_path(state);
    let now = Instant::now();
    let mut guard = INDEX_CACHE
        .lock()
        .map_err(|_| "history index lock poisoned".to_string())?;
    let cache = guard.entry(idx_path.clone()).or_default();
    if !cache.loaded_from_disk {
        load_persisted_index(&idx_path, cache);
        cache.loaded_from_disk = true;
    }

    let find_best = |records: &HashMap<String, IndexedRecord>| -> Option<IndexedRecord> {
        records
            .values()
            .filter(|record| entry_id(&record.adapter, &record.session_id) == history_id)
            .max_by_key(|record| record.mtime_ms)
            .cloned()
    };

    if !force_refresh
        && let Some(record) = find_best(&cache.records_by_path)
        && Path::new(&record.path).is_file()
    {
        return Ok(Some(record_to_entry(record)));
    }

    let mut dirty = false;
    dirty |= reconcile_global_stores(cache)?;
    cache.last_global_reconcile = Some(now);
    if history_id.starts_with("grok:") {
        dirty |= reconcile_all_grok_stores(cache);
    }
    if history_id.starts_with("antigravity:") {
        dirty |= reconcile_all_antigravity(state, cache);
    }
    if dirty {
        let snapshot = cache.records_by_path.values().cloned().collect::<Vec<_>>();
        let _ = save_persisted_index(&idx_path, &snapshot);
    }

    Ok(find_best(&cache.records_by_path).map(record_to_entry))
}

fn load_persisted_index(path: &Path, cache: &mut IndexCache) {
    let Ok(raw) = fs::read_to_string(path) else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<PersistedIndex>(&raw) else {
        return;
    };
    if parsed.version != INDEX_VERSION {
        return;
    }
    for record in parsed.records {
        cache.records_by_path.insert(record.path.clone(), record);
    }
}

fn save_persisted_index(path: &Path, records: &[IndexedRecord]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let payload = PersistedIndex {
        version: INDEX_VERSION,
        records: records.to_vec(),
    };
    let bytes = serde_json::to_vec(&payload)
        .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
    let seq = INDEX_TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_extension(format!("json.{}.{}.tmp", std::process::id(), seq));
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
    }
    fs::rename(&tmp, path)?;
    Ok(())
}

fn reconcile_global_stores(cache: &mut IndexCache) -> Result<bool, String> {
    let home = dirs::home_dir().ok_or_else(|| "HOME is unavailable".to_string())?;
    let mut dirty = false;

    let mut seen_claude = HashSet::<String>::new();
    dirty |= scan_claude_incremental(&home.join(".claude/projects"), cache, &mut seen_claude);
    let before_claude = cache.records_by_path.len();
    cache
        .records_by_path
        .retain(|path, record| record.adapter != "claude" || seen_claude.contains(path));
    if cache.records_by_path.len() != before_claude {
        dirty = true;
    }

    let codex_home = std::env::var_os("CODEX_HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".codex"));
    let mut seen_codex = HashSet::<String>::new();
    dirty |= scan_codex_incremental(&codex_home.join("sessions"), cache, &mut seen_codex);
    dirty |= scan_codex_incremental(
        &codex_home.join("archived_sessions"),
        cache,
        &mut seen_codex,
    );
    let before_codex = cache.records_by_path.len();
    cache
        .records_by_path
        .retain(|path, record| record.adapter != "codex" || seen_codex.contains(path));
    if cache.records_by_path.len() != before_codex {
        dirty = true;
    }

    if let Ok(fx_home) = crate::adapters::fx::fx_home() {
        let mut seen_fx = HashSet::<String>::new();
        dirty |= scan_fx_incremental(&fx_home.join("sessions").join("v2"), cache, &mut seen_fx);
        let before_fx = cache.records_by_path.len();
        cache
            .records_by_path
            .retain(|path, record| record.adapter != "fx" || seen_fx.contains(path));
        if cache.records_by_path.len() != before_fx {
            dirty = true;
        }
    }

    Ok(dirty)
}

fn scan_claude_incremental(
    root: &Path,
    cache: &mut IndexCache,
    seen: &mut HashSet<String>,
) -> bool {
    let mut dirty = false;
    let Ok(projects) = fs::read_dir(root) else {
        return false;
    };
    for project in projects.flatten() {
        let Ok(kind) = project.file_type() else {
            continue;
        };
        if !kind.is_dir() {
            continue;
        }
        let Ok(files) = fs::read_dir(project.path()) else {
            continue;
        };
        for file in files.flatten() {
            let path = file.path();
            if path.extension().and_then(|value| value.to_str()) != Some("jsonl") {
                continue;
            }
            let Ok(meta) = file.metadata() else {
                continue;
            };
            if !meta.is_file() {
                continue;
            }
            let key = path.display().to_string();
            seen.insert(key.clone());
            let mtime_ms = millis(meta.modified().ok());
            let size = meta.len();
            if cache
                .records_by_path
                .get(&key)
                .is_some_and(|cached| cached.mtime_ms == mtime_ms && cached.size == size)
                || cache
                    .ignored_files
                    .get(&key)
                    .is_some_and(|cached| *cached == (mtime_ms, size))
            {
                continue;
            }
            if let Some(record) = parse_claude_record(&path, &meta) {
                cache.ignored_files.remove(&key);
                cache.records_by_path.insert(key, record);
                dirty = true;
            } else {
                cache.ignored_files.insert(key, (mtime_ms, size));
            }
        }
    }
    dirty
}

fn scan_fx_incremental(root: &Path, cache: &mut IndexCache, seen: &mut HashSet<String>) -> bool {
    let mut dirty = false;
    let Ok(sessions) = fs::read_dir(root) else {
        return false;
    };
    for entry in sessions.flatten() {
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if !kind.is_dir() {
            continue;
        }
        let dir_name = entry.file_name();
        let Some(dir_str) = dir_name.to_str() else {
            continue;
        };
        if crate::adapters::fx::valid_fx_session_id(dir_str).is_none() {
            continue;
        }
        let path = entry.path().join("log.jsonl");
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let key = path.display().to_string();
        seen.insert(key.clone());
        let mtime_ms = millis(meta.modified().ok());
        let size = meta.len();
        if cache
            .records_by_path
            .get(&key)
            .is_some_and(|cached| cached.mtime_ms == mtime_ms && cached.size == size)
            || cache
                .ignored_files
                .get(&key)
                .is_some_and(|cached| *cached == (mtime_ms, size))
        {
            continue;
        }
        if let Some(record) = parse_fx_record(&path, &meta) {
            cache.ignored_files.remove(&key);
            cache.records_by_path.insert(key, record);
            dirty = true;
        } else {
            cache.ignored_files.insert(key, (mtime_ms, size));
        }
    }
    dirty
}

fn scan_codex_incremental(root: &Path, cache: &mut IndexCache, seen: &mut HashSet<String>) -> bool {
    let mut dirty = false;
    let mut stack = vec![(root.to_path_buf(), 0_u8)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(children) = fs::read_dir(dir) else {
            continue;
        };
        for child in children.flatten() {
            let Ok(kind) = child.file_type() else {
                continue;
            };
            if kind.is_dir() && depth < 4 {
                stack.push((child.path(), depth + 1));
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            let path = child.path();
            if path.extension().and_then(|value| value.to_str()) != Some("jsonl")
                || !path
                    .file_name()
                    .and_then(|value| value.to_str())
                    .is_some_and(|name| name.starts_with("rollout-"))
            {
                continue;
            }
            let Ok(meta) = child.metadata() else {
                continue;
            };
            let key = path.display().to_string();
            seen.insert(key.clone());
            let mtime_ms = millis(meta.modified().ok());
            let size = meta.len();
            if cache
                .records_by_path
                .get(&key)
                .is_some_and(|cached| cached.mtime_ms == mtime_ms && cached.size == size)
                || cache
                    .ignored_files
                    .get(&key)
                    .is_some_and(|cached| *cached == (mtime_ms, size))
            {
                continue;
            }
            if let Some(record) = parse_codex_record(&path, &meta) {
                cache.ignored_files.remove(&key);
                cache.records_by_path.insert(key, record);
                dirty = true;
            } else {
                cache.ignored_files.insert(key, (mtime_ms, size));
            }
        }
    }
    dirty
}

fn reconcile_grok_for_cwd(cache: &mut IndexCache, raw_cwd: &str, canonical_cwd: &str) -> bool {
    let Ok(home) = grok::grok_home() else {
        return false;
    };
    let sessions_root = home.join("sessions");
    if !sessions_root.is_dir() {
        return false;
    }

    let mut group_dirs = Vec::<(PathBuf, String)>::new();
    let mut visited_groups = HashSet::<PathBuf>::new();
    for candidate_cwd in [raw_cwd, canonical_cwd] {
        let encoded = grok::percent_encode_grok_cwd(candidate_cwd);
        let group = sessions_root.join(encoded);
        if group.is_dir() && visited_groups.insert(group.clone()) {
            group_dirs.push((group, candidate_cwd.to_string()));
        }
    }
    if let Ok(groups) = fs::read_dir(&sessions_root) {
        for group in groups.flatten() {
            let Ok(kind) = group.file_type() else {
                continue;
            };
            if !kind.is_dir() || kind.is_symlink() {
                continue;
            }
            let group_path = group.path();
            if visited_groups.contains(&group_path) {
                continue;
            }
            let Ok(recorded_cwd) = fs::read_to_string(group_path.join(".cwd")) else {
                continue;
            };
            let trimmed = recorded_cwd.trim_end();
            if trimmed.is_empty() {
                continue;
            }
            if canonical_cwd_string(Path::new(trimmed)) == canonical_cwd {
                visited_groups.insert(group_path.clone());
                group_dirs.push((group_path, trimmed.to_string()));
            }
        }
    }

    let mut dirty = false;
    let mut seen = HashSet::<String>::new();
    for (group_dir, cwd_for_group) in group_dirs {
        dirty |= scan_grok_group(&group_dir, &cwd_for_group, canonical_cwd, cache, &mut seen);
    }

    let before = cache.records_by_path.len();
    cache.records_by_path.retain(|path, record| {
        !(record.adapter == "grok" && record.canonical_cwd == canonical_cwd && !seen.contains(path))
    });
    if cache.records_by_path.len() != before {
        dirty = true;
    }
    dirty
}

fn reconcile_all_grok_stores(cache: &mut IndexCache) -> bool {
    let Ok(home) = grok::grok_home() else {
        return false;
    };
    let sessions_root = home.join("sessions");
    let Ok(groups) = fs::read_dir(&sessions_root) else {
        return false;
    };
    let mut dirty = false;
    let mut seen = HashSet::<String>::new();
    for group in groups.flatten() {
        let Ok(kind) = group.file_type() else {
            continue;
        };
        if !kind.is_dir() || kind.is_symlink() {
            continue;
        }
        let group_path = group.path();
        let cwd = fs::read_to_string(group_path.join(".cwd"))
            .ok()
            .map(|s| s.trim_end().to_string())
            .filter(|s| !s.is_empty())
            .or_else(|| group.file_name().to_str().and_then(percent_decode_grok_cwd));
        let Some(cwd) = cwd else {
            continue;
        };
        let canonical = canonical_cwd_string(Path::new(&cwd));
        dirty |= scan_grok_group(&group_path, &cwd, &canonical, cache, &mut seen);
    }
    let before = cache.records_by_path.len();
    cache
        .records_by_path
        .retain(|path, record| record.adapter != "grok" || seen.contains(path));
    if cache.records_by_path.len() != before {
        dirty = true;
    }
    dirty
}

fn scan_grok_group(
    group_dir: &Path,
    cwd: &str,
    canonical_cwd: &str,
    cache: &mut IndexCache,
    seen: &mut HashSet<String>,
) -> bool {
    let Ok(sessions) = fs::read_dir(group_dir) else {
        return false;
    };
    let mut dirty = false;
    for session in sessions.flatten() {
        let Ok(kind) = session.file_type() else {
            continue;
        };
        if !kind.is_dir() {
            continue;
        }
        let Some(session_id) = session.file_name().to_str().map(str::to_string) else {
            continue;
        };
        let path = session.path().join("chat_history.jsonl");
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let key = path.display().to_string();
        seen.insert(key.clone());
        let mtime_ms = millis(meta.modified().ok());
        let size = meta.len();
        if cache
            .records_by_path
            .get(&key)
            .is_some_and(|cached| cached.mtime_ms == mtime_ms && cached.size == size)
        {
            continue;
        }
        if let Some(record) = parse_grok_record(&path, &meta, &session_id, cwd, canonical_cwd) {
            cache.records_by_path.insert(key, record);
            dirty = true;
        }
    }
    dirty
}

fn reconcile_antigravity_for_cwd(
    state: &AppState,
    cache: &mut IndexCache,
    target_canonical_cwd: &str,
) -> bool {
    reconcile_antigravity_impl(state, cache, Some(target_canonical_cwd))
}

fn reconcile_all_antigravity(state: &AppState, cache: &mut IndexCache) -> bool {
    reconcile_antigravity_impl(state, cache, None)
}

fn reconcile_antigravity_impl(
    state: &AppState,
    cache: &mut IndexCache,
    target_canonical_cwd: Option<&str>,
) -> bool {
    let mut candidates = Vec::<(String, String, PathBuf, Option<String>)>::new();
    let mut seen_ids = HashSet::<String>::new();
    let agy_home = antigravity::antigravity_home().ok();

    if let Ok(agents) = state.list_agents() {
        for agent in agents {
            if agent.adapter != "antigravity" {
                continue;
            }
            let Some(session_id) = agent.session_id.filter(|id| !id.trim().is_empty()) else {
                continue;
            };
            let canonical = canonical_cwd_string(Path::new(&agent.worktree_dir));
            if target_canonical_cwd.is_some_and(|target| canonical != target) {
                continue;
            }
            let path = agent.transcript_path.map(PathBuf::from).or_else(|| {
                agy_home
                    .as_deref()
                    .map(|home| antigravity::transcript_path_for_session(home, &session_id))
            });
            if let Some(path) = path
                && seen_ids.insert(session_id.clone())
            {
                candidates.push((session_id, agent.worktree_dir, path, None));
            }
        }
    }

    if let Ok(recent) = state.list_recent_sessions(2_000) {
        for session in recent {
            if session.adapter != "antigravity" {
                continue;
            }
            let Some(session_id) = session.session_id.filter(|id| !id.trim().is_empty()) else {
                continue;
            };
            let canonical = canonical_cwd_string(Path::new(&session.worktree_dir));
            if target_canonical_cwd.is_some_and(|target| canonical != target) {
                continue;
            }
            let path = session.transcript_path.map(PathBuf::from).or_else(|| {
                agy_home
                    .as_deref()
                    .map(|home| antigravity::transcript_path_for_session(home, &session_id))
            });
            if let Some(path) = path
                && seen_ids.insert(session_id.clone())
            {
                candidates.push((session_id, session.worktree_dir, path, session.preview));
            }
        }
    }

    let mut dirty = false;
    let mut seen_paths = HashSet::<String>::new();
    for (session_id, cwd, path, fallback_preview) in candidates {
        let Ok(meta) = fs::metadata(&path) else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        let key = path.display().to_string();
        seen_paths.insert(key.clone());
        let mtime_ms = millis(meta.modified().ok());
        let size = meta.len();
        if cache
            .records_by_path
            .get(&key)
            .is_some_and(|cached| cached.mtime_ms == mtime_ms && cached.size == size)
        {
            continue;
        }
        let canonical = canonical_cwd_string(Path::new(&cwd));
        let preview = first_antigravity_prompt(&path).or(fallback_preview);
        let title = preview
            .clone()
            .map(|text| compact_preview(&text, 120))
            .unwrap_or_else(|| "antigravity conversation".to_string());
        cache.records_by_path.insert(
            key.clone(),
            IndexedRecord {
                path: key,
                mtime_ms,
                size,
                adapter: "antigravity".to_string(),
                session_id,
                cwd,
                canonical_cwd: canonical,
                title,
                preview,
                created_at: meta.created().ok().map(|value| millis(Some(value))),
            },
        );
        dirty = true;
    }

    let before = cache.records_by_path.len();
    cache.records_by_path.retain(|path, record| {
        if record.adapter != "antigravity" {
            return true;
        }
        if target_canonical_cwd.is_some_and(|target| record.canonical_cwd != target) {
            return true;
        }
        seen_paths.contains(path)
    });
    if cache.records_by_path.len() != before {
        dirty = true;
    }
    dirty
}

fn parse_claude_record(path: &Path, metadata: &fs::Metadata) -> Option<IndexedRecord> {
    let session_id = path.file_stem()?.to_str()?.trim().to_string();
    if session_id.len() < 16 {
        return None;
    }
    let (cwd, preview) = read_claude_head(path)?;
    let title = latest_claude_title(path)
        .or_else(|| preview.clone())
        .unwrap_or_else(|| "claude conversation".to_string());
    let canonical_cwd = canonical_cwd_string(Path::new(&cwd));
    Some(IndexedRecord {
        path: path.display().to_string(),
        mtime_ms: millis(metadata.modified().ok()),
        size: metadata.len(),
        adapter: "claude".to_string(),
        session_id,
        cwd,
        canonical_cwd,
        title: compact_preview(&title, 120),
        preview,
        created_at: metadata.created().ok().map(|value| millis(Some(value))),
    })
}

fn read_claude_head(path: &Path) -> Option<(String, Option<String>)> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut consumed = 0_u64;
    let mut cwd = None;
    let mut preview = None;
    while consumed < MAX_HEAD_BYTES {
        let line = match read_bounded_line(&mut reader, MAX_CLAUDE_LINE_BYTES).ok()? {
            BoundedLine::Eof => break,
            BoundedLine::TooLong { consumed: read } => {
                consumed = consumed.saturating_add(read);
                continue;
            }
            BoundedLine::Line {
                value,
                consumed: read,
            } => {
                consumed = consumed.saturating_add(read);
                value
            }
        };
        let Ok(value) = serde_json::from_str::<Value>(line.trim_end()) else {
            continue;
        };
        cwd = cwd.or_else(|| string_at(&value, &["cwd"]));
        if preview.is_none() && value.get("type").and_then(Value::as_str) == Some("user") {
            preview = message_text(&value).and_then(|text| prompt_preview(&text));
        }
        if cwd.is_some() && preview.is_some() {
            break;
        }
    }
    cwd.map(|cwd| (cwd, preview))
}

fn latest_claude_title(path: &Path) -> Option<String> {
    let mut file = File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(MAX_TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut bytes = Vec::new();
    file.take(MAX_TAIL_BYTES).read_to_end(&mut bytes).ok()?;
    let text = String::from_utf8_lossy(&bytes);
    text.lines()
        .filter_map(|line| {
            let value = serde_json::from_str::<Value>(line).ok()?;
            (value.get("type").and_then(Value::as_str) == Some("ai-title"))
                .then(|| string_at(&value, &["aiTitle"]))
                .flatten()
        })
        .last()
}

fn open_fx_regular_file(path: &Path) -> Option<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    meta.is_file().then_some(file)
}

fn parse_fx_record(path: &Path, metadata: &fs::Metadata) -> Option<IndexedRecord> {
    let file = open_fx_regular_file(path)?;
    let mut reader = BufReader::new(file);
    let mut consumed = 0_u64;
    let mut session_id: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut created_at: Option<u128> = None;
    let mut is_root = false;
    let mut head_title: Option<String> = None;
    let mut preview: Option<String> = None;
    let mut has_user_turn = false;

    while consumed < MAX_HEAD_BYTES {
        let line = match read_bounded_line(&mut reader, MAX_FX_LINE_BYTES).ok()? {
            BoundedLine::Eof => break,
            BoundedLine::TooLong { consumed: read } => {
                consumed = consumed.saturating_add(read);
                continue;
            }
            BoundedLine::Line {
                value,
                consumed: read,
            } => {
                consumed = consumed.saturating_add(read);
                value
            }
        };
        let Ok(value) = (if line.contains("\"session_created\"")
            || line.contains("\"set\"")
            || line.contains("\"user\"")
        {
            serde_json::from_str::<Value>(line.trim_end())
        } else {
            continue;
        }) else {
            continue;
        };
        match value.get("kind").and_then(Value::as_str) {
            Some("session_created") => {
                is_root = value.get("role").and_then(Value::as_str) == Some("root");
                if !is_root {
                    return None;
                }
                session_id = string_at(&value, &["id"]).and_then(|id| {
                    crate::adapters::fx::valid_fx_session_id(&id).map(ToString::to_string)
                });
                cwd = string_at(&value, &["workspace"]);
                created_at = value.get("ts").and_then(Value::as_u64).map(u128::from);
            }
            Some("set") => match value.get("key").and_then(Value::as_str) {
                Some("title") => {
                    if let Some(title) = value
                        .get("value")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        head_title = Some(title.to_string());
                    }
                }
                Some("workspace") => {
                    if let Some(workspace) = value
                        .get("value")
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        cwd = Some(workspace.to_string());
                    }
                }
                _ => {}
            },
            Some("item") if value.get("type").and_then(Value::as_str) == Some("user") => {
                has_user_turn = true;
                if preview.is_none()
                    && let Some(text) = value
                        .get("data")
                        .and_then(|data| data.get("text"))
                        .and_then(Value::as_str)
                {
                    preview = prompt_preview(text);
                }
            }
            _ => {}
        }
    }

    if !is_root || !has_user_turn {
        return None;
    }
    let session_id = session_id.or_else(|| {
        path.parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .and_then(crate::adapters::fx::valid_fx_session_id)
            .map(ToString::to_string)
    })?;
    let mut file = reader.into_inner();
    let (tail_title, tail_cwd) = latest_fx_tail_metadata_from_file(&mut file, metadata.len());
    let cwd = tail_cwd.or(cwd)?;
    let title = tail_title
        .or(head_title)
        .or_else(|| preview.clone())
        .unwrap_or_else(|| "fx conversation".to_string());
    let canonical_cwd = canonical_cwd_string(Path::new(&cwd));
    Some(IndexedRecord {
        path: path.display().to_string(),
        mtime_ms: millis(metadata.modified().ok()),
        size: metadata.len(),
        adapter: "fx".to_string(),
        session_id,
        cwd,
        canonical_cwd,
        title: compact_preview(&title, 120),
        preview,
        created_at: created_at.or_else(|| metadata.created().ok().map(|v| millis(Some(v)))),
    })
}

fn latest_fx_tail_metadata_from_file(
    file: &mut File,
    len: u64,
) -> (Option<String>, Option<String>) {
    let start = len.saturating_sub(MAX_TAIL_BYTES);
    if file.seek(SeekFrom::Start(start)).is_err() {
        return (None, None);
    }
    let mut bytes = Vec::new();
    if file.take(MAX_TAIL_BYTES).read_to_end(&mut bytes).is_err() {
        return (None, None);
    }
    let text = String::from_utf8_lossy(&bytes);
    let mut latest_title = None;
    let mut latest_workspace = None;
    for line in text.lines() {
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("kind").and_then(Value::as_str) != Some("set") {
            continue;
        }
        match value.get("key").and_then(Value::as_str) {
            Some("title") => {
                if let Some(title) = value
                    .get("value")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    latest_title = Some(title.to_string());
                }
            }
            Some("workspace") => {
                if let Some(workspace) = value
                    .get("value")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    latest_workspace = Some(workspace.to_string());
                }
            }
            _ => {}
        }
    }
    (latest_title, latest_workspace)
}

fn parse_codex_record(path: &Path, metadata: &fs::Metadata) -> Option<IndexedRecord> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let first = match read_bounded_line(&mut reader, MAX_CODEX_LINE_BYTES).ok()? {
        BoundedLine::Line { value, .. } => value,
        BoundedLine::Eof | BoundedLine::TooLong { .. } => return None,
    };
    let meta = serde_json::from_str::<Value>(first.trim_end()).ok()?;
    if meta.get("type").and_then(Value::as_str) != Some("session_meta") {
        return None;
    }
    let payload = meta.get("payload")?;
    let session_id = string_at(payload, &["id"])?;
    let cwd = string_at(payload, &["cwd"])?;
    let canonical_cwd = canonical_cwd_string(Path::new(&cwd));
    let preview = first_codex_prompt(&mut reader);
    Some(IndexedRecord {
        path: path.display().to_string(),
        mtime_ms: millis(metadata.modified().ok()),
        size: metadata.len(),
        adapter: "codex".to_string(),
        session_id,
        cwd,
        canonical_cwd,
        title: preview
            .clone()
            .map(|text| compact_preview(&text, 120))
            .unwrap_or_else(|| "codex conversation".to_string()),
        preview,
        created_at: metadata.created().ok().map(|value| millis(Some(value))),
    })
}

fn first_codex_prompt(reader: &mut BufReader<File>) -> Option<String> {
    let mut consumed = 0_u64;
    while consumed < MAX_HEAD_BYTES {
        let line = match read_bounded_line(reader, MAX_CODEX_LINE_BYTES).ok()? {
            BoundedLine::Eof => return None,
            BoundedLine::TooLong { consumed: read } => {
                consumed = consumed.saturating_add(read);
                continue;
            }
            BoundedLine::Line {
                value,
                consumed: read,
            } => {
                consumed = consumed.saturating_add(read);
                value
            }
        };
        let Ok(value) = serde_json::from_str::<Value>(line.trim_end()) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) == Some("event_msg")
            && value
                .get("payload")
                .and_then(|payload| payload.get("type"))
                .and_then(Value::as_str)
                == Some("user_message")
            && let Some(text) = value
                .get("payload")
                .and_then(|payload| string_at(payload, &["message"]))
            && let Some(preview) = prompt_preview(&text)
        {
            return Some(preview);
        }
        if value.get("type").and_then(Value::as_str) == Some("response_item")
            && let Some(payload) = value.get("payload")
            && payload.get("role").and_then(Value::as_str) == Some("user")
            && let Some(text) = message_text(payload)
            && let Some(preview) = prompt_preview(&text)
        {
            return Some(preview);
        }
    }
    None
}

fn parse_grok_record(
    path: &Path,
    metadata: &fs::Metadata,
    session_id: &str,
    cwd: &str,
    canonical_cwd: &str,
) -> Option<IndexedRecord> {
    let preview = first_grok_prompt(path);
    let title = preview
        .clone()
        .map(|text| compact_preview(&text, 120))
        .unwrap_or_else(|| "grok conversation".to_string());
    Some(IndexedRecord {
        path: path.display().to_string(),
        mtime_ms: millis(metadata.modified().ok()),
        size: metadata.len(),
        adapter: "grok".to_string(),
        session_id: session_id.to_string(),
        cwd: cwd.to_string(),
        canonical_cwd: canonical_cwd.to_string(),
        title,
        preview,
        created_at: metadata.created().ok().map(|value| millis(Some(value))),
    })
}

fn first_grok_prompt(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut consumed = 0_u64;
    while consumed < MAX_HEAD_BYTES {
        let line = match read_bounded_line(&mut reader, MAX_GROK_LINE_BYTES).ok()? {
            BoundedLine::Eof => return None,
            BoundedLine::TooLong { consumed: read } => {
                consumed = consumed.saturating_add(read);
                continue;
            }
            BoundedLine::Line {
                value,
                consumed: read,
            } => {
                consumed = consumed.saturating_add(read);
                value
            }
        };
        let Ok(value) = serde_json::from_str::<Value>(line.trim_end()) else {
            continue;
        };
        // Grok persists injected project/skill reminders as synthetic user
        // records; skip them so the real first user prompt becomes the title.
        if value.get("synthetic_reason").is_some() {
            continue;
        }
        let is_user = value.get("role").and_then(Value::as_str) == Some("user")
            || value.get("type").and_then(Value::as_str) == Some("user")
            || value
                .get("message")
                .and_then(|msg| msg.get("role"))
                .and_then(Value::as_str)
                == Some("user");
        if is_user
            && let Some(text) = message_text(&value)
            && let Some(preview) = prompt_preview(&text)
        {
            return Some(preview);
        }
    }
    None
}

fn first_antigravity_prompt(path: &Path) -> Option<String> {
    let file = File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut consumed = 0_u64;
    while consumed < MAX_HEAD_BYTES {
        let line = match read_bounded_line(&mut reader, MAX_ANTIGRAVITY_LINE_BYTES).ok()? {
            BoundedLine::Eof => return None,
            BoundedLine::TooLong { consumed: read } => {
                consumed = consumed.saturating_add(read);
                continue;
            }
            BoundedLine::Line {
                value,
                consumed: read,
            } => {
                consumed = consumed.saturating_add(read);
                value
            }
        };
        let Ok(value) = serde_json::from_str::<Value>(line.trim_end()) else {
            continue;
        };
        if value.get("type").and_then(Value::as_str) == Some("USER_INPUT")
            && let Some(raw) = value.get("content").and_then(Value::as_str)
        {
            let clean = antigravity::unwrap_user_request(raw);
            if let Some(preview) = prompt_preview(clean) {
                return Some(preview);
            }
        }
    }
    None
}

fn prompt_preview(text: &str) -> Option<String> {
    let clean = crate::transcript::session_preview_text(text)?;
    (!is_system_wrapper_text(&clean)).then(|| compact_preview(&clean, 180))
}

fn is_system_wrapper_text(text: &str) -> bool {
    let trimmed = text.trim_start();
    trimmed.starts_with("<permissions")
        || trimmed.starts_with("<environment_context")
        || trimmed.starts_with("<collaboration_mode")
        || trimmed.starts_with("<turn_aborted")
        || trimmed.starts_with("# AGENTS.md")
        || trimmed.starts_with("<command-name>")
        || trimmed.starts_with("<local-command-caveat>")
}

fn percent_decode_grok_cwd(encoded: &str) -> Option<String> {
    let bytes = encoded.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return None;
            }
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    let decoded = String::from_utf8(out).ok()?;
    decoded.starts_with('/').then_some(decoded)
}

fn entry_id(adapter: &str, session_id: &str) -> String {
    format!("{adapter}:{session_id}")
}

fn record_to_entry(record: IndexedRecord) -> HistoryEntry {
    let id = entry_id(&record.adapter, &record.session_id);
    HistoryEntry {
        id,
        adapter: record.adapter,
        session_id: record.session_id,
        cwd_exists: Path::new(&record.cwd).is_dir(),
        cwd: record.cwd,
        title: record.title,
        preview: record.preview,
        transcript_path: record.path,
        last_active_at: record.mtime_ms,
        created_at: record.created_at,
        active: false,
        pane_id: None,
        agent_id: None,
        status: None,
        model: None,
        effort: None,
    }
}

fn records_to_entries(records: Vec<IndexedRecord>) -> Vec<HistoryEntry> {
    let mut by_id = HashMap::<String, HistoryEntry>::new();
    for record in records {
        insert_newest(&mut by_id, record_to_entry(record));
    }
    by_id.into_values().collect()
}

fn matching_local_group(state: &AppState, cwd: &str) -> Result<Option<String>, String> {
    let target = canonical_or_original(Path::new(cwd));
    Ok(state.list_groups()?.into_iter().find_map(|group| {
        if group.scope != WorkspaceScope::Terminal || group.remote.is_some() {
            return None;
        }
        let matches = group
            .base_repo
            .as_deref()
            .into_iter()
            .chain(std::iter::once(group.dir.as_str()))
            .any(|candidate| canonical_or_original(Path::new(candidate)) == target);
        matches.then_some(group.id)
    }))
}

fn canonical_or_original(path: &Path) -> PathBuf {
    path.canonicalize().unwrap_or_else(|_| path.to_path_buf())
}

fn canonical_cwd_string(path: &Path) -> String {
    let resolved = canonical_or_original(path);
    let text = resolved.display().to_string();
    if text.len() > 1 {
        text.trim_end_matches('/').to_string()
    } else {
        text
    }
}

fn merge_qmux_state(state: &AppState, entries: &mut [HistoryEntry]) -> Result<(), String> {
    let agents = state.list_agents()?;
    let recent = state.list_recent_sessions(2_000)?;
    for entry in entries {
        let live = agents.iter().find(|agent| {
            agent.adapter == entry.adapter
                && (agent.session_id.as_deref() == Some(entry.session_id.as_str())
                    || agent.transcript_path.as_deref() == Some(entry.transcript_path.as_str()))
        });
        let cached = recent.iter().find(|session| {
            session.adapter == entry.adapter
                && (session.session_id.as_deref() == Some(entry.session_id.as_str())
                    || session.transcript_path.as_deref() == Some(entry.transcript_path.as_str()))
        });
        if let Some(agent) = live {
            entry.active = agent.pane_id.is_some();
            entry.pane_id = agent.pane_id.clone();
            entry.agent_id = Some(agent.id.clone());
            entry.status = Some(agent.status);
            entry.model = agent.model.clone();
            entry.effort = agent.effort.clone();
        } else if let Some(session) = cached {
            entry.pane_id = session.pane_id.clone();
            entry.agent_id = session.agent_id.clone();
            entry.status = session.status;
            entry.model = session.model.clone();
            entry.effort = session.effort.clone();
            entry.active = session.pane_id.is_some();
            if entry.preview.is_none() {
                entry.preview = session.preview.clone();
            }
        }
    }
    Ok(())
}

fn message_text(value: &Value) -> Option<String> {
    let message = value.get("message").unwrap_or(value);
    match message.get("content")? {
        Value::String(text) => non_empty(text),
        Value::Array(items) => items.iter().find_map(|item| {
            let kind = item.get("type").and_then(Value::as_str);
            if kind.is_some_and(|kind| kind != "text" && kind != "input_text") {
                return None;
            }
            item.get("text").and_then(Value::as_str).and_then(non_empty)
        }),
        _ => None,
    }
}

fn string_at(value: &Value, path: &[&str]) -> Option<String> {
    let mut current = value;
    for key in path {
        current = current.get(*key)?;
    }
    current.as_str().and_then(non_empty)
}

fn non_empty(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_string())
}

fn compact_preview(value: &str, max_chars: usize) -> String {
    let compact = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut chars = compact.chars();
    let head = chars.by_ref().take(max_chars).collect::<String>();
    if chars.next().is_some() {
        format!("{head}…")
    } else {
        head
    }
}

#[derive(Debug, PartialEq, Eq)]
enum BoundedLine {
    Eof,
    Line { value: String, consumed: u64 },
    TooLong { consumed: u64 },
}

/// Reads and consumes one complete line without ever allocating more than
/// `max_bytes`. Oversized lines are drained through the next newline so the
/// following call starts at a real JSONL record instead of parsing a fragment.
fn read_bounded_line(reader: &mut impl BufRead, max_bytes: usize) -> io::Result<BoundedLine> {
    let mut bytes = Vec::with_capacity(max_bytes.min(64 * 1024));
    let mut consumed = 0_u64;
    let mut too_long = false;
    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            return if consumed == 0 {
                Ok(BoundedLine::Eof)
            } else if too_long {
                Ok(BoundedLine::TooLong { consumed })
            } else {
                Ok(BoundedLine::Line {
                    value: String::from_utf8_lossy(&bytes).into_owned(),
                    consumed,
                })
            };
        }
        let newline = buffer.iter().position(|byte| *byte == b'\n');
        let take = newline.map_or(buffer.len(), |index| index + 1);
        consumed = consumed.saturating_add(take as u64);
        if !too_long {
            let remaining = max_bytes.saturating_sub(bytes.len());
            if take > remaining {
                too_long = true;
                bytes.clear();
            } else {
                bytes.extend_from_slice(&buffer[..take]);
            }
        }
        reader.consume(take);
        if newline.is_some() {
            return if too_long {
                Ok(BoundedLine::TooLong { consumed })
            } else {
                Ok(BoundedLine::Line {
                    value: String::from_utf8_lossy(&bytes).into_owned(),
                    consumed,
                })
            };
        }
    }
}

fn millis(value: Option<SystemTime>) -> u128 {
    value
        .and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_millis())
        .unwrap_or_default()
}

fn insert_newest(entries: &mut HashMap<String, HistoryEntry>, entry: HistoryEntry) {
    match entries.get(&entry.id) {
        Some(existing) if existing.last_active_at >= entry.last_active_at => {}
        _ => {
            entries.insert(entry.id.clone(), entry);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qmux-history-{label}-{}-{}",
            std::process::id(),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn temp_file(name: &str, contents: &str) -> PathBuf {
        let dir = temp_dir("file");
        let path = dir.join(name);
        let mut file = File::create(&path).unwrap();
        file.write_all(contents.as_bytes()).unwrap();
        path
    }

    #[test]
    fn history_preview_removes_attachment_and_context_prefixes() {
        let raw = format!(
            "<image path=\"/tmp/{}\"></image> investigate the browser",
            "a".repeat(300)
        );
        assert_eq!(
            prompt_preview(&raw).as_deref(),
            Some("investigate the browser")
        );
        assert_eq!(
            prompt_preview("<user_info>OS details</user_info> fix the icon").as_deref(),
            Some("fix the icon")
        );
        assert_eq!(prompt_preview("<user_info>OS details</user_info>"), None);
    }

    #[test]
    fn reads_claude_cwd_prompt_and_latest_title() {
        let path = temp_file(
            "12345678-1234-1234-1234-123456789abc.jsonl",
            concat!(
                "{\"type\":\"user\",\"cwd\":\"/tmp/project\",\"message\":{\"content\":\"first prompt\"}}\n",
                "{\"type\":\"ai-title\",\"aiTitle\":\"Useful title\"}\n"
            ),
        );
        let meta = fs::metadata(&path).unwrap();
        let record = parse_claude_record(&path, &meta).unwrap();
        assert_eq!(record.cwd, "/tmp/project");
        assert_eq!(record.preview.as_deref(), Some("first prompt"));
        assert_eq!(record.title, "Useful title");
    }

    #[test]
    fn reads_codex_session_metadata_and_skips_system_wrapper_prompts() {
        let path = temp_file(
            "rollout-example.jsonl",
            concat!(
                "{\"type\":\"session_meta\",\"payload\":{\"id\":\"sess-1\",\"cwd\":\"/tmp/repo\"}}\n",
                "{\"type\":\"response_item\",\"payload\":{\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"<environment_context>ignored</environment_context>\"}]}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"fix the bug\"}}\n"
            ),
        );
        let meta = fs::metadata(&path).unwrap();
        let record = parse_codex_record(&path, &meta).unwrap();
        assert_eq!(
            entry_id(&record.adapter, &record.session_id),
            "codex:sess-1"
        );
        assert_eq!(record.title, "fix the bug");
    }

    #[test]
    fn scans_codex_sessions_incrementally_and_hits_cache() {
        let root = temp_dir("codex-inc");
        let path = root.join("rollout-archived.jsonl");
        fs::write(
            &path,
            concat!(
                "{\"type\":\"session_meta\",\"payload\":{\"id\":\"archived-1\",\"cwd\":\"/tmp/repo\"}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"old task\"}}\n"
            ),
        )
        .unwrap();
        let mut cache = IndexCache::default();
        let mut seen = HashSet::new();
        assert!(scan_codex_incremental(&root, &mut cache, &mut seen));
        assert_eq!(
            cache
                .records_by_path
                .get(&path.display().to_string())
                .map(|r| r.title.as_str()),
            Some("old task")
        );
        // Second pass on unchanged file reports no dirty writes (stat-only cache hit).
        let mut seen_again = HashSet::new();
        assert!(!scan_codex_incremental(&root, &mut cache, &mut seen_again));
    }

    #[test]
    fn scans_grok_group_chat_history_and_decodes_cwd() {
        let group = temp_dir("grok-group");
        let sess = group.join("grok-sess-1");
        fs::create_dir_all(&sess).unwrap();
        let path = sess.join("chat_history.jsonl");
        fs::write(
            &path,
            concat!(
                "{\"type\":\"user\",\"synthetic_reason\":\"skill\",\"content\":\"injected reminder\"}\n",
                "{\"role\":\"user\",\"content\":\"check grok directory history\"}\n"
            ),
        )
        .unwrap();
        let mut cache = IndexCache::default();
        let mut seen = HashSet::new();
        assert!(scan_grok_group(
            &group,
            "/tmp/repo",
            "/tmp/repo",
            &mut cache,
            &mut seen
        ));
        let rec = cache
            .records_by_path
            .get(&path.display().to_string())
            .unwrap();
        assert_eq!(rec.adapter, "grok");
        assert_eq!(rec.session_id, "grok-sess-1");
        assert_eq!(rec.title, "check grok directory history");
        assert_eq!(
            percent_decode_grok_cwd("%2FUsers%2Ftest%2Frepo").as_deref(),
            Some("/Users/test/repo")
        );
    }

    #[test]
    fn directory_pagination_filters_and_available_adapters_work() {
        let project = temp_dir("page-project");
        let other = temp_dir("page-other");
        let canonical_project = canonical_cwd_string(&project);
        let canonical_other = canonical_cwd_string(&other);

        let state_root = temp_dir("state-root");
        let state = AppState::new(crate::config::QmuxConfig {
            workspace_root: state_root.clone(),
            socket_path: state_root.join("qmux.sock"),
            adapters: Default::default(),
            remotes: Default::default(),
            legacy_claude_binary: None,
            claude_plugin_dir: state_root.join("claude-plugin"),
            opencode_plugin_dir: state_root.join("opencode-plugin"),
            pi_extension_dir: state_root.join("pi-extension"),
            cursor_plugin_dir: state_root.join("cursor-plugin"),
        });
        let idx_path = index_file_path(&state);
        let now = Instant::now();
        {
            let mut guard = INDEX_CACHE.lock().unwrap();
            let cache = guard.entry(idx_path).or_default();
            cache.loaded_from_disk = true;
            cache.last_global_reconcile = Some(now);
            cache
                .reconciled_grok_cwds
                .insert(canonical_project.clone(), now);

            for (i, (adapter, title, mtime)) in [
                ("claude", "fix scroll restoration", 4000_u128),
                ("codex", "add sqlite index", 3000_u128),
                ("grok", "fix grok chat history", 2000_u128),
            ]
            .into_iter()
            .enumerate()
            {
                let path = project.join(format!("s{i}.jsonl"));
                fs::write(&path, "").unwrap();
                cache.records_by_path.insert(
                    path.display().to_string(),
                    IndexedRecord {
                        path: path.display().to_string(),
                        mtime_ms: mtime,
                        size: 0,
                        adapter: adapter.to_string(),
                        session_id: format!("sess-{i}"),
                        cwd: project.display().to_string(),
                        canonical_cwd: canonical_project.clone(),
                        title: title.to_string(),
                        preview: Some(title.to_string()),
                        created_at: Some(mtime),
                    },
                );
            }
            // Entry in a different directory must be excluded.
            let other_path = other.join("other.jsonl");
            fs::write(&other_path, "").unwrap();
            cache.records_by_path.insert(
                other_path.display().to_string(),
                IndexedRecord {
                    path: other_path.display().to_string(),
                    mtime_ms: 9000,
                    size: 0,
                    adapter: "claude".to_string(),
                    session_id: "sess-other".to_string(),
                    cwd: other.display().to_string(),
                    canonical_cwd: canonical_other,
                    title: "unrelated directory".to_string(),
                    preview: None,
                    created_at: Some(9000),
                },
            );
        }

        // Page 1 (limit 2) returns newest 2 entries + all 3 available adapters.
        let page1 = list_directory(
            &state,
            DirectoryHistoryRequest {
                cwd: project.display().to_string(),
                query: None,
                adapter: None,
                cursor: None,
                limit: Some(2),
                refresh: false,
            },
        )
        .unwrap();
        assert_eq!(page1.entries.len(), 2);
        assert_eq!(page1.entries[0].id, "claude:sess-0");
        assert_eq!(page1.entries[1].id, "codex:sess-1");
        assert!(page1.has_more);
        assert_eq!(page1.available_adapters, vec!["claude", "codex", "grok"]);

        // Page 2 using cursor returns the 3rd entry and ends pagination.
        let page2 = list_directory(
            &state,
            DirectoryHistoryRequest {
                cwd: project.display().to_string(),
                query: None,
                adapter: None,
                cursor: page1.next_cursor,
                limit: Some(2),
                refresh: false,
            },
        )
        .unwrap();
        assert_eq!(page2.entries.len(), 1);
        assert_eq!(page2.entries[0].id, "grok:sess-2");
        assert!(!page2.has_more);

        // Adapter filter narrows rows while preserving full directory available_adapters.
        let filtered = list_directory(
            &state,
            DirectoryHistoryRequest {
                cwd: project.display().to_string(),
                query: Some("fix".to_string()),
                adapter: Some("grok".to_string()),
                cursor: None,
                limit: Some(10),
                refresh: false,
            },
        )
        .unwrap();
        assert_eq!(filtered.entries.len(), 1);
        assert_eq!(filtered.entries[0].id, "grok:sess-2");
        assert_eq!(filtered.available_adapters, vec!["claude", "codex", "grok"]);
    }

    #[test]
    fn extracts_antigravity_user_request_prompt() {
        let path = temp_file(
            "transcript.jsonl",
            "{\"type\":\"USER_INPUT\",\"content\":\"<USER_REQUEST>\\nbuild directory history\\n</USER_REQUEST>\"}\n",
        );
        assert_eq!(
            first_antigravity_prompt(&path).as_deref(),
            Some("build directory history")
        );
    }

    #[test]
    fn persists_and_reloads_index_roundtrip() {
        let dir = temp_dir("persist");
        let index_path = dir.join("history-index.json");
        let rec = IndexedRecord {
            path: "/tmp/a.jsonl".to_string(),
            mtime_ms: 1234,
            size: 56,
            adapter: "claude".to_string(),
            session_id: "sess-1234567890123456".to_string(),
            cwd: "/tmp/repo".to_string(),
            canonical_cwd: "/tmp/repo".to_string(),
            title: "hello world".to_string(),
            preview: Some("hello world".to_string()),
            created_at: Some(1200),
        };
        save_persisted_index(&index_path, std::slice::from_ref(&rec)).unwrap();
        let mut cache = IndexCache::default();
        load_persisted_index(&index_path, &mut cache);
        let loaded = cache.records_by_path.get("/tmp/a.jsonl").unwrap();
        assert_eq!(loaded.title, "hello world");
        assert_eq!(loaded.size, 56);
    }

    #[test]
    fn preview_normalization_is_bounded() {
        assert_eq!(compact_preview("  a\n b\t c ", 20), "a b c");
        assert_eq!(compact_preview("abcdef", 3), "abc…");
    }

    #[test]
    fn oversized_jsonl_line_is_drained_before_the_next_record() {
        let input = format!("{}\nnext\n", "x".repeat(12));
        let mut reader = BufReader::new(input.as_bytes());
        assert_eq!(
            read_bounded_line(&mut reader, 8).unwrap(),
            BoundedLine::TooLong { consumed: 13 }
        );
        assert_eq!(
            read_bounded_line(&mut reader, 8).unwrap(),
            BoundedLine::Line {
                value: "next\n".to_string(),
                consumed: 5,
            }
        );
    }

    #[test]
    fn parse_fx_record_indexes_root_sessions_and_uses_latest_title() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-history-fx-test-{}-{}",
            std::process::id(),
            millis(Some(SystemTime::now()))
        ));
        let root_dir = dir.join("9oeLHZzk_fs5");
        let child_dir = dir.join("ChildSub_123");
        let empty_dir = dir.join("EmptySess_99");
        fs::create_dir_all(&root_dir).unwrap();
        fs::create_dir_all(&child_dir).unwrap();
        fs::create_dir_all(&empty_dir).unwrap();

        let root_log = root_dir.join("log.jsonl");
        fs::write(
            &root_log,
            concat!(
                r#"{"v":1,"seq":1,"ts":1700000000000,"kind":"session_created","id":"9oeLHZzk_fs5","workspace":"/tmp/project-a","role":"root","host":"app","crc":"00000000"}"#, "\n",
                r#"{"v":1,"seq":2,"ts":1700000000100,"kind":"item","turn":1,"type":"user","data":{"text":"Add fx support","images":[],"work_id":null},"crc":"00000000"}"#, "\n",
                r#"{"v":1,"seq":3,"ts":1700000000200,"kind":"set","key":"title","value":"Initial Title","crc":"00000000"}"#, "\n",
                r#"{"v":1,"seq":4,"ts":1700000000300,"kind":"set","key":"title","value":"Renamed FX Session","crc":"00000000"}"#, "\n",
            ),
        )
        .unwrap();
        let meta = fs::metadata(&root_log).unwrap();
        let record = parse_fx_record(&root_log, &meta).expect("root fx session indexed");
        assert_eq!(record.adapter, "fx");
        assert_eq!(record.session_id, "9oeLHZzk_fs5");
        assert_eq!(record.cwd, "/tmp/project-a");
        assert_eq!(record.title, "Renamed FX Session");
        assert_eq!(record.preview.as_deref(), Some("Add fx support"));
        assert_eq!(record.created_at, Some(1700000000000));

        // Child subagent sessions are excluded.
        let child_log = child_dir.join("log.jsonl");
        fs::write(
            &child_log,
            concat!(
                r#"{"v":1,"seq":1,"ts":1700000000000,"kind":"session_created","id":"ChildSub_123","workspace":"/tmp/project-a","role":"child","host":"child","crc":"00000000"}"#, "\n",
                r#"{"v":1,"seq":2,"ts":1700000000100,"kind":"item","turn":1,"type":"user","data":{"text":"subagent task","images":[]},"crc":"00000000"}"#, "\n",
            ),
        )
        .unwrap();
        let child_meta = fs::metadata(&child_log).unwrap();
        assert!(parse_fx_record(&child_log, &child_meta).is_none());

        // Empty sessions with no user turns are excluded.
        let empty_log = empty_dir.join("log.jsonl");
        fs::write(
            &empty_log,
            r#"{"v":1,"seq":1,"ts":1700000000000,"kind":"session_created","id":"EmptySess_99","workspace":"/tmp/project-a","role":"root","host":"app","crc":"00000000"}"#,
        )
        .unwrap();
        let empty_meta = fs::metadata(&empty_log).unwrap();
        assert!(parse_fx_record(&empty_log, &empty_meta).is_none());

        let _ = fs::remove_dir_all(dir);
    }
}
