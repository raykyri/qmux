use crate::adapters::adapter_registry;
use crate::events::QmuxEvent;
use crate::pty::{reattach_remote_pane, respawn_shell_pane};
use crate::scrollback::append_pane_scrollback;
use crate::state::{AppState, PaneInfo, PaneKind, PaneStatus};
use crate::workspace::{LaunchOrigin, mark_agent_failed, validate_launch_workspace};
use serde_json::json;

use crate::program_resume::ResumeCandidate;
use crate::workspace::AgentInfo;
use qmux_proto::{LaunchEnv, PreparedShellAgentLaunch};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex};

/// Recreates recoverable panes from persisted metadata after a restart.
///
/// Panes that were already finished before the previous shutdown
/// (exited/killed/failed) are skipped — they should stay closed, not resurrect.
/// Each remaining pane is respawned in place (same id); a failure is isolated so
/// one bad pane never blocks the rest. Failed agent respawns mark the agent as
/// failed so the UI surfaces a "needs relaunch" state.
pub fn respawn_session(
    state: &AppState,
    mut panes: Vec<PaneInfo>,
    startup: &crate::startup::StartupState,
) {
    let mut recovered = 0_usize;
    let mut failed = 0_usize;
    panes.retain(|pane| {
        !matches!(
            pane.status,
            PaneStatus::Exited | PaneStatus::Killed | PaneStatus::Failed
        )
    });
    let active = state.active_tab_id().ok().flatten();
    let saved_order = panes.iter().map(|pane| pane.id.clone()).collect::<Vec<_>>();
    // Stable ordering keeps siblings in their saved order after the selection.
    panes.sort_by_key(|pane| active.as_deref() != Some(pane.id.as_str()));
    let total = panes.len();
    startup.panes(0, total);

    for (index, pane) in panes.into_iter().enumerate() {
        if startup.quitting() {
            break;
        }

        if let Err(err) =
            validate_launch_workspace(state, Some(&pane.group_id), LaunchOrigin::Recovery)
        {
            failed += 1;
            state.emit(QmuxEvent::new(
                "pane.recovery_failed",
                Some(pane.id.clone()),
                pane.agent_id.clone(),
                json!({ "error": err, "title": pane.title, "kind": pane.kind }),
            ));
            startup.panes(index + 1, total);
            continue;
        }

        // Isolate a panic the same way an `Err` is isolated: a panic in one pane's
        // respawn (e.g. an index/unwrap on malformed persisted metadata) would
        // otherwise unwind `respawn_session` and silently skip every later pane,
        // which is exactly the "one bad pane blocks the rest" failure this loop
        // exists to prevent.
        let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            if pane.remote_session.is_some() {
                reattach_remote_pane(state, &pane)?;
                if matches!(pane.kind, PaneKind::Agent) {
                    rebind_reattached_remote_agent(state, &pane)?;
                }
                return Ok(());
            }
            recover_local_or_legacy_pane(state, &pane).map(|_| ())
        }))
        .unwrap_or_else(|payload| {
            let detail = payload
                .downcast_ref::<&str>()
                .map(|s| s.to_string())
                .or_else(|| payload.downcast_ref::<String>().cloned())
                .unwrap_or_else(|| "unknown panic".to_string());
            Err(format!("recovery panicked: {detail}"))
        });

        match result {
            Ok(()) => recovered += 1,
            Err(err) => {
                failed += 1;
                if let Some(agent_id) = pane.agent_id.as_deref() {
                    let _ = mark_agent_failed(state, agent_id);
                }
                state.emit(QmuxEvent::new(
                    "pane.recovery_failed",
                    Some(pane.id.clone()),
                    pane.agent_id.clone(),
                    json!({ "error": err, "title": pane.title, "kind": pane.kind }),
                ));
            }
        }
        startup.panes(index + 1, total);
    }

    state.restore_startup_pane_order(&saved_order);
    if recovered > 0 || failed > 0 {
        state.emit(QmuxEvent::new(
            "session.recovered",
            None,
            None,
            json!({ "recovered": recovered, "failed": failed }),
        ));
    }
}

fn rebind_reattached_remote_agent(state: &AppState, pane: &PaneInfo) -> Result<(), String> {
    let agent_id = pane
        .agent_id
        .as_deref()
        .ok_or_else(|| format!("remote agent pane {} has no agent id", pane.id))?;
    let agent = state
        .mutate_agent(agent_id, |agent| {
            agent.pane_id = Some(pane.id.clone());
        })?
        .ok_or_else(|| format!("agent {agent_id} was not found during remote recovery"))?;
    // This is an attach to the still-running process, not adapter.resume(): do
    // not force Idle or launch a duplicate agent. Fresh lifecycle hooks resume
    // status tracking over the forwarded socket. Remote transcript paths are
    // intentionally not tailed through the local filesystem.
    state.emit(QmuxEvent::new(
        "agent.recovered",
        Some(pane.id.clone()),
        Some(agent.id.clone()),
        json!({ "resumed": true, "remoteAttached": true, "agent": agent }),
    ));
    Ok(())
}

pub fn restore_last_closed_pane(state: &AppState) -> Result<Option<PaneInfo>, String> {
    let Some(mut snapshot) = state.take_last_closed_pane()? else {
        return Ok(None);
    };
    snapshot.pane.id = state.next_id("pane");

    match restore_closed_pane_snapshot(state, &snapshot) {
        Ok(pane) => Ok(Some(pane)),
        Err(err) => {
            let _ = state.remember_last_closed_pane(snapshot);
            Err(err)
        }
    }
}

fn restore_closed_pane_snapshot(
    state: &AppState,
    snapshot: &crate::state::ClosedPaneSnapshot,
) -> Result<PaneInfo, String> {
    state.restore_closed_pane_metadata(snapshot)?;

    match snapshot.pane.kind {
        PaneKind::Shell => {
            respawn_shell_pane(state, &snapshot.pane)?;
        }
        PaneKind::Agent => {
            let agent = snapshot
                .agent
                .as_ref()
                .ok_or_else(|| {
                    format!(
                        "closed agent pane {} is missing its agent",
                        snapshot.pane.id
                    )
                })?
                .agent
                .clone();
            adapter_registry(state.config())
                .get(&agent.adapter)?
                .resume(state, &snapshot.pane, &agent)?;
        }
    }

    if !snapshot.scrollback.is_empty()
        && let Err(err) = append_pane_scrollback(
            &state.config().workspace_root,
            &snapshot.pane.id,
            &snapshot.scrollback,
        )
    {
        eprintln!(
            "qmux: failed to restore scrollback for pane {}: {err}",
            snapshot.pane.id
        );
    }

    state.set_pane_recovered(&snapshot.pane.id, false)?;
    let panes = state.place_restored_pane(&snapshot.pane.id, snapshot.index)?;
    panes
        .into_iter()
        .find(|pane| pane.id == snapshot.pane.id)
        .ok_or_else(|| format!("restored pane {} was not found", snapshot.pane.id))
}

fn respawn_agent_pane(state: &AppState, pane: &PaneInfo) -> Result<PaneInfo, String> {
    let agent_id = pane
        .agent_id
        .as_deref()
        .ok_or_else(|| "recovered agent pane is missing an agent id".to_string())?;
    let agent = state
        .agent(agent_id)?
        .ok_or_else(|| format!("agent {agent_id} was not found in persisted state"))?;
    adapter_registry(state.config())
        .get(&agent.adapter)?
        .resume(state, pane, &agent)
}

pub(crate) struct ProgramRestore {
    candidate: ResumeCandidate,
    pub(crate) cwd: PathBuf,
    pub(crate) agent: Option<AgentInfo>,
}

impl ProgramRestore {
    pub(crate) fn agent_id(&self) -> Option<&str> {
        self.agent.as_ref().map(|a| a.id.as_str())
    }
}

struct Handoff {
    ticket: String,
    plan: ProgramRestore,
    ready: bool,
}

#[derive(Default)]
pub(crate) struct RestoreHandoffs {
    entries: Mutex<HashMap<String, Handoff>>,
    published: Condvar,
}

impl RestoreHandoffs {
    pub(crate) fn install(&self, pane: &str, plan: ProgramRestore) -> Result<String, String> {
        let ticket = crate::state::random_token()?;
        let handoff = Handoff {
            ticket: ticket.clone(),
            plan,
            ready: false,
        };
        self.entries
            .lock()
            .map_err(|_| "restore lock poisoned")?
            .insert(pane.to_owned(), handoff);
        Ok(ticket)
    }

    pub(crate) fn spawned(&self, pane: &str, ticket: &str, success: bool) {
        if let Ok(mut entries) = self.entries.lock()
            && let Some(handoff) = entries.get_mut(pane)
            && handoff.ticket == ticket
        {
            if success {
                handoff.ready = true;
            } else {
                entries.remove(pane);
            }
            self.published.notify_all();
        }
    }

    fn claim(&self, pane: &str, ticket: &str) -> Result<ProgramRestore, String> {
        let entries = self.entries.lock().map_err(|_| "restore lock poisoned")?;
        // A fast first prompt can arrive before spawn_pty installs its PTY generation.
        let (mut entries, _) = self
            .published
            .wait_timeout_while(entries, std::time::Duration::from_secs(5), |map| {
                map.get(pane)
                    .is_some_and(|h| h.ticket == ticket && !h.ready)
            })
            .map_err(|_| "restore lock poisoned")?;
        if !entries
            .get(pane)
            .is_some_and(|h| h.ready && h.ticket == ticket)
        {
            return Err("no matching restore handoff".into());
        }
        Ok(entries.remove(pane).expect("matched while locked").plan)
    }
}

fn recover_local_or_legacy_pane(state: &AppState, pane: &PaneInfo) -> Result<PaneInfo, String> {
    let legacy = || match pane.kind {
        PaneKind::Shell => respawn_shell_pane(state, pane),
        PaneKind::Agent => respawn_agent_pane(state, pane),
    };
    if pane.remote_client.is_some()
        || state
            .group(&pane.group_id)?
            .is_some_and(|g| g.remote.is_some())
    {
        return legacy();
    }
    let policy = &state.config().adapters.program_resume;
    if !policy.enabled {
        // Opting out leaves legacy adapter recovery independently usable, even
        // when this installation cannot read a previous version's private cache.
        state.program_resume().discard(state, &pane.id);
        return legacy();
    }
    let hint = state.take_shell_agent_resume(&pane.id);
    let agent_id = pane
        .agent_id
        .as_deref()
        .or_else(|| hint.as_ref().map(|h| h.agent_id.as_str()));
    let agent = agent_id.map(|id| state.agent(id)).transpose()?.flatten();
    let adapter = agent.as_ref().map(|a| a.adapter.as_str());
    let fallback_cwd = agent
        .as_ref()
        .map(|a| Path::new(&a.worktree_dir))
        .unwrap_or(Path::new(&pane.cwd));
    let choice = match state
        .program_resume()
        .take(state, &pane.id, fallback_cwd, adapter, agent_id)
    {
        Ok(choice) => choice,
        Err(_) => return reopen_without_program(state, pane, agent.as_ref(), "cache_unavailable"),
    };
    let veto = adapter.is_some_and(|id| choice.veto_adapters.iter().any(|v| v == id));
    if (policy.prefer_validated || agent.is_none())
        && let Some(candidate) = choice.candidate
        && adapter.is_none_or(|id| candidate.adapter.as_deref() == Some(id))
    {
        let cwd = candidate
            .cwd
            .clone()
            .unwrap_or_else(|| fallback_cwd.to_path_buf());
        let plan = ProgramRestore {
            candidate,
            cwd,
            agent,
        };
        return crate::pty::respawn_shell_with_selection(state, pane, None, Some(plan));
    }
    if veto {
        let reason = choice
            .reason
            .as_deref()
            .filter(|r| *r != "selected")
            .unwrap_or("adapter_fallback_refused");
        return reopen_without_program(state, pane, agent.as_ref(), reason);
    }
    match pane.kind {
        PaneKind::Shell => crate::pty::respawn_shell_with_selection(state, pane, hint, None),
        PaneKind::Agent => respawn_agent_pane(state, pane),
    }
}

pub(crate) fn reopen_without_program(
    state: &AppState,
    pane: &PaneInfo,
    agent: Option<&AgentInfo>,
    reason: &str,
) -> Result<PaneInfo, String> {
    if let Some(agent) = agent {
        crate::workspace::detach_pane_agent_if_matches(state, &pane.id, &agent.id)?;
    }
    state.program_resume().set_decision(state, &pane.id, reason);
    state.emit(QmuxEvent::new(
        "pane.recovery_skipped",
        Some(pane.id.clone()),
        agent.map(|a| a.id.clone()),
        json!({"reason":reason}),
    ));
    let mut shell = pane.clone();
    shell.kind = PaneKind::Shell;
    shell.agent_id = None;
    crate::pty::respawn_shell_with_selection(state, &shell, None, None)
}

pub(crate) fn claim_restore(
    state: &AppState,
    pane: &str,
    payload: serde_json::Value,
) -> Result<serde_json::Value, String> {
    #[derive(serde::Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Claim {
        ticket: String,
        pid: u32,
    }
    let claim: Claim = serde_json::from_value(payload).map_err(|_| "invalid restore claim")?;
    let plan = state.restore_handoffs().claim(pane, &claim.ticket)?;
    let agent_id = plan.agent_id().map(str::to_owned);
    let result = prepare_restore(state, pane, claim.pid, plan);
    if result.is_err() {
        if let Some(id) = agent_id.as_deref() {
            state.finish_restored_agent_job(pane, id);
            let _ = crate::workspace::detach_pane_agent_if_matches(state, pane, id);
        }
        state
            .program_resume()
            .set_decision(state, pane, "helper_declined");
        state.emit(QmuxEvent::new(
            "pane.recovery_skipped",
            Some(pane.into()),
            agent_id,
            json!({"reason":"helper_declined"}),
        ));
    }
    result
}

fn prepare_restore(
    state: &AppState,
    pane: &str,
    pid: u32,
    plan: ProgramRestore,
) -> Result<serde_json::Value, String> {
    let group = state
        .pane_group_id(pane)?
        .ok_or("restore pane missing its workspace")?;
    validate_launch_workspace(state, Some(&group), LaunchOrigin::Recovery)?;
    if !crate::program_resume::rules::revalidate(state.config(), &plan.candidate.argv, &plan.cwd) {
        return Err("restore command no longer permitted".into());
    }
    if !state
        .program_resume()
        .pending_rebind(pane, pid, plan.candidate.clone())
    {
        return Err("restore helper is outside its original pane".into());
    }
    let (binary, args) = plan
        .candidate
        .argv
        .split_first()
        .ok_or("empty resume command")?;
    let mut launch = PreparedShellAgentLaunch {
        binary: binary.clone(),
        args: args.to_vec(),
        cwd: plan
            .cwd
            .to_str()
            .ok_or("invalid restore directory")?
            .to_owned(),
        envs: Vec::new(),
        supervised: false,
    };
    if let Some(agent) = plan.agent {
        if crate::program_resume::rules::owner_adapter(state.config(), Path::new(binary), args)
            != Some(agent.adapter.as_str())
        {
            return Err("restore executable does not match its bound adapter".into());
        }
        crate::adapters::prepared_shell_agent(
            state,
            &agent.adapter,
            Some(&agent.id),
            pane,
            &group,
            &launch.cwd,
        )?;
        let job_id = format!("restore-{pid}");
        // Pi explicitly suppresses extension loading in this mode. Preparing its
        // usual integration would load code the selected argv disabled.
        if agent.adapter == "pi"
            && args
                .iter()
                .any(|s| matches!(s.as_str(), "--no-extensions" | "-ne"))
        {
            crate::workspace::attach_agent_pane(state, &agent.id, pane.to_owned())?;
            launch.envs = crate::pty::agent_pane_envs(state, pane, &agent.id)?
                .into_iter()
                .map(|(key, value)| LaunchEnv { key, value })
                .collect();
            launch.envs.push(LaunchEnv {
                key: "QMUX_ADAPTER_ID".into(),
                value: agent.adapter.clone(),
            });
            if let Some(session) = crate::adapters::cli_flag_value(args, "--session") {
                crate::adapters::record_shell_resume_identity(
                    state,
                    agent.clone(),
                    Some(&session),
                )?;
                launch.envs.push(LaunchEnv {
                    key: "QMUX_ROOT_SESSION_ID".into(),
                    value: session,
                });
            }
            let job = state.register_shell_agent_job(
                job_id.clone(),
                agent.id.clone(),
                pane.to_owned(),
                pid,
            )?;
            crate::shell_jobs::emit_job_state(state, &job);
            launch.supervised = true;
        } else {
            let prepared = crate::adapters::agent_prepare_shell_launch(
                state,
                crate::adapters::PrepareShellAgentLaunchRequest {
                    adapter_id: agent.adapter.clone(),
                    pane_id: pane.to_owned(),
                    cwd: launch.cwd.clone(),
                    args: args.to_vec(),
                    shell_job_id: Some(job_id.clone()),
                    supervisor_pid: Some(pid),
                    prepared_agent_id: Some(agent.id.clone()),
                },
            )?;
            if !prepared.supervised
                || std::fs::canonicalize(&prepared.binary).ok().as_deref()
                    != Some(Path::new(binary))
                || !prepared
                    .envs
                    .iter()
                    .any(|e| e.key == "QMUX_AGENT_ID" && e.value == agent.id)
            {
                return Err("adapter could not preserve the selected restore identity".into());
            }
            launch.args = prepared.args;
            launch.envs = prepared.envs;
            launch.supervised = true;
        }
        state.mark_restored_shell_job(&job_id, &agent.id, pane)?;
        if let Some(path) = agent.transcript_path {
            crate::transcript::start_transcript_tail(state.clone(), agent.id, path, agent.adapter);
        }
    }
    Ok(json!({"launch":launch,"reportedName":plan.candidate.reported_name}))
}
