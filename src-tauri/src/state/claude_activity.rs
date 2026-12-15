//! Claude's foreground indicator is independent of permission to dispatch a
//! queued turn. Neither terminal output nor a transcript may authorize a send.
use super::*;
use serde_json::Value;

#[derive(Default, Debug)]
pub(crate) struct ClaudeBackground {
    pub(crate) shells: usize,
    pub(crate) children: HashSet<String>,
    pub(crate) unknown: usize,
}

impl ClaudeBackground {
    pub(crate) fn waiting(&self) -> bool {
        self.unknown != 0 || !self.children.is_empty()
    }
}

#[derive(Default)]
pub(super) struct ClaudeActivity {
    pub(super) background: ClaudeBackground,
    pub(super) quiet: Option<&'static str>,
    pub(super) last_activity_ms: u128,
}

impl AppState {
    // Separate from the model and pane locks: settlement may perform PTY I/O.
    pub(crate) fn claude_hook_gate(&self, id: &str) -> Option<Arc<Mutex<()>>> {
        let mut model = self.inner.model.lock().ok()?;
        model.agents.get(id)?;
        Some(
            model
                .claude_hook_gates
                .entry(id.to_owned())
                .or_default()
                .clone(),
        )
    }

    /// Only a parent Stop can replace the registry. A child report can be
    /// partial or delayed, so retire just its ID in both sources of evidence.
    pub(crate) fn claude_child_stopped(
        &self,
        id: &str,
        pane: Option<&str>,
        session: Option<&str>,
        child: Option<&str>,
    ) -> Result<(), String> {
        let mut model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        let Some(agent) = model.agents.get(id) else {
            return Ok(());
        };
        if agent.adapter != "claude"
            || pane.is_some_and(|p| agent.pane_id.as_deref() != Some(p))
            || mismatched_session(agent, session)
        {
            return Ok(());
        }
        if let Some(child) = child
            && let Some(activity) = model.claude_activity.get_mut(id)
        {
            activity.background.children.remove(child);
        }
        if let Some(active) = model.agent_active_subagents.get_mut(id) {
            if let Some(child) = child {
                active.identified.remove(child);
            } else {
                active.anonymous = active.anonymous.saturating_sub(1);
            }
            if active.is_empty() {
                model.agent_active_subagents.remove(id);
            }
        }
        bump_agent_activity_locked(&mut model, id);
        bump_agent_status_activity_locked(&mut model, id);
        Ok(())
    }

    /// Apply a Stop snapshot and decide whether to hold the parent under one
    /// lock. An idle notification has no registry and uses the current one.
    pub(crate) fn claude_hold_at_boundary(
        &self,
        id: &str,
        background: Option<ClaudeBackground>,
    ) -> Result<bool, String> {
        let mut model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        if let Some(background) = background {
            // The parent's complete registry supersedes the hook tracker.
            // Unknown records still need the conservative hook fallback.
            if background.unknown == 0 {
                model.agent_active_subagents.remove(id);
            }
            model
                .claude_activity
                .entry(id.to_owned())
                .or_default()
                .background = background;
        }
        let hold = waiting(&model, id);
        if hold {
            let Some(agent) = model.agents.get_mut(id) else {
                return Ok(true);
            };
            let changed = agent.status != AgentStatus::Running;
            agent.status = AgentStatus::Running;
            let updated = agent.clone();
            model
                .claude_activity
                .entry(id.to_owned())
                .or_default()
                .quiet = Some("parent stopped");
            bump_agent_activity_locked(&mut model, id);
            bump_agent_status_activity_locked(&mut model, id);
            drop(model);
            self.sync_status_update(Some(&updated), changed)?;
        } else if let Some(activity) = model.claude_activity.get_mut(id) {
            activity.quiet = None;
        }
        Ok(hold)
    }

    pub(crate) fn clear_claude_activity(&self, id: &str) -> Result<(), String> {
        let mut model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        model.claude_activity.remove(id);
        model.agent_active_subagents.remove(id);
        Ok(())
    }

    pub(crate) fn claude_transcript_end(
        &self,
        id: &str,
        path: &str,
        session: &str,
        at: u128,
    ) -> Option<QmuxEvent> {
        let mut model = self.inner.model.lock().ok()?;
        let agent = model.agents.get(id)?;
        if agent.transcript_path.as_deref() != Some(path)
            || agent.session_id.as_deref() != Some(session)
            || at <= model.claude_activity.get(id)?.last_activity_ms
            || at > now_millis()
            || program_status::blocks_agent(&model, id)
        {
            return None;
        }
        foreground_change(&mut model, id, Some("transcript completed"))
    }

    // The adapter takes a snapshot before returning its event. A later hook
    // can finish before this one is emitted. Sample current state and assign
    // the ordering token under one lock, then release it before Tauri IPC.
    pub(super) fn project_claude_event(&self, event: &mut QmuxEvent) {
        if !event.event_type.starts_with("agent.")
            || event
                .payload
                .pointer("/agent/adapter")
                .and_then(Value::as_str)
                != Some("claude")
        {
            return;
        }
        let Some(id) = event.payload.pointer("/agent/id").and_then(Value::as_str) else {
            return;
        };
        let Ok(model) = self.inner.model.lock() else {
            return;
        };
        let Some(agent) = model.agents.get(id) else {
            event.payload.as_object_mut().unwrap().remove("agent");
            return;
        };
        let quiet = model.claude_activity.get(id).and_then(|a| a.quiet);
        static NEXT: AtomicU64 = AtomicU64::new(1);
        event.payload["agent"] = json!(agent);
        event.payload["claudeQuiet"] = json!(quiet.is_some());
        event.payload["claudeRevision"] = json!(NEXT.fetch_add(1, Ordering::Relaxed));
    }
}

// A fork can still be provisionally bound to its source until first adoption.
pub(crate) fn mismatched_session(agent: &AgentInfo, reported: Option<&str>) -> bool {
    matches!((agent.session_id.as_deref(),reported), (Some(bound),Some(other))
        if !other.is_empty() && other!=bound && agent.fork_point.as_deref()!=Some(bound))
}

pub(super) fn blocks_automatic_send(model: &Model, id: &str) -> bool {
    model.agents.get(id).is_some_and(|a| a.adapter == "claude") && waiting(model, id)
}

pub(super) fn waiting(model: &Model, id: &str) -> bool {
    model
        .claude_activity
        .get(id)
        .is_some_and(|a| a.background.waiting())
        || model
            .agent_active_subagents
            .get(id)
            .is_some_and(|a| !a.is_empty())
}

pub(super) fn foreground_change(
    model: &mut Model,
    id: &str,
    quiet: Option<&'static str>,
) -> Option<QmuxEvent> {
    if let Some(tracking) = model.agent_send_tracking.get_mut(id) {
        tracking.prune_expired(now_millis());
    }
    let agent = model.agents.get(id)?;
    if agent.adapter != "claude"
        || agent.status != AgentStatus::Running
        || agent.pane_id.is_none()
        || model
            .agent_send_tracking
            .get(id)
            .is_some_and(|t| !t.outstanding_sends.is_empty())
        || model.agent_draining.contains(id)
        || model.agent_inflight.contains_key(id)
    {
        return None;
    }
    let activity = model.claude_activity.entry(id.to_owned()).or_default();
    if quiet.is_none() {
        activity.last_activity_ms = now_millis();
    }
    if activity.quiet == quiet {
        return None;
    }
    activity.quiet = quiet;
    Some(QmuxEvent::new(
        "agent.foreground_changed",
        agent.pane_id.clone(),
        Some(id.to_owned()),
        json!({"agent":agent}),
    ))
}
