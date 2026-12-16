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
    pub(super) generation: u64,
    // Only a live parent Stop can grant a later idle notification permission
    // to finish a turn that was held for children.
    pub(super) stopped_generation: Option<u64>,
    pub(super) needs_completion: bool,
    last_hook_ns: u64,
    child_attention: HashMap<String, AgentStatus>,
    pub(super) quiet: Option<&'static str>,
    pub(super) last_activity_ms: u128,
}

impl ClaudeActivity {
    pub(super) fn accept_order(&mut self, started: Option<u64>, event: &str) -> bool {
        if let Some(ns) = started {
            if ns <= self.last_hook_ns {
                return false;
            }
            if matches!(
                event,
                "UserPromptSubmit"
                    | "Stop"
                    | "StopFailure"
                    | "SessionStart"
                    | "PreToolUse"
                    | "PermissionRequest"
                    | "Notification.permission_prompt"
                    | "Notification.elicitation_dialog"
                    | "Elicitation"
            ) {
                self.last_hook_ns = ns;
            }
        }
        true
    }

    pub(super) fn begin_prompt(&mut self) {
        self.generation += 1;
        self.stopped_generation = None;
        self.needs_completion = true;
        self.quiet = None;
        self.last_activity_ms = now_millis();
    }

    fn attention(&self) -> Option<AgentStatus> {
        self.child_attention
            .values()
            .copied()
            .max_by_key(|s| *s == AgentStatus::AwaitingPermission)
    }
}

pub(super) fn block_reason(model: &Model, id: &str) -> Option<&'static str> {
    let agent = model.agents.get(id)?;
    if agent.adapter != "claude" {
        return None;
    }
    let activity = model.claude_activity.get(id);
    if agent.paused {
        return Some("Paused");
    }
    if model.agent_typing.contains(id) {
        return Some("Typing");
    }
    if model.agent_draining.contains(id) {
        return Some("Sending");
    }
    if model.agent_fork_barriers.contains_key(id) {
        return Some("Fork pending");
    }
    if program_status::blocks_agent(model, id) {
        return Some("Terminal blocked");
    }
    if model
        .agent_turn_queues
        .get(id)
        .and_then(|queue| queue.front())
        .and_then(|turn| turn.wait_for.as_ref())
        .is_some_and(|wait| !queued_turn_wait_is_resolved_locked(model, wait))
    {
        return Some("Waiting for dependency");
    }
    if agent.status == AgentStatus::AwaitingPermission {
        return Some("Permission required");
    }
    if agent.status == AgentStatus::AwaitingInput && activity.is_some_and(|a| a.needs_completion) {
        return Some("Input required");
    }
    if activity.and_then(ClaudeActivity::attention).is_some() {
        return Some("Child needs attention");
    }
    if waiting(model, id) {
        return Some("Background work pending");
    }
    if activity.is_some_and(|a| a.stopped_generation.is_some()) {
        return Some("Waiting for parent readiness");
    }
    if activity.is_some_and(|a| a.needs_completion)
        || matches!(agent.status, AgentStatus::Running | AgentStatus::Starting)
    {
        return Some("Waiting for completion");
    }
    None
}

// Keep live dispatch evidence out of persisted AgentInfo and restore snapshots.
pub(super) fn uncertain(model: &Model, agent: &AgentInfo) -> bool {
    agent.adapter == "claude"
        && matches!(agent.status, AgentStatus::Running | AgentStatus::Starting)
        && model
            .claude_activity
            .get(&agent.id)
            .is_some_and(|a| a.quiet.is_some())
        && !waiting(model, &agent.id)
        && !program_status::blocks_agent(model, &agent.id)
        && !agent.paused
}

fn agent_view(model: &Model, agent: &AgentInfo) -> Value {
    let mut view = json!(agent);
    if agent.adapter == "claude" {
        let a = model.claude_activity.get(&agent.id);
        let quiet = a.is_some_and(|a| a.quiet.is_some());
        view["claudeActivity"] = json!({
            "quiet": quiet,
            "attention": a.and_then(ClaudeActivity::attention),
            "background": waiting(model,&agent.id),
            "waitingForCompletion": uncertain(model,agent),
        });
    }
    view
}

impl AppState {
    pub(crate) fn clear_claude_indicator(&self, id: &str) -> Result<(), String> {
        let event = {
            let mut model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
            let Some(agent) = model.agents.get(id) else {
                return Ok(());
            };
            if !matches!(agent.status, AgentStatus::Running | AgentStatus::Starting) {
                return Ok(());
            }
            let agent = agent.clone();
            model
                .claude_activity
                .entry(id.to_owned())
                .or_default()
                .quiet = Some("manually cleared");
            QmuxEvent::new(
                "agent.foreground_changed",
                agent.pane_id.clone(),
                Some(id.to_owned()),
                json!({"agent":agent}),
            )
        };
        self.emit(event);
        Ok(())
    }

    pub(crate) fn agent_view(&self, id: &str) -> Result<Value, String> {
        let model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        let agent = model
            .agents
            .get(id)
            .ok_or_else(|| format!("agent {id} was not found"))?;
        Ok(agent_view(&model, agent))
    }

    pub(crate) fn agent_views(&self) -> Result<Vec<Value>, String> {
        let model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        Ok(model
            .agents
            .values()
            .map(|agent| agent_view(&model, agent))
            .collect())
    }

    // Source order is only a veto. A newer timestamp is never proof of completion.
    pub(crate) fn accept_claude_hook(
        &self,
        id: &str,
        started: Option<u64>,
        event: &str,
    ) -> Result<bool, String> {
        let mut model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        let a = model.claude_activity.entry(id.to_owned()).or_default();
        if !a.accept_order(started, event) {
            return Ok(false);
        }
        if matches!(
            event,
            "PreToolUse"
                | "PermissionRequest"
                | "Elicitation"
                | "PreCompact"
                | "Notification.permission_prompt"
                | "Notification.elicitation_dialog"
        ) {
            a.stopped_generation = None;
            a.needs_completion = true;
        }
        Ok(true)
    }

    pub(crate) fn cancel_claude_turn(&self, id: &str) -> Result<(), String> {
        let mut model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        if let Some(activity) = model.claude_activity.get_mut(id) {
            activity.stopped_generation = None;
            activity.needs_completion = false;
            activity.quiet = None;
        }
        Ok(())
    }

    pub(crate) fn claude_prompt(&self, id: &str) -> Result<(), String> {
        let mut model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        model
            .claude_activity
            .entry(id.to_owned())
            .or_default()
            .begin_prompt();
        Ok(())
    }

    pub(crate) fn claude_child_attention(
        &self,
        id: &str,
        child: &str,
        status: Option<AgentStatus>,
    ) -> Result<(), String> {
        let mut model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        let a = model.claude_activity.entry(id.to_owned()).or_default();
        if let Some(status) = status {
            a.child_attention.insert(child.to_owned(), status);
        } else {
            a.child_attention.remove(child);
        }
        Ok(())
    }

    pub(crate) fn claude_idle_is_hint(&self, id: &str) -> Result<bool, String> {
        let mut model = self.inner.model.lock().map_err(|_| "model lock poisoned")?;
        if model
            .claude_activity
            .get(id)
            .is_some_and(|a| a.stopped_generation == Some(a.generation))
        {
            return Ok(false);
        }
        if model.agents.get(id).is_some_and(|agent| {
            matches!(agent.status, AgentStatus::Running | AgentStatus::Starting)
        }) {
            let _ = foreground_change(&mut model, id, Some("idle notification"));
        }
        Ok(true)
    }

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
            activity.child_attention.remove(child);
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
            let activity = model.claude_activity.entry(id.to_owned()).or_default();
            if background.unknown == 0 {
                activity
                    .child_attention
                    .retain(|child, _| background.children.contains(child));
            }
            activity.background = background;
        }
        let hold = waiting(&model, id);
        let activity = model.claude_activity.entry(id.to_owned()).or_default();
        activity.stopped_generation = hold.then_some(activity.generation);
        activity.needs_completion = hold;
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
        event.payload["agent"] = agent_view(&model, agent);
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
    model.agents.get(id).is_some_and(|a| a.adapter == "claude")
        && (waiting(model, id)
            || model
                .claude_activity
                .get(id)
                .is_some_and(|a| a.needs_completion))
}

pub(super) fn waiting(model: &Model, id: &str) -> bool {
    model
        .claude_activity
        .get(id)
        .is_some_and(|a| a.background.waiting() || !a.child_attention.is_empty())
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
        // New foreground work invalidates a previous held Stop. A terminal
        // signal can veto readiness but cannot establish it.
        activity.stopped_generation = None;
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
