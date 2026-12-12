use super::*;

/// Writes only the binding fields, through `mutate_agent`: validation reads
/// files, and a whole-struct `update_agent` of the snapshot taken before it
/// would revert any status / pane / paused change a hook or the queue made in
/// the meantime (e.g. a Stop that settled Done reverted to Running).
pub(super) fn apply_transcript_rebind(
    state: &AppState,
    agent_id: &str,
    validated_against: Option<&str>,
    session_id: Option<String>,
    transcript_path: Option<String>,
) -> Result<AgentInfo, String> {
    let mut raced = false;
    let updated = state.mutate_agent(agent_id, |live| {
        // A concurrent rebind (SessionStart, recovery, another picker click)
        // owns the binding now; a choice validated against the previous
        // binding's directory must not overwrite it.
        if live.transcript_path.as_deref() != validated_against {
            raced = true;
            return;
        }
        live.session_id = session_id;
        live.transcript_path = transcript_path;
    })?;
    match updated {
        Some(_) if raced => {
            Err("transcript binding changed; reopen the session picker".to_string())
        }
        Some(updated) => Ok(updated),
        None => Err(format!("agent {agent_id} not found")),
    }
}

/// Repoints an agent at `path` and restarts its tail there, or clears the current
/// binding when `path` is `None`. The old tail stops itself once it sees the agent
/// no longer pointing at its file.
pub fn set_agent_transcript(
    state: &AppState,
    agent_id: &str,
    path: Option<&str>,
) -> Result<AgentInfo, String> {
    let Some(agent) = state.agent(agent_id)? else {
        return Err(format!("agent {agent_id} not found"));
    };
    let rebind = |session_id: Option<String>, transcript_path: Option<String>| {
        apply_transcript_rebind(
            state,
            agent_id,
            agent.transcript_path.as_deref(),
            session_id,
            transcript_path,
        )
    };
    let Some(path) = path else {
        return rebind(None, None);
    };

    let candidate = Path::new(path);
    let is_devin_json = agent.adapter == "devin"
        && candidate
            .extension()
            .and_then(|extension| extension.to_str())
            == Some("json");
    if candidate
        .extension()
        .and_then(|extension| extension.to_str())
        != Some("jsonl")
        && !is_devin_json
    {
        return Err("transcript must be a .jsonl file".to_string());
    }
    if !candidate.is_file() {
        return Err(format!("transcript {path} does not exist"));
    }
    // Confinement needs a reference directory. A repoint is only ever offered by
    // the session picker, which scans the directory of the agent's *current*
    // transcript (`transcript_listing_root`) — so with no current transcript
    // there is no legitimate source directory. Refuse instead of binding an
    // arbitrary `.jsonl`: otherwise a caller (e.g. a compromised webview) could
    // `set_agent_transcript(id, null)` to clear the binding and then bind any
    // `.jsonl` on disk, turning this into an unconfined transcript-read
    // primitive over sessions from unrelated projects. qmux discovers the
    // initial transcript itself via the adapter's SessionStart hook.
    let Some(current) = agent.transcript_path.as_deref() else {
        return Err("cannot repoint a transcript before this agent has an active one".to_string());
    };
    let current = Path::new(current);
    if agent.adapter == "codex" {
        let Some(root) = codex_sessions_root(current) else {
            return Err("transcript is outside the agent's session directory".to_string());
        };
        let root = root.canonicalize().map_err(|err| {
            format!(
                "failed to resolve transcript session directory {}: {err}",
                root.display()
            )
        })?;
        let candidate_root = candidate
            .canonicalize()
            .map_err(|err| format!("failed to resolve transcript {path}: {err}"))?;
        if !candidate_root.starts_with(root) {
            return Err("transcript is outside the agent's session directory".to_string());
        }
        // Mirror the picker's project scoping: a Codex rollout from a different
        // project (a different `session_meta` cwd) must not be bound here, even
        // though it shares the global sessions root. Lenient when either cwd can't
        // be read, so an unparseable rollout still binds rather than hard-failing.
        if let Some(project_cwd) = codex_transcript_cwd(current)
            && let Some(candidate_cwd) = codex_transcript_cwd(candidate)
            && project_cwd != candidate_cwd
        {
            return Err("transcript belongs to a different project".to_string());
        }
    } else if agent.adapter == "grok" && is_grok_native_transcript(current) {
        validate_grok_transcript_candidate(current, candidate)?;
    } else if agent.adapter == "fx" && is_fx_native_transcript(current) {
        validate_fx_transcript_candidate(&agent, current, candidate)?;
    } else if current.parent() != candidate.parent() {
        return Err("transcript is outside the agent's session directory".to_string());
    }

    let already_bound = agent.transcript_path.as_deref() == Some(path);
    let session_id = transcript_session_id(
        &agent,
        candidate,
        session_id_from_transcript_path(candidate),
    );
    let agent = rebind(session_id, Some(path.to_string()))?;
    // Clear any recovery/ambiguity notice tied to the previous binding.
    state.emit(transcript_notice(agent_id, path, None));
    if !already_bound {
        start_historical_transcript_tail(
            state.clone(),
            agent_id.to_string(),
            path.to_string(),
            agent.adapter.clone(),
        );
    }

    Ok(agent)
}

pub(super) fn validate_grok_transcript_candidate(
    current: &Path,
    candidate: &Path,
) -> Result<(), String> {
    if !is_grok_native_transcript(candidate) {
        return Err("Grok transcript must be a chat_history.jsonl file".to_string());
    }
    let root = grok_session_group_root(current)
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?
        .canonicalize()
        .map_err(|err| format!("failed to resolve Grok session directory: {err}"))?;
    let candidate = candidate
        .canonicalize()
        .map_err(|err| format!("failed to resolve Grok transcript: {err}"))?;
    let candidate_group = candidate
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?;
    if candidate_group != root {
        return Err("transcript is outside the agent's session directory".to_string());
    }
    Ok(())
}

pub(super) fn canonical_dir_string(path: &str) -> String {
    fs::canonicalize(path)
        .map(|resolved| resolved.display().to_string())
        .unwrap_or_else(|_| path.to_string())
}

pub(super) fn validate_fx_transcript_candidate(
    agent: &AgentInfo,
    current: &Path,
    candidate: &Path,
) -> Result<(), String> {
    if !is_fx_native_transcript(candidate) {
        return Err("fx transcript must be a log.jsonl file".to_string());
    }
    if candidate
        .components()
        .any(|c| c == std::path::Component::ParentDir)
    {
        return Err("transcript path must not contain parent traversal".to_string());
    }
    let raw_meta = fs::symlink_metadata(candidate)
        .map_err(|err| format!("failed to inspect fx transcript: {err}"))?;
    if !raw_meta.file_type().is_file() {
        return Err("fx transcript must be a regular file".to_string());
    }
    let raw_parent = candidate
        .parent()
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?;
    let parent_meta = fs::symlink_metadata(raw_parent)
        .map_err(|err| format!("failed to inspect fx session directory: {err}"))?;
    if !parent_meta.file_type().is_dir() {
        return Err("fx session directory must not be a symlink".to_string());
    }
    let root = fx_sessions_root(current)
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?
        .canonicalize()
        .map_err(|err| format!("failed to resolve fx session directory: {err}"))?;
    let canonical_candidate = candidate
        .canonicalize()
        .map_err(|err| format!("failed to resolve fx transcript: {err}"))?;
    let session_dir = canonical_candidate
        .parent()
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?;
    let valid_session_dir = session_dir
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(crate::adapters::fx::valid_fx_session_id)
        .is_some();
    if !valid_session_dir {
        return Err("transcript is not in a valid fx session directory".to_string());
    }
    let candidate_root = session_dir
        .parent()
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?;
    if candidate_root != root {
        return Err("transcript is outside the agent's session directory".to_string());
    }
    let (candidate_cwd, is_root) = fx_transcript_header(&canonical_candidate)
        .ok_or_else(|| "failed to read fx session header from transcript".to_string())?;
    if !is_root {
        return Err("cannot bind a subagent fx transcript directly".to_string());
    }
    let project_cwd = fx_transcript_header(current)
        .map(|(cwd, _)| cwd)
        .or_else(|| (!agent.worktree_dir.trim().is_empty()).then(|| agent.worktree_dir.clone()));
    if let Some(project_cwd) = project_cwd
        && canonical_dir_string(&project_cwd) != canonical_dir_string(&candidate_cwd)
    {
        return Err("transcript belongs to a different project".to_string());
    }
    Ok(())
}
