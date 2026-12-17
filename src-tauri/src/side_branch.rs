use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

pub const DEFAULT_GEMINI_MODEL: &str = "gemini-4-neon";
const SIDE_BRANCHES_DIR: &str = "side-branches";
const PREFIX_BLOBS_DIR: &str = "prefixes";
const MAX_L3_TURN_CHARS: usize = 8_000;
const MAX_L2_ENTRIES: usize = 60;

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);
static BRANCH_STORE_LOCK: LazyLock<Mutex<()>> = LazyLock::new(|| Mutex::new(()));

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SideBranchRole {
    User,
    Assistant,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SideBranchErrorKind {
    Unconfigured,
    AuthRejected,
    PaidTierRequired,
    RateLimited,
    ModelNotFound,
    StreamInterrupted,
    NetworkError,
    ApiError,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBranchError {
    pub kind: SideBranchErrorKind,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_sec: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBranchToolTrace {
    pub id: String,
    pub name: String,
    pub summary: String,
    pub duration_ms: u64,
    pub output_preview: String,
    #[serde(default)]
    pub is_error: bool,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBranchMessage {
    pub id: String,
    pub role: SideBranchRole,
    pub text: String,
    #[serde(default)]
    pub tool_calls: Vec<SideBranchToolTrace>,
    pub created_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<SideBranchError>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParentTranscriptTurn {
    pub role: String,
    pub text: String,
}

/// Write-once content-addressed L2 + L3 frozen context blob stored at
/// `.qmux/side-branches/prefixes/<prefix_hash>.json` and shared by all sibling
/// branches forked from the same parent turn.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrozenPrefixBlob {
    pub prefix_hash: String,
    #[serde(default)]
    pub l2_snapshot: String,
    #[serde(default)]
    pub l3_turns: Vec<ParentTranscriptTurn>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBranch {
    pub id: String,
    pub scope_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_branch_id: Option<String>,
    pub anchor_turn_key: String,
    pub anchor_turn_index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_quote: Option<String>,
    pub title: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub prefix_hash: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_cwd: Option<String>,
    /// Legacy inline L2 snapshot (retained for backward-compatible reads only;
    /// new branches store L2+L3 once in `prefixes/<prefix_hash>.json`).
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub frozen_l2_snapshot: String,
    /// Legacy inline L3 parent turns (retained for backward-compatible reads only).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub frozen_l3_turns: Vec<ParentTranscriptTurn>,
    pub messages: Vec<SideBranchMessage>,
}

/// Public wire representation returned to the frontend (omits internal frozen
/// L2/L3 blobs so payloads stay small).
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SideBranchSummary {
    pub id: String,
    pub scope_key: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parent_branch_id: Option<String>,
    pub anchor_turn_key: String,
    pub anchor_turn_index: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anchor_quote: Option<String>,
    pub title: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub prefix_hash: String,
    pub messages: Vec<SideBranchMessage>,
}

impl From<&SideBranch> for SideBranchSummary {
    fn from(branch: &SideBranch) -> Self {
        Self {
            id: branch.id.clone(),
            scope_key: branch.scope_key.clone(),
            parent_branch_id: branch.parent_branch_id.clone(),
            anchor_turn_key: branch.anchor_turn_key.clone(),
            anchor_turn_index: branch.anchor_turn_index,
            anchor_quote: branch.anchor_quote.clone(),
            title: branch.title.clone(),
            created_at_ms: branch.created_at_ms,
            updated_at_ms: branch.updated_at_ms,
            prefix_hash: branch.prefix_hash.clone(),
            messages: branch.messages.clone(),
        }
    }
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScopeBranchFile {
    version: u32,
    scope_key: String,
    branches: Vec<SideBranch>,
}

pub fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn new_id(prefix: &str) -> String {
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    format!("{prefix}-{}-{seq}", now_ms())
}

/// L1: Fixed, byte-stable system instruction shared across every side branch.
pub fn build_l1_system_instruction() -> &'static str {
    "You are a concise, read-only side-branch assistant inside qmux.\n\
The user forked a side question from an active coding-agent transcript so they can inspect code, clarify design choices, or explore alternatives without interrupting the main agent.\n\
Rules:\n\
- You only have read-only tools (read_file, rg_search, list_dir, git_status, git_diff). Never claim you edited files, ran tests, or modified the workspace.\n\
- Be direct, concrete, and concise. Cite exact file paths and line numbers when referencing workspace code.\n\
- Use the frozen parent transcript context provided before the side-branch messages to stay grounded in what the main agent was doing at the fork point."
}

/// L2: Stable workspace snapshot captured once per (cwd, HEAD) at fork time.
pub fn build_l2_workspace_snapshot(cwd: Option<&Path>) -> String {
    let Some(root) = cwd.filter(|p| p.is_dir()) else {
        return "Workspace: (none)".to_string();
    };
    let mut lines = Vec::new();
    lines.push(format!("Workspace root: {}", root.display()));

    if let Some(branch) = run_short_git(root, &["rev-parse", "--abbrev-ref", "HEAD"]) {
        lines.push(format!("Git branch: {branch}"));
    }
    if let Some(sha) = run_short_git(root, &["rev-parse", "--short", "HEAD"]) {
        lines.push(format!("Git HEAD: {sha}"));
    }

    let mut entries = Vec::new();
    if let Ok(read_dir) = fs::read_dir(root) {
        for entry in read_dir.flatten() {
            let name = entry.file_name().to_string_lossy().to_string();
            if matches!(
                name.as_str(),
                ".git" | "node_modules" | "target" | ".qmux" | ".DS_Store"
            ) {
                continue;
            }
            let suffix = if entry.file_type().map(|t| t.is_dir()).unwrap_or(false) {
                "/"
            } else {
                ""
            };
            entries.push(format!("{name}{suffix}"));
        }
    }
    entries.sort();
    entries.truncate(MAX_L2_ENTRIES);
    if !entries.is_empty() {
        lines.push(format!("Top-level entries: {}", entries.join(", ")));
    }
    lines.join("\n")
}

fn run_short_git(root: &Path, args: &[&str]) -> Option<String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(root).args(args);
    let (code, stdout, _) =
        crate::side_branch_tools::run_with_timeout(cmd, std::time::Duration::from_secs(2)).ok()?;
    if code != 0 {
        return None;
    }
    let text = stdout.trim().to_string();
    if text.is_empty() { None } else { Some(text) }
}

/// L3: Canonicalize parent transcript turns so volatile whitespace/sizing
/// produces byte-identical prefix bytes across sibling branches.
pub fn canonicalize_l3_turns(turns: &[ParentTranscriptTurn]) -> Vec<ParentTranscriptTurn> {
    turns
        .iter()
        .filter_map(|turn| {
            let text = turn.text.trim();
            if text.is_empty() {
                return None;
            }
            let role = if turn.role.eq_ignore_ascii_case("assistant")
                || turn.role.eq_ignore_ascii_case("model")
            {
                "assistant".to_string()
            } else {
                "user".to_string()
            };
            Some(ParentTranscriptTurn {
                role,
                text: truncate_middle(text, MAX_L3_TURN_CHARS),
            })
        })
        .collect()
}

fn truncate_middle(input: &str, max_chars: usize) -> String {
    let count = input.chars().count();
    if count <= max_chars {
        return input.to_string();
    }
    let head_len = (max_chars * 2) / 3;
    let tail_len = max_chars.saturating_sub(head_len).saturating_sub(32);
    let head: String = input.chars().take(head_len).collect();
    let tail: String = input.chars().skip(count.saturating_sub(tail_len)).collect();
    format!(
        "{head}\n… [truncated {} chars] …\n{tail}",
        count - head_len - tail_len
    )
}

/// Computes a deterministic SHA-256 hex digest over L1 + L2 + L3.
pub fn compute_prefix_hash(
    l1_system: &str,
    l1_tools_json: &str,
    l2_snapshot: &str,
    l3_turns: &[ParentTranscriptTurn],
) -> String {
    let mut hasher = Sha256::new();
    hasher.update(b"L1_SYSTEM\0");
    hasher.update(l1_system.as_bytes());
    hasher.update(b"\0L1_TOOLS\0");
    hasher.update(l1_tools_json.as_bytes());
    hasher.update(b"\0L2_WORKSPACE\0");
    hasher.update(l2_snapshot.as_bytes());
    hasher.update(b"\0L3_TURNS\0");
    for turn in l3_turns {
        hasher.update(turn.role.as_bytes());
        hasher.update(b":");
        hasher.update(turn.text.as_bytes());
        hasher.update(b"\0");
    }
    format!("{:x}", hasher.finalize())
}

/// Estimates token count (~4 bytes per token) for L1 + L2 + L3 cache promotion decisions.
pub fn estimate_prefix_tokens(
    l1_system: &str,
    l1_tools_json: &str,
    l2_snapshot: &str,
    l3_turns: &[ParentTranscriptTurn],
) -> usize {
    let mut bytes = l1_system.len() + l1_tools_json.len() + l2_snapshot.len();
    for turn in l3_turns {
        bytes += turn.role.len() + turn.text.len() + 16;
    }
    bytes / 4
}

/// Derives a concise branch title from the user's prompt or selected quote,
/// falling back to "Side N".
pub fn derive_branch_title(prompt: &str, quote: Option<&str>, existing_count: usize) -> String {
    let candidate = prompt.trim();
    let source = if candidate.len() >= 3 {
        candidate
    } else if let Some(q) = quote.map(str::trim).filter(|q| q.len() >= 3) {
        q
    } else {
        return format!("Side {}", existing_count + 1);
    };

    let normalized: String = source
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .trim_matches(|c: char| c == '"' || c == '\'' || c == '`' || c == '?')
        .trim()
        .to_string();

    if normalized.is_empty() {
        return format!("Side {}", existing_count + 1);
    }

    let words: Vec<&str> = normalized.split_whitespace().take(6).collect();
    let mut title = words.join(" ");
    if title.chars().count() > 38 {
        title = title
            .chars()
            .take(37)
            .collect::<String>()
            .trim_end()
            .to_string();
        title.push('…');
    }
    title
}

fn scope_file_path(workspace_root: &Path, scope_key: &str) -> PathBuf {
    let mut hasher = Sha256::new();
    hasher.update(scope_key.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    workspace_root
        .join(crate::persistence::STATE_DIR)
        .join(SIDE_BRANCHES_DIR)
        .join(format!("{}.json", &digest[..24]))
}

fn prefix_blob_path(workspace_root: &Path, prefix_hash: &str) -> Result<PathBuf, String> {
    if prefix_hash.is_empty()
        || prefix_hash.len() > 128
        || !prefix_hash
            .bytes()
            .all(|b| b.is_ascii_hexdigit() || b == b'-' || b == b'_')
    {
        return Err("invalid side-branch prefix hash".to_string());
    }
    Ok(workspace_root
        .join(crate::persistence::STATE_DIR)
        .join(SIDE_BRANCHES_DIR)
        .join(PREFIX_BLOBS_DIR)
        .join(format!("{prefix_hash}.json")))
}

/// Persists a content-addressed L2+L3 prefix blob write-once. If the exact
/// `prefix_hash` blob already exists on disk (e.g., from a sibling branch),
/// this is a no-op with zero write amplification.
pub fn save_prefix_blob(workspace_root: &Path, blob: &FrozenPrefixBlob) -> Result<(), String> {
    let path = prefix_blob_path(workspace_root, &blob.prefix_hash)?;
    if path.exists() {
        return Ok(());
    }
    let Some(parent) = path.parent() else {
        return Err("invalid prefix blob path".to_string());
    };
    fs::create_dir_all(parent)
        .map_err(|err| format!("failed to create side-branch prefixes dir: {err}"))?;
    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));

    let encoded = serde_json::to_vec(&blob)
        .map_err(|err| format!("failed to encode side-branch prefix blob: {err}"))?;
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".prefix-{}-{seq}.tmp", std::process::id()));
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|err| format!("failed to create temp prefix blob: {err}"))?;
        file.write_all(&encoded)
            .and_then(|_| file.sync_all())
            .map_err(|err| format!("failed to write temp prefix blob: {err}"))?;
    }
    if path.exists() {
        let _ = fs::remove_file(&tmp_path);
        return Ok(());
    }
    fs::rename(&tmp_path, &path).map_err(|err| {
        let _ = fs::remove_file(&tmp_path);
        format!("failed to commit prefix blob: {err}")
    })
}

/// Loads the frozen L2+L3 prefix for a branch from the content-addressed blob
/// store, falling back cleanly to legacy inline fields if present.
pub fn load_prefix_blob(
    workspace_root: &Path,
    branch: &SideBranch,
) -> Result<FrozenPrefixBlob, String> {
    if let Ok(path) = prefix_blob_path(workspace_root, &branch.prefix_hash) {
        match fs::read_to_string(&path) {
            Ok(raw) => {
                let parsed: FrozenPrefixBlob = serde_json::from_str(&raw)
                    .map_err(|err| format!("failed to parse side-branch prefix blob: {err}"))?;
                return Ok(parsed);
            }
            Err(err) if err.kind() == ErrorKind::NotFound => {}
            Err(err) => return Err(format!("failed to read side-branch prefix blob: {err}")),
        }
    }
    Ok(FrozenPrefixBlob {
        prefix_hash: branch.prefix_hash.clone(),
        l2_snapshot: branch.frozen_l2_snapshot.clone(),
        l3_turns: branch.frozen_l3_turns.clone(),
    })
}

pub fn load_branches(workspace_root: &Path, scope_key: &str) -> Result<Vec<SideBranch>, String> {
    let _guard = BRANCH_STORE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    read_branches_unlocked(workspace_root, scope_key)
}

fn read_branches_unlocked(
    workspace_root: &Path,
    scope_key: &str,
) -> Result<Vec<SideBranch>, String> {
    let path = scope_file_path(workspace_root, scope_key);
    let raw = match fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => return Err(format!("failed to read side branches: {err}")),
    };
    let parsed: ScopeBranchFile = serde_json::from_str(&raw)
        .map_err(|err| format!("failed to parse side branches: {err}"))?;
    Ok(parsed.branches)
}

fn write_branches_unlocked(
    workspace_root: &Path,
    scope_key: &str,
    branches: &[SideBranch],
) -> Result<(), String> {
    let path = scope_file_path(workspace_root, scope_key);
    let Some(parent) = path.parent() else {
        return Err("invalid side-branch storage path".to_string());
    };
    fs::create_dir_all(parent)
        .map_err(|err| format!("failed to create side-branches dir: {err}"))?;
    let _ = fs::set_permissions(parent, fs::Permissions::from_mode(0o700));

    let payload = ScopeBranchFile {
        version: 1,
        scope_key: scope_key.to_string(),
        branches: branches.to_vec(),
    };
    let encoded = serde_json::to_vec_pretty(&payload)
        .map_err(|err| format!("failed to encode side branches: {err}"))?;

    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(".side-branch-{}-{seq}.tmp", std::process::id()));
    {
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp_path)
            .map_err(|err| format!("failed to create temp side-branch file: {err}"))?;
        file.write_all(&encoded)
            .and_then(|_| file.sync_all())
            .map_err(|err| format!("failed to write temp side-branch file: {err}"))?;
    }
    fs::rename(&tmp_path, &path).map_err(|err| {
        let _ = fs::remove_file(&tmp_path);
        format!("failed to commit side-branch file: {err}")
    })
}

pub fn mutate_branches<T>(
    workspace_root: &Path,
    scope_key: &str,
    f: impl FnOnce(&mut Vec<SideBranch>) -> Result<T, String>,
) -> Result<T, String> {
    let _guard = BRANCH_STORE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let mut branches = read_branches_unlocked(workspace_root, scope_key)?;
    let result = f(&mut branches)?;
    write_branches_unlocked(workspace_root, scope_key, &branches)?;
    Ok(result)
}

/// Marks empty, errorless assistant placeholders on branches that have no live
/// in-flight run as `StreamInterrupted` so a hard crash (`SIGKILL`) mid-stream
/// surfaces a clean Retry action after restart. Returns true if any branch changed.
pub fn recover_orphaned_placeholders(
    branches: &mut [SideBranch],
    is_branch_active: impl Fn(&str) -> bool,
) -> bool {
    let mut changed = false;
    for branch in branches.iter_mut() {
        if is_branch_active(&branch.id) {
            continue;
        }
        for msg in branch.messages.iter_mut() {
            if msg.role == SideBranchRole::Assistant
                && msg.text.trim().is_empty()
                && msg.error.is_none()
            {
                msg.error = Some(SideBranchError {
                    kind: SideBranchErrorKind::StreamInterrupted,
                    message: "Stream interrupted before completion.".to_string(),
                    retry_after_sec: None,
                    model: None,
                });
                changed = true;
            }
        }
    }
    changed
}

/// Atomically migrates persisted side branches from `from_scope_key` (e.g.
/// `pane:<id>` before `SessionStart`) into `to_scope_key` (e.g. `session:<id>`),
/// deduplicating by branch ID and removing the obsolete source file.
pub fn migrate_branch_scope(
    workspace_root: &Path,
    from_scope_key: &str,
    to_scope_key: &str,
) -> Result<Vec<SideBranch>, String> {
    let _guard = BRANCH_STORE_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if from_scope_key == to_scope_key {
        return read_branches_unlocked(workspace_root, to_scope_key);
    }
    let from_branches = read_branches_unlocked(workspace_root, from_scope_key)?;
    let mut to_branches = read_branches_unlocked(workspace_root, to_scope_key)?;
    if from_branches.is_empty() {
        return Ok(to_branches);
    }

    let existing_ids: HashSet<String> = to_branches.iter().map(|b| b.id.clone()).collect();
    let mut merged_any = false;
    for mut branch in from_branches {
        if existing_ids.contains(&branch.id) {
            continue;
        }
        branch.scope_key = to_scope_key.to_string();
        to_branches.push(branch);
        merged_any = true;
    }

    if merged_any {
        write_branches_unlocked(workspace_root, to_scope_key, &to_branches)?;
    }
    let old_path = scope_file_path(workspace_root, from_scope_key);
    let _ = fs::remove_file(old_path);
    Ok(to_branches)
}

/// Deletes a branch and all of its nested descendants, returning all removed IDs.
pub fn delete_branch_cascade(
    workspace_root: &Path,
    scope_key: &str,
    branch_id: &str,
) -> Result<Vec<String>, String> {
    mutate_branches(workspace_root, scope_key, |branches| {
        let mut to_remove = HashSet::new();
        to_remove.insert(branch_id.to_string());
        loop {
            let before = to_remove.len();
            for b in branches.iter() {
                if let Some(pid) = &b.parent_branch_id {
                    if to_remove.contains(pid) {
                        to_remove.insert(b.id.clone());
                    }
                }
            }
            if to_remove.len() == before {
                break;
            }
        }
        branches.retain(|b| !to_remove.contains(&b.id));
        let mut removed: Vec<String> = to_remove.into_iter().collect();
        removed.sort();
        Ok(removed)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn prefix_hash_is_byte_identical_across_siblings() {
        let turns_a = canonicalize_l3_turns(&[
            ParentTranscriptTurn {
                role: "user".to_string(),
                text: "  Check token rotation  ".to_string(),
            },
            ParentTranscriptTurn {
                role: "assistant".to_string(),
                text: "Looking at src/auth/jwt.ts".to_string(),
            },
        ]);
        let turns_b = canonicalize_l3_turns(&[
            ParentTranscriptTurn {
                role: "user".to_string(),
                text: "Check token rotation".to_string(),
            },
            ParentTranscriptTurn {
                role: "model".to_string(),
                text: "Looking at src/auth/jwt.ts".to_string(),
            },
        ]);
        let h1 = compute_prefix_hash(
            build_l1_system_instruction(),
            "[]",
            "Workspace: /repo",
            &turns_a,
        );
        let h2 = compute_prefix_hash(
            build_l1_system_instruction(),
            "[]",
            "Workspace: /repo",
            &turns_b,
        );
        assert_eq!(h1, h2);
    }

    #[test]
    fn derive_branch_title_uses_side_n_fallback() {
        assert_eq!(derive_branch_title("", None, 0), "Side 1");
        assert_eq!(derive_branch_title("  ? ", None, 2), "Side 3");
        assert_eq!(
            derive_branch_title("Does middleware check exp before refresh?", None, 0),
            "Does middleware check exp before refr…"
        );
        assert_eq!(
            derive_branch_title("Does middleware check exp?", None, 0),
            "Does middleware check exp"
        );
    }

    #[test]
    fn persistence_round_trip_and_cascading_delete() {
        let dir = std::env::temp_dir().join(format!("qmux-side-branch-test-{}", now_ms()));
        let _ = fs::create_dir_all(&dir);
        let scope = "session-abc";
        let root_branch = SideBranch {
            id: "sb-root".to_string(),
            scope_key: scope.to_string(),
            parent_branch_id: None,
            anchor_turn_key: "t-1".to_string(),
            anchor_turn_index: 1,
            anchor_quote: None,
            title: "Root".to_string(),
            created_at_ms: 1,
            updated_at_ms: 1,
            prefix_hash: "abc".to_string(),
            workspace_cwd: None,
            frozen_l2_snapshot: String::new(),
            frozen_l3_turns: Vec::new(),
            messages: Vec::new(),
        };
        let child_branch = SideBranch {
            id: "sb-child".to_string(),
            parent_branch_id: Some("sb-root".to_string()),
            ..root_branch.clone()
        };
        let sibling_branch = SideBranch {
            id: "sb-sibling".to_string(),
            parent_branch_id: None,
            ..root_branch.clone()
        };

        mutate_branches(&dir, scope, |list| {
            list.push(root_branch);
            list.push(child_branch);
            list.push(sibling_branch);
            Ok(())
        })
        .unwrap();

        let loaded = load_branches(&dir, scope).unwrap();
        assert_eq!(loaded.len(), 3);

        let removed = delete_branch_cascade(&dir, scope, "sb-root").unwrap();
        assert_eq!(removed, vec!["sb-child".to_string(), "sb-root".to_string()]);
        let remaining = load_branches(&dir, scope).unwrap();
        assert_eq!(remaining.len(), 1);
        assert_eq!(remaining[0].id, "sb-sibling");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn recovers_orphaned_placeholders_without_touching_active_runs() {
        let mut branches = vec![
            SideBranch {
                id: "sb-crashed".to_string(),
                scope_key: "session:1".to_string(),
                parent_branch_id: None,
                anchor_turn_key: "t-1".to_string(),
                anchor_turn_index: 0,
                anchor_quote: None,
                title: "Crashed".to_string(),
                created_at_ms: 1,
                updated_at_ms: 1,
                prefix_hash: "h".to_string(),
                workspace_cwd: None,
                frozen_l2_snapshot: String::new(),
                frozen_l3_turns: Vec::new(),
                messages: vec![
                    SideBranchMessage {
                        id: "m1".to_string(),
                        role: SideBranchRole::User,
                        text: "hello".to_string(),
                        tool_calls: Vec::new(),
                        created_at_ms: 1,
                        error: None,
                    },
                    SideBranchMessage {
                        id: "m2".to_string(),
                        role: SideBranchRole::Assistant,
                        text: String::new(),
                        tool_calls: Vec::new(),
                        created_at_ms: 2,
                        error: None,
                    },
                ],
            },
            SideBranch {
                id: "sb-live".to_string(),
                scope_key: "session:1".to_string(),
                parent_branch_id: None,
                anchor_turn_key: "t-1".to_string(),
                anchor_turn_index: 0,
                anchor_quote: None,
                title: "Live".to_string(),
                created_at_ms: 1,
                updated_at_ms: 1,
                prefix_hash: "h".to_string(),
                workspace_cwd: None,
                frozen_l2_snapshot: String::new(),
                frozen_l3_turns: Vec::new(),
                messages: vec![SideBranchMessage {
                    id: "m3".to_string(),
                    role: SideBranchRole::Assistant,
                    text: String::new(),
                    tool_calls: Vec::new(),
                    created_at_ms: 2,
                    error: None,
                }],
            },
        ];

        let changed = recover_orphaned_placeholders(&mut branches, |id| id == "sb-live");
        assert!(changed);
        assert_eq!(
            branches[0].messages[1].error.as_ref().map(|e| e.kind),
            Some(SideBranchErrorKind::StreamInterrupted)
        );
        assert!(branches[1].messages[0].error.is_none());
    }

    #[test]
    fn migrates_scope_atomically_and_deduplicates() {
        let dir = std::env::temp_dir().join(format!("qmux-sb-migrate-{}", now_ms()));
        let _ = fs::create_dir_all(&dir);
        let branch = SideBranch {
            id: "sb-1".to_string(),
            scope_key: "pane:p1".to_string(),
            parent_branch_id: None,
            anchor_turn_key: "t-1".to_string(),
            anchor_turn_index: 0,
            anchor_quote: None,
            title: "Pre-session".to_string(),
            created_at_ms: 1,
            updated_at_ms: 1,
            prefix_hash: "h".to_string(),
            workspace_cwd: None,
            frozen_l2_snapshot: String::new(),
            frozen_l3_turns: Vec::new(),
            messages: Vec::new(),
        };
        mutate_branches(&dir, "pane:p1", |list| {
            list.push(branch);
            Ok(())
        })
        .unwrap();

        let migrated = migrate_branch_scope(&dir, "pane:p1", "session:s1").unwrap();
        assert_eq!(migrated.len(), 1);
        assert_eq!(migrated[0].scope_key, "session:s1");
        assert!(load_branches(&dir, "pane:p1").unwrap().is_empty());
        assert_eq!(load_branches(&dir, "session:s1").unwrap().len(), 1);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn content_addressed_prefix_blob_deduplicates_siblings_and_keeps_scope_lean() {
        let dir = std::env::temp_dir().join(format!("qmux-sb-prefix-{}", now_ms()));
        let _ = fs::create_dir_all(&dir);
        let l3 = canonicalize_l3_turns(&[ParentTranscriptTurn {
            role: "assistant".to_string(),
            text: "UNIQUE_LARGE_TRANSCRIPT_PAYLOAD_SENTINEL".to_string(),
        }]);
        let l2 = "Workspace root: /repo".to_string();
        let hash = compute_prefix_hash(build_l1_system_instruction(), "[]", &l2, &l3);
        let blob = FrozenPrefixBlob {
            prefix_hash: hash.clone(),
            l2_snapshot: l2.clone(),
            l3_turns: l3.clone(),
        };

        // Write twice (simulating two siblings) — second write is a no-op.
        save_prefix_blob(&dir, &blob).unwrap();
        save_prefix_blob(&dir, &blob).unwrap();

        let sibling = SideBranch {
            id: "sb-sib-1".to_string(),
            scope_key: "session:lean".to_string(),
            parent_branch_id: None,
            anchor_turn_key: "t-1".to_string(),
            anchor_turn_index: 0,
            anchor_quote: None,
            title: "Lean".to_string(),
            created_at_ms: 1,
            updated_at_ms: 1,
            prefix_hash: hash.clone(),
            workspace_cwd: None,
            frozen_l2_snapshot: String::new(),
            frozen_l3_turns: Vec::new(),
            messages: Vec::new(),
        };
        mutate_branches(&dir, "session:lean", |list| {
            list.push(sibling.clone());
            Ok(())
        })
        .unwrap();

        let raw_scope = fs::read_to_string(scope_file_path(&dir, "session:lean")).unwrap();
        assert!(
            !raw_scope.contains("UNIQUE_LARGE_TRANSCRIPT_PAYLOAD_SENTINEL"),
            "scope file should reference prefixHash rather than duplicating L3 text"
        );

        let loaded_blob = load_prefix_blob(&dir, &sibling).unwrap();
        assert_eq!(loaded_blob.l2_snapshot, l2);
        assert_eq!(loaded_blob.l3_turns, l3);

        let _ = fs::remove_dir_all(&dir);
    }
}
