use super::*;

pub(super) fn recover_missing_transcript(
    state: &AppState,
    agent_id: &str,
    bound_path: &str,
    missing_path: &Path,
    adapter_id: &str,
) -> Result<Option<String>, String> {
    if adapter_id != "claude"
        || missing_path.starts_with(state.config().workspace_root.join("remote-transcripts"))
    {
        return Ok(None);
    }

    let Some(dir) = missing_path.parent() else {
        return Ok(None);
    };
    let candidates = gather_transcript_candidates(dir)?;
    // Never recover onto a file another agent is already tailing — in a shared
    // project directory the newest JSONL by mtime is frequently a sibling agent's
    // live session, which would silently bind this agent to the wrong transcript.
    let excluded = other_agent_transcript_paths(state, agent_id);
    let Some(candidate) = select_newest_transcript_candidate(&candidates, &excluded, bound_path)
    else {
        return Ok(None);
    };
    let recovered_path = candidate.path.display().to_string();
    if recovered_path == bound_path {
        return Ok(None);
    }

    // Apply the rebind as a field-scoped mutation under the model lock rather than
    // a whole-struct `update_agent` from a snapshot read outside it. Between such a
    // read and the write, another thread can set this agent's status or session_id
    // (an idle Stop hook, or a SessionStart on the control-socket thread) — and
    // writing the stale snapshot back would revert those fields, losing the real
    // session id (breaking fork/resume) or leaving the agent stuck Running with its
    // queue undrained. Re-check the binding inside the closure so recovery only
    // fires while the agent is still pointing at the now-missing path.
    let applied = std::cell::Cell::new(false);
    let Some(agent) = state.mutate_agent(agent_id, |agent| {
        if agent.transcript_path.as_deref() == Some(bound_path) {
            agent.session_id = candidate.session_id.clone();
            agent.transcript_path = Some(recovered_path.clone());
            applied.set(true);
        }
    })?
    else {
        return Ok(None);
    };
    if !applied.get() {
        // The binding changed under us between deciding to recover and taking the
        // lock; leave whoever rebound it in charge.
        return Ok(None);
    }
    state.emit(QmuxEvent::new(
        "agent.transcript_recovered",
        agent.pane_id.clone(),
        Some(agent.id.clone()),
        json!({
            "agent": agent,
            "missingPath": bound_path,
            "transcriptPath": recovered_path,
        }),
    ));

    Ok(Some(recovered_path))
}

/// Whether a failed read should recover onto a sibling transcript. Only a file we
/// have already followed and that has now vanished counts as a rotation worth
/// recovering. A never-seen file is a freshly launched session (e.g. typing
/// `claude` in the terminal) whose transcript hasn't hit disk yet — recovering
/// then would bind us to an unrelated existing session, so we keep waiting for the
/// real file the new session's SessionStart pointed us at.
pub(super) fn should_recover_missing(err_kind: ErrorKind, have_read_bound_file: bool) -> bool {
    err_kind == ErrorKind::NotFound && have_read_bound_file
}
