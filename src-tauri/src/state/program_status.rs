//! Live program activity belongs to a local PTY generation. Keep queue claims
//! and the root blocked check under the same model lock.
use super::*;
use crate::pty::program_protocol::{StatusAction, StatusSnapshot, StatusStore};

#[derive(Default)]
pub(super) struct PaneProgramStatus {
    store: StatusStore,
    deferred_ready_agent: Option<String>,
}

pub(super) fn hold_ready_hook(model: &mut Model, agent_id: &str) -> bool {
    let Some(status) = model
        .agents
        .get(agent_id)
        .and_then(|agent| agent.pane_id.as_ref())
        .and_then(|id| model.program_status.get_mut(id))
        .filter(|status| status.store.blocked())
    else {
        return false;
    };
    status.deferred_ready_agent = Some(agent_id.to_owned());
    true
}

pub(super) fn blocks_agent(model: &Model, agent_id: &str) -> bool {
    model
        .agents
        .get(agent_id)
        .and_then(|agent| agent.pane_id.as_ref())
        .and_then(|id| model.program_status.get(id))
        .is_some_and(|status| status.store.blocked())
}

fn local_host<'a>(model: &'a Model, id: &str) -> Option<&'a HostPtyBackend> {
    let pane = model.panes.get(id)?;
    if pane.info.remote_client.is_some()
        || model
            .groups
            .get(&pane.info.group_id)
            .is_some_and(GroupInfo::is_remote)
    {
        return None;
    }
    match &pane.backend {
        PaneBackend::HostPty(host) => Some(host),
        PaneBackend::RemoteTmux(_) => None,
    }
}

pub(super) fn current_writer(model: &Model, agent_id: &str, writer: &SharedWriter) -> bool {
    model
        .agents
        .get(agent_id)
        .and_then(|agent| agent.pane_id.as_deref())
        .and_then(|id| local_host(model, id))
        .is_some_and(|host| Arc::ptr_eq(&host.writer, writer))
}

impl AppState {
    pub(crate) fn local_reader_writer(
        &self,
        id: &str,
        backlog: &SharedBacklog,
    ) -> Option<SharedWriter> {
        let model = self.inner.model.lock().ok()?;
        let host = local_host(&model, id)?;
        Arc::ptr_eq(&host.backlog, backlog).then(|| host.writer.clone())
    }

    pub(crate) fn apply_program_status(
        &self,
        id: &str,
        writer: &SharedWriter,
        action: StatusAction,
    ) -> bool {
        let foreground = match &action {
            StatusAction::Set(r) if r.id.is_empty() && r.app.as_deref() == Some("claude-code") => {
                match r.state.as_str() {
                    "idle" | "done" => Some(Some("terminal idle")),
                    "working" => Some(None),
                    _ => None,
                }
            }
            _ => None,
        };
        let (deferred_ready_agent, foreground_event) = {
            let Ok(mut model) = self.inner.model.lock() else {
                return false;
            };
            if !local_host(&model, id).is_some_and(|host| Arc::ptr_eq(&host.writer, writer)) {
                return false;
            }
            let status = model.program_status.entry(id.to_owned()).or_default();
            if !status.store.apply(action) {
                return false;
            }
            let deferred = if status.store.blocked() {
                None
            } else {
                status.deferred_ready_agent.take()
            };
            let event = foreground.and_then(|quiet| {
                let agent_id = match model.panes.get(id)?.info.agent_id.clone() {
                    Some(agent_id) => agent_id,
                    None => {
                        // A regular shell has no fixed agent. Never guess when
                        // multiple shell jobs share the same PTY.
                        let mut bound = model
                            .agents
                            .values()
                            .filter(|a| a.pane_id.as_deref() == Some(id));
                        let agent_id = bound.next()?.id.clone();
                        if bound.next().is_some() {
                            return None;
                        }
                        agent_id
                    }
                };
                if model.agents.get(&agent_id)?.pane_id.as_deref() != Some(id) {
                    return None;
                }
                claude_activity::foreground_change(&mut model, &agent_id, quiet)
            });
            (deferred, event)
        };
        if let Some(event) = foreground_event {
            self.emit(event);
        }
        if let Some(agent_id) = deferred_ready_agent {
            let state = self.clone();
            let pane_id = id.to_owned();
            let writer = writer.clone();
            std::thread::spawn(move || {
                if let Err(err) =
                    crate::turn_queue::drain_after_program_block(&state, &agent_id, &writer)
                {
                    state.emit(QmuxEvent::new(
                        "agent.queue_error",
                        Some(pane_id),
                        Some(agent_id),
                        json!({ "error": err }),
                    ));
                }
            });
        }
        true
    }

    pub(crate) fn program_status_snapshot(&self, id: &str) -> Result<StatusSnapshot, String> {
        let model = self
            .inner
            .model
            .lock()
            .map_err(|_| "model lock poisoned".to_owned())?;
        Ok(model
            .program_status
            .get(id)
            .map(|status| status.store.snapshot())
            .unwrap_or_default())
    }
}
