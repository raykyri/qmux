use super::{AdapterRegistry, AgentAdapter, ensure_on_path, shell_quote_arg};
use crate::host::{self, Host};
use crate::workspace::RemoteRef;
use serde::Serialize;
use serde_json::Value;
use std::collections::HashMap;
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AdapterReadiness {
    Ready,
    Missing,
    NeedsAuth,
    UnsupportedVersion,
    Error,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum AdapterAuthState {
    Authenticated,
    Unauthenticated,
    Unknown,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterMetadata {
    pub id: String,
    pub label: String,
    pub default: bool,
    /// Whether the adapter has a native fork command for terminal-session
    /// branching.
    pub supports_fork: bool,
    /// Whether the adapter can run and branch through the research harness.
    pub supports_research: bool,
    /// Whether the adapter can fork from a chosen message rather than the
    /// session head. Gates the transcript's per-message fork action, which is
    /// hidden rather than disabled for adapters without it.
    pub supports_fork_at_message: bool,
    pub supports_remote: bool,
    /// Executable name/path from qmux.config.json after home expansion.
    pub configured_binary: String,
    /// Resolved executable used for launch, absent when it cannot be found.
    pub resolved_binary: Option<String>,
    pub readiness: AdapterReadiness,
    pub message: Option<String>,
    /// Headless Research can have stricter version/auth requirements than an
    /// interactive terminal session.
    pub research_readiness: AdapterReadiness,
    pub version: Option<String>,
    pub auth: AdapterAuthState,
    pub checked_at: Option<u64>,
    pub login_command: Option<String>,
    pub install_url: Option<String>,
    pub update_command: Option<String>,
    /// Stable provider-instance identity. The first implementation has one
    /// configured instance per adapter and target; the contract does not need
    /// to change when account/home profiles are added later.
    pub instance_id: String,
    pub target: AdapterTargetMetadata,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AdapterTargetMetadata {
    pub kind: String,
    pub id: Option<String>,
    pub label: String,
}

const CACHE_TTL: Duration = Duration::from_secs(30);

struct Snapshot {
    completed: Instant,
    adapters: Vec<AdapterMetadata>,
}

/// The enclosing registry owns one immutable binary configuration. Key by
/// the group's full snapshot, not just its saved id: the host or qmux-cli
/// path can change without moving an existing group.
#[derive(Default)]
pub(super) struct ProbeCache {
    targets: Mutex<HashMap<Option<RemoteRef>, Arc<OnceLock<Snapshot>>>>,
}

impl ProbeCache {
    fn slot(&self, target: Option<&RemoteRef>, force: bool) -> Arc<OnceLock<Snapshot>> {
        let mut targets = self.targets.lock().unwrap_or_else(|err| err.into_inner());
        // Never evict an in-flight check. Even overlapping forced refreshes
        // share a single set of subprocesses; different hosts never wait on it.
        targets.retain(|key, slot| {
            slot.get().is_none_or(|snapshot| {
                snapshot.completed.elapsed() < CACHE_TTL && !(force && key.as_ref() == target)
            })
        });
        targets.entry(target.cloned()).or_default().clone()
    }

    fn local(&self) -> Option<Vec<AdapterMetadata>> {
        let slot = self.targets.lock().ok()?.get(&None)?.clone();
        let snapshot = slot.get()?;
        (snapshot.completed.elapsed() < CACHE_TTL).then(|| snapshot.adapters.clone())
    }
}

impl AdapterRegistry {
    /// Startup and follow-up selection must not wait for subprocesses.
    pub fn metadata(&self) -> Vec<AdapterMetadata> {
        self.probes
            .local()
            .unwrap_or_else(|| self.discover(&Host::Local))
    }

    fn discover(&self, host: &Host) -> Vec<AdapterMetadata> {
        self.adapters
            .iter()
            .map(|adapter| AdapterMetadata::new(adapter.as_ref(), host))
            .collect()
    }

    pub fn probe(&self, target: Option<&RemoteRef>, force: bool) -> Vec<AdapterMetadata> {
        let slot = self.probes.slot(target, force);
        slot.get_or_init(|| {
            let adapters = self.probe_uncached(&host::for_group(target));
            Snapshot {
                adapters,
                completed: Instant::now(),
            }
        })
        .adapters
        .clone()
    }

    fn probe_uncached(&self, host: &Host) -> Vec<AdapterMetadata> {
        let mut adapters = self.discover(host);
        let prerequisite = host.remote().and_then(|remote| {
            match run_remote_command_presence_probe(host, &remote.qmux_cli) {
                Ok(output) if output.success => None,
                Ok(_) => Some(format!(
                    "Remote '{}' does not provide the configured qmuxCli '{}'; install qmux-cli there or update the remote configuration.",
                    remote.label, remote.qmux_cli
                )),
                Err(err) => Some(err),
            }
        });
        let checked_at = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|duration| u64::try_from(duration.as_millis()).ok());
        std::thread::scope(|scope| {
            let mut workers = Vec::new();
            for adapter in &mut adapters {
                adapter.checked_at = checked_at;
                if adapter.resolved_binary.is_none() {
                    continue;
                }
                if let Some(err) = &prerequisite {
                    adapter.fail(err.clone());
                    adapter.resolved_binary = None;
                    continue;
                }
                let input = adapter.clone();
                workers.push((adapter, scope.spawn(move || input.check(host))));
            }
            for (adapter, worker) in workers {
                match worker.join() {
                    Ok(checked) => *adapter = checked,
                    Err(_) => adapter.fail(format!(
                        "Could not verify {}{}.",
                        adapter.label,
                        host_suffix(host)
                    )),
                }
            }
        });
        adapters
    }

    pub fn ensure_ready_for_research(&self, id: &str) -> Result<(), String> {
        if !self.get(id)?.supports_research() {
            return Err(format!("The {id} adapter does not support Research."));
        }
        let adapter = self
            .probe(None, false)
            .into_iter()
            .find(|adapter| adapter.id == id)
            .ok_or_else(|| format!("unknown agent adapter '{id}'"))?;
        if adapter.research_readiness == AdapterReadiness::Ready {
            Ok(())
        } else {
            Err(adapter
                .message
                .unwrap_or_else(|| format!("{} is not ready to run Research.", adapter.label)))
        }
    }

    pub fn default_fork_adapter(&self) -> Result<String, String> {
        self.metadata()
            .into_iter()
            .filter(|adapter| {
                adapter.supports_research && adapter.research_readiness == AdapterReadiness::Ready
            })
            .min_by_key(|adapter| !adapter.default)
            .map(|adapter| adapter.id)
            .ok_or_else(|| "no installed agent supports research follow-ups".to_string())
    }
}

impl AdapterMetadata {
    fn new(adapter: &dyn AgentAdapter, host: &Host) -> Self {
        let id = adapter.id();
        let label = adapter.display_name();
        let binary = adapter.configured_binary();
        let (instance_id, target) = match host.remote() {
            Some(remote) => (
                format!("remote:{}:{id}", remote.id),
                AdapterTargetMetadata {
                    kind: "remote".into(),
                    id: Some(remote.id.clone()),
                    label: remote.label.clone(),
                },
            ),
            None => (
                format!("local:{id}"),
                AdapterTargetMetadata {
                    kind: "local".into(),
                    id: None,
                    label: "This Mac".into(),
                },
            ),
        };
        let (resolved_binary, readiness, message) = if host.is_local() {
            match ensure_on_path(binary) {
                Some(path) => (
                    Some(path.display().to_string()),
                    AdapterReadiness::Ready,
                    None,
                ),
                None => (
                    None,
                    AdapterReadiness::Missing,
                    Some(format!(
                        "{label} was not found. Install it or configure its binary path."
                    )),
                ),
            }
        } else if !adapter.supports_remote() {
            (
                None,
                AdapterReadiness::Error,
                Some(format!(
                    "{label} cannot run on remote '{}' yet; its integration currently requires local paths and hooks.",
                    host.label()
                )),
            )
        } else if binary.trim().is_empty() {
            (
                None,
                AdapterReadiness::Missing,
                Some(format!(
                    "{label} has no binary configured for {}.",
                    host.label()
                )),
            )
        } else {
            (
                Some(binary.trim().to_owned()),
                AdapterReadiness::Ready,
                Some("Remote terminal ready; Research remains local-only.".into()),
            )
        };
        Self {
            id: id.to_owned(),
            label: label.to_owned(),
            default: id == "claude",
            supports_fork: adapter.supports_fork(),
            supports_research: adapter.supports_research(),
            supports_fork_at_message: adapter.supports_fork_at_message(),
            supports_remote: adapter.supports_remote(),
            configured_binary: binary.to_owned(),
            resolved_binary,
            readiness,
            message,
            research_readiness: if host.is_local() {
                readiness
            } else {
                AdapterReadiness::Error
            },
            version: None,
            auth: AdapterAuthState::Unknown,
            checked_at: None,
            login_command: adapter_login_command(id, binary),
            install_url: adapter_install_url(id).map(str::to_string),
            update_command: adapter_update_command(id, binary),
            instance_id,
            target,
        }
    }

    fn fail(&mut self, message: String) {
        self.readiness = AdapterReadiness::Error;
        self.research_readiness = AdapterReadiness::Error;
        self.message = Some(message);
    }

    fn check(mut self, host: &Host) -> Self {
        let Some(binary) = self.resolved_binary.as_deref() else {
            return self;
        };
        let version = match run_adapter_probe(host, binary, adapter_version_args(&self.id)) {
            Ok(output) if output.success => output.text,
            Ok(output) => {
                self.fail(first_probe_line(&output.text).unwrap_or_else(|| {
                    format!("{} version check failed{}", self.label, host_suffix(host))
                }));
                return self;
            }
            Err(err) => {
                self.fail(err);
                return self;
            }
        };
        self.version = first_probe_line(&version);
        if host.is_local()
            && self.id == "claude"
            && let Some(version) = crate::claude_sdk::parse_claude_version(&version)
            && !version.meets_floor()
        {
            self.research_readiness = AdapterReadiness::UnsupportedVersion;
            self.message = Some(format!(
                "Claude Code {} can open a terminal, but Research requires 2.1.0 or newer.",
                version.display()
            ));
        }
        if let Some(args) = adapter_auth_args(&self.id)
            && let Ok(output) = run_adapter_probe(host, binary, args)
        {
            self.auth = classify_auth(&self.id, &output);
            if self.auth == AdapterAuthState::Unauthenticated {
                self.readiness = AdapterReadiness::NeedsAuth;
                if host.is_local() {
                    self.research_readiness = AdapterReadiness::NeedsAuth;
                }
                self.message = self.login_command.as_ref().map(|command| {
                    let where_to_run = if host.is_local() {
                        ""
                    } else {
                        " in a remote shell"
                    };
                    format!(
                        "{} is not signed in{}. Run `{command}`{where_to_run} and check again.",
                        self.label,
                        host_suffix(host)
                    )
                });
            }
        }
        self
    }
}

fn host_suffix(host: &Host) -> String {
    host.remote()
        .map(|remote| format!(" on {}", remote.label))
        .unwrap_or_default()
}

struct ProbeOutput {
    success: bool,
    text: String,
}

fn adapter_version_args(adapter_id: &str) -> &'static [&'static str] {
    match adapter_id {
        "claude" => &["-v"],
        _ => &["--version"],
    }
}

fn adapter_auth_args(adapter_id: &str) -> Option<&'static [&'static str]> {
    match adapter_id {
        "claude" => Some(&["auth", "status", "--json"]),
        "codex" => Some(&["login", "status"]),
        "grok" => Some(&["auth", "status"]),
        "fx" => Some(&["status", "--json"]),
        _ => None,
    }
}

fn adapter_login_command(adapter_id: &str, binary: &str) -> Option<String> {
    let binary = shell_quote_arg(binary);
    match adapter_id {
        "claude" => Some(format!("{binary} auth login")),
        "codex" | "grok" | "fx" => Some(format!("{binary} login")),
        "opencode" => Some(format!("{binary} auth login")),
        "cursor" => Some(format!("{binary} login")),
        "devin" => Some(format!("{binary} auth login")),
        "antigravity" => Some(binary),
        _ => None,
    }
}

fn adapter_install_url(adapter_id: &str) -> Option<&'static str> {
    match adapter_id {
        "claude" => Some("https://docs.anthropic.com/en/docs/claude-code/setup"),
        "codex" => Some("https://developers.openai.com/codex/cli"),
        "opencode" => Some("https://opencode.ai/docs/"),
        "grok" => Some("https://docs.x.ai/docs/grok-code-fast-1"),
        "pi" => Some("https://github.com/badlogic/pi-mono"),
        "cursor" => Some("https://cursor.com/docs/cli/overview"),
        "devin" => Some("https://docs.devin.ai/work-with-devin/devin-cli"),
        "antigravity" => Some("https://antigravity.google/docs/cli/reference"),
        "fx" => Some("https://fx.sh/docs/getting-started/installation"),
        _ => None,
    }
}

fn adapter_update_command(adapter_id: &str, binary: &str) -> Option<String> {
    let binary = shell_quote_arg(binary);
    match adapter_id {
        "claude" => Some(format!("{binary} update")),
        "codex" => Some("npm install -g @openai/codex@latest".to_string()),
        "opencode" | "fx" => Some(format!("{binary} upgrade")),
        "pi" => Some("npm install -g @mariozechner/pi-coding-agent@latest".to_string()),
        _ => None,
    }
}

fn run_adapter_probe(host: &Host, binary: &str, args: &[&str]) -> Result<ProbeOutput, String> {
    let command = format!("{binary} {}{}", args.join(" "), host_suffix(host));
    let process = host.command(crate::host::RemoteCommand {
        program: binary,
        args: args.iter().map(|arg| (*arg).to_string()).collect(),
        ..Default::default()
    });
    run_adapter_probe_command(process, &command)
}

fn run_remote_command_presence_probe(host: &Host, program: &str) -> Result<ProbeOutput, String> {
    let command = format!("find {program} on {}", host.label());
    let process = host.command(crate::host::RemoteCommand {
        program: "sh",
        args: vec![
            "-c".to_string(),
            "command -v \"$1\" >/dev/null 2>&1".to_string(),
            "qmux-remote-probe".to_string(),
            program.to_string(),
        ],
        ..Default::default()
    });
    run_adapter_probe_command(process, &command)
}

fn run_adapter_probe_command(mut process: Command, command: &str) -> Result<ProbeOutput, String> {
    let mut child = process
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| format!("failed to run `{command}`: {err}"))?;
    let stdout = child
        .stdout
        .take()
        .ok_or_else(|| format!("`{command}` stdout was not piped"))?;
    let stderr = child
        .stderr
        .take()
        .ok_or_else(|| format!("`{command}` stderr was not piped"))?;
    let stdout_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stdout.take(64 * 1024).read_to_end(&mut bytes);
        bytes
    });
    let stderr_reader = std::thread::spawn(move || {
        let mut bytes = Vec::new();
        let _ = stderr.take(64 * 1024).read_to_end(&mut bytes);
        bytes
    });
    let deadline = Instant::now() + Duration::from_secs(3);
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(format!("`{command}` timed out"));
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_reader.join();
                let _ = stderr_reader.join();
                return Err(format!("failed to wait for `{command}`: {err}"));
            }
        }
    };
    let mut bytes = stdout_reader.join().unwrap_or_default();
    bytes.extend(stderr_reader.join().unwrap_or_default());
    Ok(ProbeOutput {
        success: status.success(),
        text: String::from_utf8_lossy(&bytes).trim().to_string(),
    })
}

fn first_probe_line(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| {
            line.chars()
                .filter(|character| !character.is_control())
                .take(160)
                .collect()
        })
}

fn classify_auth(adapter_id: &str, output: &ProbeOutput) -> AdapterAuthState {
    if adapter_id == "claude"
        && let Ok(value) = serde_json::from_str::<Value>(&output.text)
        && let Some(authenticated) = value
            .get("loggedIn")
            .or_else(|| value.get("authenticated"))
            .and_then(Value::as_bool)
    {
        return if authenticated {
            AdapterAuthState::Authenticated
        } else {
            AdapterAuthState::Unauthenticated
        };
    }
    if adapter_id == "fx" {
        let parsed = serde_json::from_str::<Value>(&output.text)
            .ok()
            .or_else(|| {
                output
                    .text
                    .lines()
                    .find_map(|line| serde_json::from_str::<Value>(line.trim()).ok())
            });
        if let Some(value) = parsed
            && let Some(auth) = value.get("auth").and_then(Value::as_str)
        {
            let trimmed = auth.trim();
            if trimmed.eq_ignore_ascii_case("missing") || trimmed.is_empty() {
                return AdapterAuthState::Unauthenticated;
            }
            return if output.success {
                AdapterAuthState::Authenticated
            } else {
                AdapterAuthState::Unknown
            };
        }
    }
    let text = output.text.to_ascii_lowercase();
    if text.contains("not logged in")
        || text.contains("not authenticated")
        || text.contains("unauthenticated")
        || text.contains("login required")
        || text.contains("no credentials")
    {
        return AdapterAuthState::Unauthenticated;
    }
    if output.success
        && (text.contains("logged in")
            || text.contains("authenticated")
            || text.contains("authentication: valid"))
    {
        return AdapterAuthState::Authenticated;
    }
    AdapterAuthState::Unknown
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forced_checks_join_pending_work_but_replace_completed_results() {
        let cache = ProbeCache::default();
        let pending = cache.slot(None, false);
        assert!(Arc::ptr_eq(&pending, &cache.slot(None, true)));
        // An in-flight probe must not block a startup metadata read.
        assert!(cache.local().is_none());
        pending.get_or_init(|| Snapshot {
            completed: Instant::now(),
            adapters: Vec::new(),
        });
        assert!(cache.local().is_some());
        assert!(Arc::ptr_eq(&pending, &cache.slot(None, false)));
        assert!(!Arc::ptr_eq(&pending, &cache.slot(None, true)));
    }

    #[test]
    fn changing_the_remote_cli_cannot_reuse_a_previous_prerequisite_check() {
        let cache = ProbeCache::default();
        let mut remote = RemoteRef {
            id: "build".into(),
            label: "Build".into(),
            host: "build".into(),
            multiplexer: Default::default(),
            qmux_cli: None,
            workspace_root: None,
        };
        let original = cache.slot(Some(&remote), false);
        assert!(!Arc::ptr_eq(&original, &cache.slot(None, false)));
        remote.qmux_cli = Some("/opt/qmux-cli".into());
        assert!(!Arc::ptr_eq(&original, &cache.slot(Some(&remote), false)));
    }

    #[test]
    fn expired_results_are_never_used_for_launch_selection() {
        let cache = ProbeCache::default();
        let expired = cache.slot(None, false);
        expired.get_or_init(|| Snapshot {
            completed: Instant::now() - CACHE_TTL,
            adapters: Vec::new(),
        });
        assert!(cache.local().is_none());
        assert!(!Arc::ptr_eq(&expired, &cache.slot(None, false)));
    }

    #[test]
    fn auth_probe_requires_definitive_status_evidence() {
        assert_eq!(
            classify_auth(
                "claude",
                &ProbeOutput {
                    success: true,
                    text: r#"{"loggedIn":true}"#.to_string(),
                },
            ),
            AdapterAuthState::Authenticated
        );
        assert_eq!(
            classify_auth(
                "codex",
                &ProbeOutput {
                    success: false,
                    text: "Not logged in".to_string(),
                },
            ),
            AdapterAuthState::Unauthenticated
        );
        // Custom providers and older CLIs can reject the probe command even
        // while their environment credentials work. Do not turn ambiguity
        // into a false sign-out gate.
        assert_eq!(
            classify_auth(
                "grok",
                &ProbeOutput {
                    success: false,
                    text: "unknown command: auth".to_string(),
                },
            ),
            AdapterAuthState::Unknown
        );
    }

    #[test]
    fn remote_prerequisite_probe_treats_the_program_as_one_opaque_argument() {
        let host = crate::host::Host::Local;
        assert!(
            run_remote_command_presence_probe(&host, "/bin/sh")
                .unwrap()
                .success
        );
        assert!(
            !run_remote_command_presence_probe(&host, "/definitely missing/qmux-cli")
                .unwrap()
                .success
        );
    }
}
