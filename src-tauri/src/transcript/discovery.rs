use super::*;

#[derive(Clone, Debug)]
pub(crate) struct TranscriptCandidate {
    pub(crate) path: PathBuf,
    pub(crate) modified: SystemTime,
    pub(crate) session_id: Option<String>,
}

/// All `*.jsonl` transcript files in `dir`, each paired with its mtime and the
/// session id read from its filename. Shared by auto-recovery and the manual
/// session picker so both reason over the same candidate set.
pub(super) fn gather_transcript_candidates(dir: &Path) -> Result<Vec<TranscriptCandidate>, String> {
    gather_transcript_candidates_in(dir, false)
}

pub(crate) fn gather_transcript_candidates_recursive(
    dir: &Path,
) -> Result<Vec<TranscriptCandidate>, String> {
    gather_transcript_candidates_in(dir, true)
}

fn gather_transcript_candidates_in(
    dir: &Path,
    recursive: bool,
) -> Result<Vec<TranscriptCandidate>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => {
            return Err(format!(
                "failed to inspect transcript directory {}: {err}",
                dir.display()
            ));
        }
    };

    let mut candidates = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            continue;
        };
        let path = entry.path();
        // DirectoryEntry::metadata follows symlinks. Recursing on that result lets a
        // link cycle overflow the stack and lets a link under the global Codex session
        // root pull unrelated filesystem trees into the picker scan. Classify with
        // lstat-style file_type instead and ignore links entirely.
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            if recursive {
                candidates.extend(gather_transcript_candidates_in(&path, true)?);
            }
            continue;
        }
        if !file_type.is_file()
            || path.extension().and_then(|extension| extension.to_str()) != Some("jsonl")
        {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        candidates.push(TranscriptCandidate {
            session_id: session_id_from_transcript_path(&path),
            path,
            modified,
        });
    }

    Ok(candidates)
}

/// Transcript paths bound to agents other than `agent_id`, so recovery can avoid
/// stealing a sibling agent's live session.
pub(super) fn other_agent_transcript_paths(state: &AppState, agent_id: &str) -> HashSet<String> {
    state
        .list_agents()
        .unwrap_or_default()
        .into_iter()
        .filter(|agent| agent.id != agent_id)
        .filter_map(|agent| agent.transcript_path)
        .collect()
}

/// Newest candidate by mtime, ignoring the now-missing bound path and any file
/// another agent is tailing. Path is a stable tiebreaker for equal mtimes.
pub(super) fn select_newest_transcript_candidate(
    candidates: &[TranscriptCandidate],
    excluded: &HashSet<String>,
    bound_path: &str,
) -> Option<TranscriptCandidate> {
    candidates
        .iter()
        .filter(|candidate| {
            let path = candidate.path.display().to_string();
            path != bound_path && !excluded.contains(&path)
        })
        .max_by(|left, right| {
            left.modified
                .cmp(&right.modified)
                .then(left.path.cmp(&right.path))
        })
        .cloned()
}

/// Cap on how many sessions the picker offers, newest first — old projects can
/// accumulate hundreds of JSONL files and the user only ever wants a recent one.
const MAX_TRANSCRIPT_OPTIONS: usize = 30;

/// One selectable session for the right pane's transcript picker.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptOption {
    pub path: String,
    pub session_id: Option<String>,
    pub modified_ms: u128,
    pub preview: Option<String>,
    pub line_count: usize,
    /// This is the transcript the agent is currently bound to.
    pub is_active: bool,
    /// Another agent is tailing this file; selecting it would collide.
    pub bound_to_other_agent: bool,
}

pub(super) fn transcript_listing_root(agent: &AgentInfo, current_path: &Path) -> Option<PathBuf> {
    if agent.adapter == "codex" {
        codex_sessions_root(current_path)
    } else if agent.adapter == "grok" && is_grok_native_transcript(current_path) {
        grok_session_group_root(current_path)
    } else if agent.adapter == "fx" && is_fx_native_transcript(current_path) {
        fx_sessions_root(current_path)
    } else {
        current_path.parent().map(Path::to_path_buf)
    }
}

pub(super) fn is_fx_native_transcript(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()) == Some("log.jsonl")
}

pub(super) fn fx_sessions_root(path: &Path) -> Option<PathBuf> {
    path.parent()?.parent().map(Path::to_path_buf)
}

pub(super) fn fx_transcript_header(path: &Path) -> Option<(String, bool)> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut reader = BufReader::new(file);
    let mut first = Vec::new();
    let read = reader
        .by_ref()
        .take(TRANSCRIPT_META_LINE_LIMIT + 1)
        .read_until(b'\n', &mut first)
        .ok()?;
    if read == 0 || first.len() as u64 > TRANSCRIPT_META_LINE_LIMIT {
        return None;
    }
    let line = std::str::from_utf8(&first).ok()?;
    let value = serde_json::from_str::<Value>(line.trim_end_matches(['\n', '\r'])).ok()?;
    if value.get("kind").and_then(Value::as_str) != Some("session_created") {
        return None;
    }
    let cwd = string_field(&value, "workspace")?;
    let is_root = value.get("role").and_then(Value::as_str) == Some("root");
    Some((cwd, is_root))
}

fn gather_fx_transcript_candidates(dir: &Path) -> Result<Vec<TranscriptCandidate>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => {
            return Err(format!(
                "failed to read fx sessions directory {}: {err}",
                dir.display()
            ));
        }
    };
    let mut candidates = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let dir_name = entry.file_name();
        let Some(session_id) = dir_name
            .to_str()
            .and_then(crate::adapters::fx::valid_fx_session_id)
            .map(ToString::to_string)
        else {
            continue;
        };
        let log_path = entry.path().join("log.jsonl");
        let Ok(meta) = fs::symlink_metadata(&log_path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(UNIX_EPOCH);
        candidates.push(TranscriptCandidate {
            path: log_path,
            modified,
            session_id: Some(session_id),
        });
    }
    Ok(candidates)
}

pub(super) fn is_grok_native_transcript(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()) == Some("chat_history.jsonl")
}

pub(super) fn grok_session_group_root(path: &Path) -> Option<PathBuf> {
    path.parent()?.parent().map(Path::to_path_buf)
}

pub(super) fn codex_sessions_root(path: &Path) -> Option<PathBuf> {
    path.ancestors()
        .find(|ancestor| ancestor.file_name().and_then(|name| name.to_str()) == Some("sessions"))
        .map(Path::to_path_buf)
}

pub(super) fn transcript_session_id(
    agent: &AgentInfo,
    path: &Path,
    fallback: Option<String>,
) -> Option<String> {
    if agent.adapter == "codex" {
        return codex_transcript_session_id(path).or(fallback);
    }
    if agent.adapter == "grok" && is_grok_native_transcript(path) {
        return path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .map(ToString::to_string)
            .or(fallback);
    }
    if agent.adapter == "fx" && is_fx_native_transcript(path) {
        return path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .and_then(crate::adapters::fx::valid_fx_session_id)
            .map(ToString::to_string)
            .or(fallback);
    }
    fallback
}

pub(crate) fn codex_transcript_session_id(path: &Path) -> Option<String> {
    read_codex_transcript_session_id(path).ok().flatten()
}

pub(crate) fn read_codex_transcript_session_id(path: &Path) -> Result<Option<String>, String> {
    let file = fs::File::open(path)
        .map_err(|err| format!("failed to open Codex transcript {}: {err}", path.display()))?;
    let mut reader = BufReader::new(file);
    let mut first = String::new();
    let bytes = reader
        .read_line(&mut first)
        .map_err(|err| format!("failed to read Codex transcript {}: {err}", path.display()))?;
    if bytes == 0 {
        return Ok(None);
    }

    let terminated = first.ends_with('\n');
    let first = first.trim_end_matches(['\n', '\r']);
    let value = match serde_json::from_str::<Value>(first) {
        Ok(value) => value,
        Err(_) if !terminated => return Ok(None),
        Err(err) => {
            return Err(format!(
                "Codex transcript {} does not start with valid JSON: {err}",
                path.display()
            ));
        }
    };
    if value.get("type").and_then(Value::as_str) != Some("session_meta") {
        return Err(format!(
            "Codex transcript {} does not start with session_meta",
            path.display()
        ));
    }
    Ok(value
        .get("payload")
        .and_then(|payload| string_field(payload, "id")))
}

/// The working directory recorded in a Codex rollout's leading `session_meta`
/// line. Codex stores every project's sessions in one global tree (unlike Claude's
/// per-project session directories), so this is how the picker scopes its listing
/// to the current session's project. Best-effort: an unreadable file, an empty
/// file, or a first line that isn't a `session_meta` with a `cwd` yields `None`.
pub(crate) fn codex_transcript_cwd(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut first = String::new();
    if reader.read_line(&mut first).ok()? == 0 {
        return None;
    }
    let first = first.trim_end_matches(['\n', '\r']);
    let value = serde_json::from_str::<Value>(first).ok()?;
    if value.get("type").and_then(Value::as_str) != Some("session_meta") {
        return None;
    }
    value
        .get("payload")
        .and_then(|payload| string_field(payload, "cwd"))
}

pub(crate) fn string_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

/// Sessions in the agent's transcript directory, newest first, for the manual
/// picker. Empty when the agent has no transcript path yet (nothing to scan).
pub fn list_agent_transcripts(
    state: &AppState,
    agent_id: &str,
) -> Result<Vec<TranscriptOption>, String> {
    let Some(agent) = state.agent(agent_id)? else {
        return Ok(Vec::new());
    };
    // Legacy OpenCode integration used one combined `<agent>.jsonl` file. It has
    // no safe session boundaries, so keep the picker hidden until SessionStart
    // rotates the binding into `<agent>/<session>.jsonl`.
    if agent.adapter == "opencode"
        && agent
            .transcript_path
            .as_deref()
            .and_then(|path| Path::new(path).parent())
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            != Some(agent.id.as_str())
    {
        return Ok(Vec::new());
    }
    let Some(current_path) = agent.transcript_path.clone() else {
        return Ok(Vec::new());
    };
    let current = Path::new(&current_path);
    let Some(dir) = transcript_listing_root(&agent, current) else {
        return Ok(Vec::new());
    };

    let mut candidates = if agent.adapter == "codex" {
        let mut candidates = gather_transcript_candidates_recursive(&dir)?;
        // Codex keeps every project's rollouts in one global `sessions` tree, so the
        // recursive scan above sees sessions from unrelated directories. Scope the
        // picker to the project the current session ran in — its `session_meta` cwd —
        // so it lists only same-project sessions, matching Claude's naturally
        // per-project listing. If the active rollout's cwd can't be read, fall back to
        // the unfiltered list rather than hiding everything.
        if let Some(project_cwd) = codex_transcript_cwd(current) {
            candidates.retain(|candidate| {
                candidate.path.as_path() == current
                    || codex_transcript_cwd(&candidate.path).as_deref()
                        == Some(project_cwd.as_str())
            });
        }
        candidates
    } else if agent.adapter == "grok" && is_grok_native_transcript(current) {
        let mut candidates = gather_transcript_candidates_recursive(&dir)?;
        candidates.retain(|candidate| is_grok_native_transcript(&candidate.path));
        candidates
    } else if agent.adapter == "fx" && is_fx_native_transcript(current) {
        let mut candidates = gather_fx_transcript_candidates(&dir)?;
        let project_cwd = fx_transcript_header(current)
            .map(|(cwd, _)| cwd)
            .or_else(|| {
                (!agent.worktree_dir.trim().is_empty()).then(|| agent.worktree_dir.clone())
            });
        let expected_canonical = project_cwd.as_deref().map(canonical_dir_string);
        candidates.retain(|candidate| {
            if candidate.path.as_path() == current {
                return true;
            }
            let Some((cwd, is_root)) = fx_transcript_header(&candidate.path) else {
                return false;
            };
            is_root
                && expected_canonical
                    .as_deref()
                    .is_none_or(|expected| expected == canonical_dir_string(&cwd))
        });
        candidates
    } else {
        gather_transcript_candidates(&dir)?
    };
    candidates.sort_by(|left, right| {
        right
            .modified
            .cmp(&left.modified)
            .then(left.path.cmp(&right.path))
    });

    let other = other_agent_transcript_paths(state, agent_id);
    let options = candidates
        .into_iter()
        .take(MAX_TRANSCRIPT_OPTIONS)
        .map(|candidate| {
            let path = candidate.path.display().to_string();
            let (preview, line_count) = read_transcript_meta(&candidate.path);
            TranscriptOption {
                is_active: path == current_path,
                bound_to_other_agent: other.contains(&path),
                modified_ms: candidate
                    .modified
                    .duration_since(UNIX_EPOCH)
                    .map(|since| since.as_millis())
                    .unwrap_or(0),
                session_id: transcript_session_id(&agent, &candidate.path, candidate.session_id),
                preview,
                line_count,
                path,
            }
        })
        .collect();

    Ok(options)
}

/// The session id a Claude/Grok transcript path encodes: transcripts are stored as
/// `<project dir>/<session-id>.jsonl`. Shared by the session picker and the Claude
/// adapter's fork stale-payload guard so the naming convention has one owner.
pub(crate) fn session_id_from_transcript_path(path: &Path) -> Option<String> {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.is_empty() && !stem.starts_with('.'))
        .map(ToString::to_string)
}
