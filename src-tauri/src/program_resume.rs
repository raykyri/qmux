//! Authenticated local PTY recovery hints. Only the recovery path can consume
//! a command. Live terminal output can update or withdraw a record.
mod cache;
mod process;
mod protocol;
pub(crate) mod rules;

use crate::state::AppState;
use process::Identity;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct ResumeCandidate {
    pub argv: Vec<String>,
    pub reported_name: String,
    pub cwd: Option<PathBuf>,
    explicit_cwd: bool,
    launch_cwd: PathBuf,
    pub owner_executable: PathBuf,
    pub adapter: Option<String>,
}
#[derive(Serialize, Deserialize)]
struct Entry {
    lineage: Vec<Identity>,
    outer_application: bool,
    time: u64,
    candidate: Option<ResumeCandidate>,
    foreground: bool,
    agent_id: Option<String>,
    agent_session: Option<String>,
    reason: String,
    adapter: Option<String>,
    #[serde(skip)]
    missing_since: Option<Instant>,
}
struct Pending {
    owner: Identity,
    candidate: ResumeCandidate,
    deadline: Instant,
}
struct Pane {
    root: Identity,
    launch_cwd: PathBuf,
    generation: u64,
    token: Option<String>,
    entries: BTreeMap<u32, Entry>,
    pending: Option<Pending>,
}
#[derive(Default)]
struct Slot {
    pane: Option<Pane>,
    decision: Option<String>,
    frozen: bool,
}
#[derive(Default)]
struct Inner {
    frozen: bool,
    panes: HashMap<String, Arc<Mutex<Slot>>>,
}
#[derive(Default)]
pub(crate) struct ResumeStore {
    inner: Mutex<Inner>,
    next: AtomicU64,
}

fn notify(state: &AppState, id: &str) {
    state.emit(crate::events::QmuxEvent::new(
        "pane.program_resume_changed",
        Some(id.into()),
        None,
        json!({}),
    ))
}

#[derive(Default)]
pub(crate) struct RecoveryChoice {
    pub reason: Option<String>,
    pub candidate: Option<ResumeCandidate>,
    pub veto_adapters: Vec<String>,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn persist(state: &AppState, id: &str, pane: &Pane) {
    let root = &state.config().workspace_root;
    if let Err(error) = cache::save(root, id, &pane.entries) {
        // An older command is no longer safe to recover following a failed update.
        let _ = cache::erase(root, id);
        eprintln!("qmux: could not persist program resume state: {error}");
    }
}

impl ResumeStore {
    fn slot(&self, id: &str, create: bool) -> Option<Arc<Mutex<Slot>>> {
        let mut inner = self.inner.lock().ok()?;
        if !inner.frozen && create {
            Some(inner.panes.entry(id.into()).or_default().clone())
        } else {
            inner.panes.get(id).cloned()
        }
    }
    pub(crate) fn set_decision(&self, state: &AppState, id: &str, message: &str) {
        if let Some(slot) = self.slot(id, true)
            && let Ok(mut slot) = slot.lock()
            && !slot.frozen
        {
            slot.decision = Some(message.into());
        }
        notify(state, id)
    }
    pub(crate) fn begin(
        &self,
        state: &AppState,
        id: &str,
        root_pid: u32,
        token: String,
    ) -> Option<u64> {
        let slot = self.slot(id, true)?;
        let mut guard = slot.lock().ok()?;
        if guard.frozen {
            return None;
        }
        let root = process::identity(root_pid)?;
        let uid = unsafe { libc::getuid() };
        if root.uid != uid
            || uid == 0
            || uid != unsafe { libc::geteuid() }
            || unsafe { libc::getgid() != libc::getegid() }
            || root.tty == 0
            || root.tty == u32::MAX as u64
        {
            return None;
        }
        cache::erase(&state.config().workspace_root, id).ok()?;
        let generation = self.next.fetch_add(1, Ordering::Relaxed);
        guard.pane = Some(Pane {
            root,
            launch_cwd: state.inheritable_pane_cwd(id)?,
            generation,
            token: Some(token),
            entries: Default::default(),
            pending: None,
        });
        Some(generation)
    }
    pub(crate) fn ingest(
        &self,
        state: &AppState,
        id: &str,
        generation: u64,
        body: &[u8],
    ) -> Option<Vec<u8>> {
        let slot = self.slot(id, false)?;
        let mut guard = slot.lock().ok()?;
        if guard.frozen {
            return None;
        }
        let pane = guard.pane.as_mut()?;
        if pane.generation != generation {
            return None;
        }
        let report = protocol::parse(body, pane.token.as_deref()?, now())?;
        let prev = pane.entries.get(&report.pid);
        if prev.is_some_and(|e| e.time > report.time) {
            return None;
        }
        let Some((lineage, (exe, args))) =
            process::lineage(pane.root, report.pid).zip(process::command(report.pid))
        else {
            if let Some(old) = pane.entries.get_mut(&report.pid) {
                old.candidate = None;
                old.reason = "owner_unavailable".into();
                persist(state, id, pane);
                drop(guard);
                notify(state, id);
            }
            return None;
        };
        let (sample, foreground) = process::sample(report.pid)?;
        if lineage.first() != Some(&sample) {
            return None;
        }
        let (outer_application, agent_id) = ownership(state, id, &lineage, &exe, &args);
        let cooperating_parent = lineage
            .get(1)
            .and_then(|parent| {
                pane.entries.get(&parent.pid).filter(|record| {
                    record.lineage.first() == Some(parent)
                        && record.outer_application
                        && record.candidate.is_some()
                })
            })
            .is_some();
        let eligible = outer_application || cooperating_parent;
        let adapter = rules::owner_adapter(state.config(), &exe, &args)
            .map(String::from)
            .or_else(|| {
                agent_id
                    .as_ref()
                    .and_then(|id| state.agent(id).ok().flatten().map(|a| a.adapter))
            });
        let (candidate, reason) = match report.action {
            protocol::Action::Set(argv, reported) => {
                let explicit_cwd = reported.is_some();
                let cwd = reported
                    .or_else(|| process::cwd(report.pid))
                    .unwrap_or_else(|| pane.launch_cwd.clone());
                let reported_name = argv[0].clone();
                let valid = rules::validate_in_pane(state.config(), &argv, &cwd, &exe, &args, id);
                let reason = if !cwd.is_dir() {
                    "directory_unavailable"
                } else if !eligible {
                    "untrusted_ancestor"
                } else if valid.is_none() {
                    "policy_refused"
                } else {
                    "accepted"
                };
                let candidate = valid.filter(|_| eligible).map(|argv| ResumeCandidate {
                    argv,
                    reported_name,
                    cwd: Some(cwd),
                    explicit_cwd,
                    launch_cwd: pane.launch_cwd.clone(),
                    owner_executable: exe.clone(),
                    adapter: adapter.clone(),
                });
                (candidate, reason)
            }
            protocol::Action::Clear => (None, "cleared"),
            protocol::Action::Reject => (None, "invalid_report"),
        };
        let time = if candidate.is_some() || reason == "cleared" {
            report.time
        } else {
            prev.map_or(0, |e| e.time)
        };
        if process::identity(report.pid) != Some(sample) {
            return None;
        }
        if pane.entries.len() >= 256 && prev.is_none() {
            return None;
        }
        if pane
            .pending
            .as_ref()
            .is_some_and(|p| p.owner.pid == report.pid)
        {
            pane.pending = None
        }
        pane.entries.insert(
            report.pid,
            Entry {
                lineage,
                outer_application,
                time,
                foreground,
                agent_session: agent_id
                    .as_deref()
                    .and_then(|id| state.agent(id).ok().flatten()?.session_id),
                agent_id,
                reason: reason.into(),
                candidate,
                adapter,
                missing_since: None,
            },
        );
        persist(state, id, pane);
        drop(guard);
        notify(state, id);
        None
    }

    pub(crate) fn pending_rebind(&self, id: &str, pid: u32, candidate: ResumeCandidate) -> bool {
        let Some(slot) = self.slot(id, false) else {
            return false;
        };
        let Ok(mut guard) = slot.lock() else {
            return false;
        };
        if guard.frozen {
            return false;
        }
        let Some(pane) = guard.pane.as_mut() else {
            return false;
        };
        let Some(chain) = process::lineage(pane.root, pid) else {
            return false;
        };
        let Some((exe, _)) = process::command(pid) else {
            return false;
        };
        let Ok(expected) = crate::launch_path::qmux_cli_path()
            .and_then(|p| p.canonicalize().map_err(|e| e.to_string()))
        else {
            return false;
        };
        if pane.token.is_none()
            || exe.canonicalize().ok().as_ref() != Some(&expected)
            || process::identity(pid) != Some(chain[0])
        {
            return false;
        }
        pane.pending = Some(Pending {
            owner: chain[0],
            candidate,
            deadline: Instant::now() + Duration::from_secs(10),
        });
        true
    }

    pub(crate) fn fail_pending(&self, state: &AppState, id: &str, pid: u32) -> bool {
        let Some(slot) = self.slot(id, false) else {
            return false;
        };
        let Ok(mut guard) = slot.lock() else {
            return false;
        };
        if guard.frozen {
            return false;
        }
        let Some(pane) = guard.pane.as_mut() else {
            return false;
        };
        if !pane
            .pending
            .as_ref()
            .is_some_and(|p| p.owner.pid == pid && process::identity(pid) == Some(p.owner))
        {
            return false;
        }
        pane.pending = None;
        guard.decision = Some("exec_failed".into());
        drop(guard);
        notify(state, id);
        true
    }

    pub(crate) fn records(&self, state: &AppState, id: &str) -> Value {
        let Some(slot) = self.slot(id, false) else {
            return json!({"records":[],"notices":[],"lastDecision":null});
        };
        let Ok(mut guard) = slot.lock() else {
            return json!({"records":[],"notices":[],"lastDecision":null});
        };
        let frozen = guard.frozen;
        let Some(pane) = guard.pane.as_mut() else {
            return json!({"records":[],"notices":[],"lastDecision":guard.decision});
        };
        let update = if frozen {
            Update::default()
        } else {
            refresh(state, id, pane)
        };
        let rows: Vec<_> = pane
            .entries
            .iter()
            .filter_map(|(pid, e)| {
                let c = e.candidate.as_ref()?;
                Some(json!({
                    "owner":{"pid":pid},
                    "time":e.time,
                    "adapter":c.adapter,
                    "argumentCount":c.argv.len(),
                    "hasDirectory":c.cwd.is_some()
                }))
            })
            .collect();
        let notices: Vec<_> = pane
            .entries
            .iter()
            .filter(|(_, e)| e.candidate.is_none())
            .map(|(pid, e)| json!({"pid":pid,"reason":e.reason}))
            .collect();
        if update.rebound {
            guard.decision = Some("resumed".into());
        }
        let response = json!({"records":rows,"notices":notices,"lastDecision":guard.decision});
        drop(guard);
        if update.changed {
            notify(state, id)
        }
        response
    }
    pub(crate) fn poll(&self, state: &AppState) {
        let slots = match self.inner.lock() {
            Ok(inner) if !inner.frozen => inner.panes.clone(),
            _ => return,
        };
        for (id, slot) in slots {
            let Ok(mut guard) = slot.try_lock() else {
                continue;
            };
            if guard.frozen {
                continue;
            }
            let Some(pane) = guard.pane.as_mut() else {
                continue;
            };
            let update = refresh(state, &id, pane);
            if update.rebound {
                guard.decision = Some("resumed".into())
            }
            drop(guard);
            if update.changed {
                notify(state, &id)
            }
        }
    }
    pub(crate) fn end(&self, state: &AppState, id: &str, generation: u64) {
        if let Some(slot) = self.slot(id, false)
            && let Ok(mut guard) = slot.lock()
            && !guard.frozen
            && let Some(pane) = guard.pane.as_mut().filter(|p| p.generation == generation)
        {
            pane.token = None;
            pane.pending = None;
            refresh(state, id, pane);
        }
    }
    pub(crate) fn freeze(&self, state: &AppState) {
        let slots = match self.inner.lock() {
            Ok(mut inner) if !inner.frozen => {
                inner.frozen = true;
                inner.panes.clone()
            }
            _ => return,
        };
        for (id, slot) in slots {
            if let Ok(mut guard) = slot.lock() {
                if let Some(pane) = guard.pane.as_mut() {
                    refresh(state, &id, pane);
                }
                guard.frozen = true;
            }
        }
    }
    pub(crate) fn discard(&self, state: &AppState, id: &str) {
        if let Some(slot) = self.slot(id, true)
            && let Ok(mut guard) = slot.lock()
            && !guard.frozen
        {
            guard.pane = None;
            guard.decision = None;
            if let Err(e) = cache::erase(&state.config().workspace_root, id) {
                eprintln!("qmux: could not discard program resume state: {e}")
            }
            drop(guard);
            if let Ok(mut inner) = self.inner.lock()
                && Arc::strong_count(&slot) == 2
            {
                inner.panes.remove(id);
            }
        }
    }
    pub(crate) fn take(
        &self,
        state: &AppState,
        id: &str,
        fallback_cwd: &Path,
        preferred_adapter: Option<&str>,
        agent_id: Option<&str>,
    ) -> Result<RecoveryChoice, String> {
        let slot = self.slot(id, true).ok_or("resume store unavailable")?;
        let mut guard = slot.lock().map_err(|_| "resume store unavailable")?;
        if guard.frozen {
            return Err("cannot restore during shutdown".into());
        }
        let entries = cache::take(&state.config().workspace_root, id)
            .map_err(|e| format!("could not claim program resume state: {e}"))?;
        let mut choice = RecoveryChoice::default();
        let mut candidates = Vec::new();
        let mut reason = "no_eligible_record";
        let session = agent_id.and_then(|id| state.agent(id).ok().flatten()?.session_id);
        for (pid, e) in &entries {
            let Some(owner) = e.lineage.first() else {
                continue;
            };
            if owner.pid != *pid || owner.uid != unsafe { libc::geteuid() } || owner.uid == 0 {
                continue;
            }
            if !matches_binding(e, preferred_adapter, agent_id, session.as_deref()) {
                continue;
            }
            if let Some(mut c) = e.candidate.clone() {
                let mut dir = c.cwd.clone().unwrap_or_else(|| c.launch_cwd.clone());
                if !dir.is_dir() && !c.explicit_cwd {
                    dir = if c.launch_cwd.is_dir() {
                        c.launch_cwd.clone()
                    } else {
                        fallback_cwd.to_path_buf()
                    };
                }
                if dir.is_dir() && rules::revalidate(state.config(), &c.argv, &dir) {
                    c.cwd = Some(dir);
                    candidates.push((e, c));
                    continue;
                }
                reason = if !dir.is_dir() {
                    "directory_unavailable"
                } else {
                    "policy_refused"
                };
            } else {
                reason = &e.reason
            }
            if e.outer_application {
                choice.veto_adapters.extend(e.adapter.clone());
            }
        }
        match select(candidates) {
            Selection::One(c) => {
                choice.candidate = Some(c);
                reason = "selected";
            }
            Selection::Ambiguous => reason = "ambiguous_foreground",
            Selection::None => {}
        }
        if !entries.is_empty() {
            choice.reason = Some(reason.into());
            guard.decision = choice.reason.clone();
        }
        Ok(choice)
    }
}

fn matches_binding(
    entry: &Entry,
    adapter: Option<&str>,
    agent: Option<&str>,
    session: Option<&str>,
) -> bool {
    adapter.is_none_or(|expected| entry.adapter.as_deref() == Some(expected))
        && agent.is_none_or(|expected| entry.agent_id.as_deref() == Some(expected))
        && !matches!((session,entry.agent_session.as_deref()),(Some(expected),Some(actual)) if expected!=actual)
}

enum Selection {
    One(ResumeCandidate),
    Ambiguous,
    None,
}
fn select(mut candidates: Vec<(&Entry, ResumeCandidate)>) -> Selection {
    // A nested reporter is eligible only alongside the verified cooperating
    // parent that contains it. Rechecking here also handles a later parent
    // clear, exit, or trust-policy change.
    let outer: Vec<_> = candidates
        .iter()
        .filter(|(e, _)| e.outer_application)
        .map(|(e, _)| e.lineage[0])
        .collect();
    candidates.retain(|(e, _)| {
        e.outer_application || e.lineage.get(1).is_some_and(|p| outer.contains(p))
    });
    let eligible: Vec<_> = candidates.iter().map(|(e, _)| e.lineage[0]).collect();
    candidates.retain(|(e, _)| !e.lineage.iter().skip(1).any(|p| eligible.contains(p)));
    if candidates.len() > 1 {
        candidates.retain(|(e, _)| e.foreground);
        if candidates.len() != 1 {
            return Selection::Ambiguous;
        }
    }
    candidates
        .pop()
        .map_or(Selection::None, |(_, c)| Selection::One(c))
}

// An ordinary shell and qmux's own job supervisor are transparent for
// adapter ownership. Other programs (including another agent of the same
// type) establish an independent job, whose clear cannot veto its ancestor.
fn ownership(
    state: &AppState,
    id: &str,
    chain: &[Identity],
    exe: &Path,
    args: &[String],
) -> (bool, Option<String>) {
    let mut agent_id = None;
    if let Ok(Some(agent)) = state.agent_by_pane(id) {
        let jobs = state.list_shell_agent_jobs().unwrap_or_default();
        let jobs: Vec<_> = jobs
            .iter()
            .filter(|j| j.pane_id == id && j.agent_id == agent.id)
            .collect();
        let supervised = state.shell_agent_job_targets().iter().any(|t| {
            jobs.iter().any(|j| j.job_id == t.job_id)
                && chain.iter().any(|p| p.pid == t.supervisor_pid)
        });
        let dedicated = state.list_panes().ok().is_some_and(|panes| {
            panes
                .iter()
                .any(|p| p.id == id && p.agent_id.as_deref() == Some(&agent.id))
        });
        let identified = agent.session_id.as_deref().is_some_and(|session| {
            rules::owner_matches_session(state.config(), &agent.adapter, session, exe, args)
        });
        if supervised || jobs.is_empty() && (dedicated && chain.len() == 1 || identified) {
            agent_id = Some(agent.id)
        }
    }
    let helper = crate::launch_path::qmux_cli_path()
        .ok()
        .and_then(|p| p.canonicalize().ok());
    let user_shell = std::env::var_os("SHELL")
        .map(PathBuf::from)
        .filter(|p| {
            p.is_absolute()
                && matches!(
                    p.file_name().and_then(|s| s.to_str()),
                    Some(
                        "bash"
                            | "zsh"
                            | "fish"
                            | "sh"
                            | "dash"
                            | "ksh"
                            | "tcsh"
                            | "csh"
                            | "nu"
                            | "xonsh"
                    )
                )
        })
        .and_then(|p| p.canonicalize().ok());
    let transparent = chain.iter().skip(1).all(|id| {
        let Some((exe, _)) = process::command(id.pid) else {
            return false;
        };
        let Ok(path) = exe.canonicalize() else {
            return false;
        };
        helper.as_ref() == Some(&path)
            || user_shell.as_ref() == Some(&path)
            || [
                "/bin/sh",
                "/bin/zsh",
                "/bin/bash",
                "/bin/dash",
                "/bin/ksh",
                "/bin/fish",
                "/usr/bin/fish",
            ]
            .iter()
            .any(|shell| std::fs::canonicalize(shell).ok().as_ref() == Some(&path))
    });
    (transparent, agent_id)
}

#[derive(Default)]
struct Update {
    changed: bool,
    rebound: bool,
}
fn refresh(state: &AppState, id: &str, pane: &mut Pane) -> Update {
    let mut rebound = false;
    let mut changed = false;
    let t = Instant::now();
    if let Some(p) = pane.pending.take() {
        let pid = p.owner.pid;
        if t <= p.deadline && process::identity(pid) == Some(p.owner) {
            let actual = process::lineage(pane.root, pid).zip(process::command(pid));
            let cwd = p
                .candidate
                .cwd
                .clone()
                .or_else(|| state.inheritable_pane_cwd(id));
            if let (Some((chain, (exe, args))), Some(cwd)) = (actual, cwd)
                && rules::validate_in_pane(state.config(), &p.candidate.argv, &cwd, &exe, &args, id)
                    .is_some()
            {
                let adapter = p.candidate.adapter.clone();
                let (outer_application, agent_id) = ownership(state, id, &chain, &exe, &args);
                pane.entries.insert(
                    pid,
                    Entry {
                        outer_application,
                        agent_session: agent_id
                            .as_deref()
                            .and_then(|id| state.agent(id).ok().flatten()?.session_id),
                        agent_id,
                        foreground: process::sample(pid).is_some_and(|(_, fg)| fg),
                        reason: "accepted".into(),
                        lineage: chain,
                        time: now(),
                        candidate: Some(p.candidate),
                        adapter,
                        missing_since: None,
                    },
                );
                changed = true;
                rebound = true;
            } else {
                pane.pending = Some(p)
            }
        }
    }
    pane.entries.retain(|pid, e| {
        // A retired managed job must also withdraw its own adapter fallback.
        // Its stable agent/session binding survives only until the pane is
        // closed or this recovery attempt is consumed.
        if e.reason == "owner_exited" {
            return true;
        }

        if pane.token.is_some()
            && let Some((owner, fg)) = process::sample(*pid)
            && e.lineage.first() == Some(&owner)
        {
            changed |= e.foreground != fg;
            e.foreground = fg;
            e.missing_since = None;
            return true;
        }
        let missing = e.missing_since.get_or_insert(t);
        let keep = t.duration_since(*missing) < Duration::from_secs(2);
        changed |= !keep;
        if !keep && e.agent_id.is_some() && e.outer_application {
            e.candidate = None;
            e.reason = "owner_exited".into();
            return true;
        }
        keep
    });
    if changed {
        persist(state, id, pane)
    }
    Update { changed, rebound }
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn entry(pids: &[u32], foreground: bool) -> Entry {
        Entry {
            lineage: pids
                .iter()
                .map(|pid| Identity {
                    pid: *pid,
                    start: 1,
                    tty: 1,
                    uid: 500,
                })
                .collect(),
            foreground,
            agent_id: None,
            agent_session: None,
            reason: "accepted".into(),
            candidate: None,
            outer_application: true,
            time: 0,
            adapter: None,
            missing_since: None,
        }
    }
    fn job(name: &str) -> ResumeCandidate {
        ResumeCandidate {
            argv: vec![name.into()],
            reported_name: name.into(),
            cwd: None,
            explicit_cwd: false,
            launch_cwd: PathBuf::from("/"),
            owner_executable: PathBuf::from(name),
            adapter: None,
        }
    }
    #[test]
    fn sibling_clear_matches_only_its_own_managed_session() {
        let mut cleared = entry(&[4, 1], true);
        cleared.adapter = Some("pi".into());
        cleared.agent_id = Some("A".into());
        cleared.agent_session = Some("one".into());
        cleared.reason = "cleared".into();
        assert!(matches_binding(
            &cleared,
            Some("pi"),
            Some("A"),
            Some("one")
        ));
        assert!(!matches_binding(
            &cleared,
            Some("pi"),
            Some("B"),
            Some("one")
        ));
        assert!(!matches_binding(
            &cleared,
            Some("pi"),
            Some("A"),
            Some("two")
        ));
        cleared.agent_id = None;
        assert!(!matches_binding(
            &cleared,
            Some("pi"),
            Some("A"),
            Some("one")
        ));
    }
    #[test]
    fn selects_ancestor_then_unique_foreground_sibling() {
        let parent = entry(&[2, 1], false);
        let mut child = entry(&[3, 2, 1], true);
        child.outer_application = false;
        assert!(matches!(
            select(vec![(&child, job("child"))]),
            Selection::None
        ));
        let sibling = entry(&[4, 1], true);
        let other = entry(&[5, 1], true);
        assert!(
            matches!(select(vec![(&parent,job("parent")),(&child,job("child"))]),Selection::One(c) if c.argv==["parent"])
        );
        assert!(
            matches!(select(vec![(&parent,job("parent")),(&child,job("child")),(&sibling,job("sibling"))]),Selection::One(c) if c.argv==["sibling"])
        );
        assert!(matches!(
            select(vec![(&other, job("other")), (&sibling, job("sibling"))]),
            Selection::Ambiguous
        ));
    }
}
