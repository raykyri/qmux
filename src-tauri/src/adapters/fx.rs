use super::{
    AdapterNotification, AdapterNotificationOutcome, AgentAdapter, ComposerPolicy, LaunchEnv,
    PrepareShellAgentLaunchRequest, PreparedShellAgentLaunch, ShellCommandIntegration,
    SpawnAgentRequest, WorkspaceObservation, apply_shell_cli_model, cli_flag_value, ensure_on_path,
    prepared_shell_agent, record_shell_session_lineage, reusable_session_agent, shell_cli_model,
    shell_quote_arg,
};
use crate::config::QmuxConfig;
use crate::events::QmuxEvent;
use crate::launch_path::apply_launch_path;
use crate::pty::{
    CommandPlan, InitialPaneSize, PaneMeta, agent_pane_envs, plan_to_spec, recoverable_dir,
    spawn_pty,
};
use crate::state::{AgentSendSource, AppState, PaneInfo, PaneKind};
use crate::transcript::{Turn, TurnBlock, start_transcript_tail};
use crate::turn_queue::{IdleResolution, advance_after_failure, advance_after_idle};
use crate::workspace::{
    ActiveWorkspaceSource, AgentInfo, AgentStatus, PrepareAgentWorkspaceRequest, attach_agent_pane,
    mark_agent_failed, mark_agent_spawn_failed, prepare_agent_workspace,
    prepare_agent_workspace_with_parent,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

const FX_PERMISSION_MODES: &[&str] = &["auto", "ask", "full-access"];
const FX_EFFORT_LEVELS: &[&str] = &["auto", "minimal", "low", "medium", "high", "xhigh", "max"];
const FX_FORK_TIMEOUT: Duration = Duration::from_secs(10);
const FX_LATEST_PROMPT_TAIL_BYTES: u64 = 128 * 1024;

/// Top-level `fx` subcommands that run a non-interactive utility command and exit,
/// rather than opening the interactive agent TUI. `session` is handled separately
/// because `fx session resume ...` opens the interactive TUI while `fx session <id>`,
/// `fx session fork`, and `fx session recover` are non-interactive utilities.
const FX_PASSTHROUGH_SUBCOMMANDS: &[&str] = &[
    "ask",
    "pr",
    "issue",
    "sessions",
    "login",
    "logout",
    "provider",
    "models",
    "teams",
    "credits",
    "balance",
    "usage",
    "status",
    "doctor",
    "mcp",
    "hook",
    "slack",
    "permissions",
    "workspace",
    "config",
    "theme",
    "upgrade",
    "update",
    "acp",
    "completion",
    "help",
];

/// Adapter for the Vercel `fx` coding agent CLI.
///
/// `fx` ships native host-integration protocols that work out of the box without
/// modifying user configuration or requiring interactive hook trust:
/// - Herdr JSON-RPC lifecycle reporting over `HERDR_SOCKET_PATH` / `HERDR_PANE_ID`,
///   authenticated with a dedicated least-privilege per-pane `herdr_token` on qmux's
///   control socket;
/// - OSC 7501 program status and OSC 7577 program resume sequences;
/// - Append-only v2 JSONL transcripts at `$FX_HOME/sessions/v2/<session-id>/log.jsonl`;
/// - Native session forking via `fx session fork --id=<id> --json`.
#[derive(Clone, Debug)]
pub struct FxAdapter {
    binary: String,
}

impl FxAdapter {
    pub fn new(config: &QmuxConfig) -> Self {
        Self {
            binary: config.fx_binary(),
        }
    }

    pub(crate) fn ensure_binary(&self) -> Result<String, String> {
        let binary = ensure_on_path(&self.binary).ok_or_else(|| {
            format!(
                "fx adapter binary '{}' was not found on PATH or standard tool paths. Install fx or update adapters.fx.binary in qmux.config.json.",
                self.binary
            )
        })?;
        Ok(binary.display().to_string())
    }
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FxLaunchOptions {
    #[serde(default)]
    permission_mode: Option<String>,
    #[serde(default)]
    effort: Option<String>,
}

impl FxLaunchOptions {
    fn from_value(value: Value) -> Result<Self, String> {
        if value.is_null() {
            return Ok(Self::default());
        }
        let mut parsed: Self = serde_json::from_value(value)
            .map_err(|err| format!("invalid fx adapter options: {err}"))?;
        if let Some(mode) = parsed.permission_mode.take() {
            let trimmed = mode.trim();
            if !trimmed.is_empty() {
                parsed.permission_mode = Some(canonicalize_permission_mode(trimmed)?);
            }
        }
        if let Some(effort) = parsed.effort.take() {
            let trimmed = effort.trim();
            if !trimmed.is_empty() {
                parsed.effort = Some(canonicalize_effort(trimmed)?);
            }
        }
        Ok(parsed)
    }
}

fn canonicalize_permission_mode(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().to_ascii_lowercase();
    let canonical = match normalized.as_str() {
        "yolo" => "full-access",
        other if FX_PERMISSION_MODES.contains(&other) => other,
        _ => {
            return Err(format!(
                "unsupported fx permission mode '{raw}'; expected one of: {}",
                FX_PERMISSION_MODES.join(", ")
            ));
        }
    };
    Ok(canonical.to_string())
}

fn canonicalize_effort(raw: &str) -> Result<String, String> {
    let normalized = raw.trim().to_ascii_lowercase();
    if FX_EFFORT_LEVELS.contains(&normalized.as_str()) {
        Ok(normalized)
    } else {
        Err(format!(
            "unsupported fx reasoning effort '{raw}'; expected one of: {}",
            FX_EFFORT_LEVELS.join(", ")
        ))
    }
}

/// Validates an `fx` session identifier. Rejects leading `-` (prevents CLI flag
/// injection into `--resume <id>`) and reserved selectors (`last`, `current`),
/// while allowing leading `_` since `fx` emits 12-char base64url session IDs.
pub(crate) fn valid_fx_session_id(session_id: &str) -> Option<&str> {
    let session_id = session_id.trim();
    if session_id.is_empty()
        || session_id.len() > 128
        || session_id.starts_with('-')
        || matches!(session_id, "last" | "current")
    {
        return None;
    }
    session_id
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_')
        .then_some(session_id)
}

pub(crate) fn fx_home_from(
    fx_home: Option<std::ffi::OsString>,
    home: Option<std::ffi::OsString>,
) -> Result<PathBuf, String> {
    let home_dir = home.filter(|v| !v.is_empty()).map(PathBuf::from);
    if let Some(raw) = fx_home.filter(|v| !v.is_empty()) {
        let candidate = PathBuf::from(raw);
        if candidate.is_absolute()
            && candidate != Path::new("/")
            && home_dir.as_deref() != Some(candidate.as_path())
        {
            return Ok(candidate);
        }
    }
    home_dir
        .map(|home| home.join(".fx"))
        .ok_or_else(|| "HOME is not set; cannot resolve fx home".to_string())
}

pub(crate) fn fx_home() -> Result<PathBuf, String> {
    fx_home_from(env::var_os("FX_HOME"), env::var_os("HOME"))
}

pub(crate) fn transcript_path_for_session(fx_home: &Path, session_id: &str) -> Option<PathBuf> {
    let session_id = valid_fx_session_id(session_id)?;
    Some(
        fx_home
            .join("sessions")
            .join("v2")
            .join(session_id)
            .join("log.jsonl"),
    )
}

fn transcript_candidate_is_safe(path: &Path) -> bool {
    if !path.is_absolute() || path.file_name().and_then(|n| n.to_str()) != Some("log.jsonl") {
        return false;
    }
    if let Some(parent) = path.parent()
        && let Ok(meta) = fs::symlink_metadata(parent)
        && !meta.file_type().is_dir()
    {
        return false;
    }
    if let Ok(meta) = fs::symlink_metadata(path)
        && !meta.file_type().is_file()
    {
        return false;
    }
    true
}

fn open_regular_file_nofollow(path: &Path) -> Option<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    let meta = file.metadata().ok()?;
    meta.is_file().then_some(file)
}

fn ensure_local_group(state: &AppState, group_id: Option<&str>) -> Result<(), String> {
    if let Some(group_id) = group_id
        && state
            .group(group_id)?
            .is_some_and(|group| group.is_remote())
    {
        return Err("fx does not support remote workspaces yet".to_string());
    }
    Ok(())
}

fn fx_pane_envs(
    state: &AppState,
    pane_id: &str,
    agent_id: &str,
) -> Result<Vec<(String, String)>, String> {
    let mut envs = agent_pane_envs(state, pane_id, agent_id)?;
    let herdr_token = state.rotate_pane_herdr_token(pane_id)?;
    envs.push((
        "HERDR_SOCKET_PATH".to_string(),
        state.config().socket_path.display().to_string(),
    ));
    envs.push(("HERDR_PANE_ID".to_string(), herdr_token));
    // Ensure a parent shell's FX_HERDR=0 does not disable qmux's own lifecycle link.
    envs.push(("FX_HERDR".to_string(), "1".to_string()));
    Ok(envs)
}

fn attach_fx_agent_pane(
    state: &AppState,
    agent_id: &str,
    pane_id: String,
    has_initial_prompt: bool,
) -> Result<AgentInfo, String> {
    let agent = attach_agent_pane(state, agent_id, pane_id)?;
    state.set_fx_blocked_on_dialog(&agent.id, false);
    if has_initial_prompt {
        state.mark_fx_initial_prompt_pending(&agent.id);
        state
            .mutate_agent(&agent.id, |live| {
                live.status = AgentStatus::Running;
            })?
            .ok_or_else(|| format!("agent {} disappeared during attach", agent.id))
    } else {
        state.clear_fx_initial_prompt_pending(&agent.id);
        state
            .mutate_agent(&agent.id, |live| {
                live.status = AgentStatus::Starting;
            })?
            .ok_or_else(|| format!("agent {} disappeared during attach", agent.id))
    }
}

fn build_fx_args(
    model: Option<&str>,
    effort: Option<&str>,
    permission_mode: Option<&str>,
    prompt: Option<&str>,
) -> Vec<String> {
    let mut args = Vec::new();
    append_fx_common_flags(&mut args, model, effort, permission_mode);
    if let Some(prompt) = prompt.map(str::trim).filter(|p| !p.is_empty()) {
        // Always precede positional prompt text with `--` so a single-word
        // prompt (e.g. "hello" or "status") is not parsed as an fx subcommand.
        args.push("--".to_string());
        args.push(prompt.to_string());
    }
    args
}

fn build_fx_resume_args(
    model: Option<&str>,
    effort: Option<&str>,
    permission_mode: Option<&str>,
    session_id: Option<&str>,
    prompt: Option<&str>,
) -> (Vec<String>, bool) {
    let mut args = Vec::new();
    let mut resumed = false;
    if let Some(session_id) = session_id.and_then(valid_fx_session_id) {
        args.push(format!("--resume={session_id}"));
        resumed = true;
    }
    append_fx_common_flags(&mut args, model, effort, permission_mode);
    if let Some(prompt) = prompt.map(str::trim).filter(|p| !p.is_empty()) {
        args.push("--".to_string());
        args.push(prompt.to_string());
    }
    (args, resumed)
}

fn append_fx_common_flags(
    args: &mut Vec<String>,
    model: Option<&str>,
    effort: Option<&str>,
    permission_mode: Option<&str>,
) {
    if let Some(model) = model.map(str::trim).filter(|m| !m.is_empty()) {
        args.push("--model".to_string());
        args.push(model.to_string());
    }
    if let Some(effort) = effort.map(str::trim).filter(|e| !e.is_empty()) {
        args.push("--effort".to_string());
        args.push(effort.to_string());
    }
    if let Some(mode) = permission_mode.map(str::trim).filter(|m| !m.is_empty()) {
        args.push("--permission-mode".to_string());
        args.push(mode.to_string());
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum FxShellDisposition {
    Supervised,
    Passthrough,
}

fn fx_value_flag(arg: &str) -> bool {
    matches!(
        arg,
        "--context-limit"
            | "--add-dir"
            | "--tool-placement"
            | "--provider"
            | "--provider-order"
            | "--model"
            | "--effort"
            | "--profile"
            | "--instances"
            | "--control-dir"
            | "--control-key-fd"
            | "--permission-mode"
    )
}

fn fx_shell_disposition(args: &[String]) -> FxShellDisposition {
    let mut index = 0;
    let mut first_positional: Option<(usize, &str)> = None;
    let mut saw_resume_or_continue = false;
    while index < args.len() {
        let arg = args[index].as_str();
        if arg == "--" {
            break;
        }
        if matches!(arg, "-h" | "--help" | "-v" | "--version") {
            return FxShellDisposition::Passthrough;
        }
        if matches!(arg, "-c" | "--continue") {
            saw_resume_or_continue = true;
            index += 1;
            continue;
        }
        if matches!(arg, "-r" | "--resume") {
            saw_resume_or_continue = true;
            // `-r` / `--resume` takes an optional selector; skip it if present
            // and not another flag so it isn't mistaken for a subcommand.
            if args
                .get(index + 1)
                .is_some_and(|next| !next.starts_with('-'))
            {
                index += 2;
            } else {
                index += 1;
            }
            continue;
        }
        if arg.starts_with("--resume=") || arg.starts_with("-r=") {
            saw_resume_or_continue = true;
            index += 1;
            continue;
        }
        if fx_value_flag(arg) {
            index += 2;
            continue;
        }
        if arg.starts_with('-') {
            index += 1;
            continue;
        }
        if first_positional.is_none() {
            first_positional = Some((index, arg));
        }
        index += 1;
    }

    if saw_resume_or_continue {
        return FxShellDisposition::Supervised;
    }

    if let Some((pos, token)) = first_positional {
        if token == "session" {
            return match args.get(pos + 1).map(String::as_str) {
                Some("resume") => FxShellDisposition::Supervised,
                _ => FxShellDisposition::Passthrough,
            };
        }
        if FX_PASSTHROUGH_SUBCOMMANDS.contains(&token) {
            return FxShellDisposition::Passthrough;
        }
    }

    FxShellDisposition::Supervised
}

fn fx_resume_session_id(args: &[String]) -> Option<String> {
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].as_str();
        if arg == "--" {
            return None;
        }
        if matches!(arg, "-r" | "--resume") {
            let next = args.get(index + 1)?.as_str();
            return valid_fx_session_id(next).map(ToString::to_string);
        }
        if let Some(value) = arg
            .strip_prefix("--resume=")
            .or_else(|| arg.strip_prefix("-r="))
        {
            return valid_fx_session_id(value).map(ToString::to_string);
        }
        if fx_value_flag(arg) {
            index += 2;
            continue;
        }
        if arg == "session" && args.get(index + 1).map(String::as_str) == Some("resume") {
            let next = args.get(index + 2)?.as_str();
            return valid_fx_session_id(next).map(ToString::to_string);
        }
        index += 1;
    }
    None
}

fn fx_args_contain_prompt(args: &[String]) -> bool {
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].as_str();
        if arg == "--" {
            return args[index + 1..].iter().any(|part| !part.trim().is_empty());
        }
        if matches!(arg, "-r" | "--resume") {
            if args
                .get(index + 1)
                .is_some_and(|next| !next.starts_with('-'))
            {
                index += 2;
            } else {
                index += 1;
            }
            continue;
        }
        if fx_value_flag(arg) {
            index += 2;
            continue;
        }
        if arg.starts_with('-') {
            index += 1;
            continue;
        }
        if arg == "session" && args.get(index + 1).map(String::as_str) == Some("resume") {
            // `fx session resume [last|<id>|<folder>]` does not take a trailing prompt.
            return false;
        }
        if !arg.trim().is_empty() {
            return true;
        }
        index += 1;
    }
    false
}

fn fx_shell_permission_mode(args: &[String]) -> Option<String> {
    let mut mode: Option<String> = None;
    let mut index = 0;
    while index < args.len() {
        let arg = args[index].as_str();
        if arg == "--" {
            break;
        }
        if let Some(value) = arg.strip_prefix("--permission-mode=") {
            if let Ok(parsed) = canonicalize_permission_mode(value) {
                mode = Some(parsed);
            }
            index += 1;
            continue;
        }
        if arg == "--permission-mode" {
            if let Some(value) = args.get(index + 1)
                && !value.starts_with('-')
                && let Ok(parsed) = canonicalize_permission_mode(value)
            {
                mode = Some(parsed);
                index += 2;
                continue;
            }
            index += 1;
            continue;
        }
        if matches!(arg, "-r" | "--resume") {
            if args
                .get(index + 1)
                .is_some_and(|next| !next.starts_with('-'))
            {
                index += 2;
            } else {
                index += 1;
            }
            continue;
        }
        if fx_value_flag(arg) {
            index += 2;
            continue;
        }
        match arg {
            "--ask" => mode = Some("ask".to_string()),
            "--auto" => mode = Some("auto".to_string()),
            "--full-access" | "--yolo" => mode = Some("full-access".to_string()),
            _ => {}
        }
        index += 1;
    }
    mode
}

fn fx_shell_effort(args: &[String]) -> Option<String> {
    cli_flag_value(args, "--effort").and_then(|effort| canonicalize_effort(&effort).ok())
}

#[derive(Deserialize)]
struct FxSessionForkOutput {
    fork_id: Option<String>,
    error: Option<String>,
}

impl FxAdapter {
    fn fork_fx_session(&self, session_id: &str) -> Result<String, String> {
        let binary = self.ensure_binary()?;
        let session_id = valid_fx_session_id(session_id)
            .ok_or_else(|| format!("invalid fx session id for fork: {session_id:?}"))?;

        let mut command = Command::new(&binary);
        apply_launch_path(&mut command);
        command
            .args(["session", "fork", &format!("--id={session_id}"), "--json"])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        let mut child = command
            .spawn()
            .map_err(|err| format!("failed to run `fx session fork`: {err}"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| "`fx session fork` stdout was not piped".to_string())?;
        let stderr = child
            .stderr
            .take()
            .ok_or_else(|| "`fx session fork` stderr was not piped".to_string())?;

        let stdout_reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stdout.take(128 * 1024).read_to_end(&mut buf);
            buf
        });
        let stderr_reader = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr.take(128 * 1024).read_to_end(&mut buf);
            buf
        });

        let deadline = Instant::now() + FX_FORK_TIMEOUT;
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_reader.join();
                    let _ = stderr_reader.join();
                    return Err("`fx session fork` timed out".to_string());
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                Err(err) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = stdout_reader.join();
                    let _ = stderr_reader.join();
                    return Err(format!("failed waiting for `fx session fork`: {err}"));
                }
            }
        };

        let stdout_text = String::from_utf8_lossy(&stdout_reader.join().unwrap_or_default())
            .trim()
            .to_string();
        let stderr_text = String::from_utf8_lossy(&stderr_reader.join().unwrap_or_default())
            .trim()
            .to_string();

        if let Some(parsed) = parse_fx_fork_output(&stdout_text) {
            if let Some(fork_id) = parsed.fork_id.as_deref().and_then(valid_fx_session_id) {
                return Ok(fork_id.to_string());
            }
            if let Some(err) = parsed.error.filter(|e| !e.trim().is_empty()) {
                return Err(format!("fx session fork failed: {err}"));
            }
        }

        if !status.success() {
            let detail = if !stderr_text.is_empty() {
                stderr_text
            } else if !stdout_text.is_empty() {
                stdout_text
            } else {
                format!("exited with {status}")
            };
            return Err(format!("fx session fork failed: {detail}"));
        }

        Err("fx session fork did not return a valid fork_id".to_string())
    }

    pub fn shell_fork_args(
        &self,
        source: &AgentInfo,
        _cwd: &Path,
        prompt: Option<&str>,
    ) -> Result<Vec<String>, String> {
        let session_id = source
            .session_id
            .as_deref()
            .and_then(valid_fx_session_id)
            .ok_or_else(|| {
                "this fx session isn't ready to fork yet (no session id); send a turn first"
                    .to_string()
            })?;
        let fork_id = self.fork_fx_session(session_id)?;
        let (args, _) = build_fx_resume_args(
            source.model.as_deref(),
            source.effort.as_deref(),
            source.approval_mode.as_deref(),
            Some(&fork_id),
            prompt,
        );
        Ok(args)
    }

    fn spawn_pane(&self, state: &AppState, request: SpawnAgentRequest) -> Result<PaneInfo, String> {
        ensure_local_group(state, request.group_id.as_deref())?;
        let binary = self.ensure_binary()?;
        let options = FxLaunchOptions::from_value(request.options)?;

        let resume_session_id = request
            .resume_session_id
            .as_deref()
            .and_then(valid_fx_session_id)
            .map(ToString::to_string);
        if request.fork_session && resume_session_id.is_none() {
            return Err("forking an fx session requires a valid session id".to_string());
        }

        let effective_session_id = if request.fork_session {
            let source_id = resume_session_id
                .as_deref()
                .ok_or_else(|| "forking an fx session requires a valid session id".to_string())?;
            Some(self.fork_fx_session(source_id)?)
        } else {
            resume_session_id.clone()
        };

        let mut agent = prepare_agent_workspace_with_parent(
            state,
            PrepareAgentWorkspaceRequest {
                group_id: request.group_id,
                base_repo: request.base_repo,
                base_ref: request.base_ref,
                adapter: self.id().to_string(),
                model: request.model.clone(),
                effort: options.effort.clone(),
                use_worktree: request.use_worktree.unwrap_or(false),
            },
            request.parent_id.as_deref(),
        )?;
        if let Some(mode) = options.permission_mode.as_deref() {
            agent = state
                .mutate_agent(&agent.id, |live| {
                    live.approval_mode = Some(mode.to_string());
                })?
                .unwrap_or(agent);
        }

        let cwd = request
            .cwd
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(&agent.worktree_dir));
        if !cwd.is_dir() {
            let _ = mark_agent_failed(state, &agent.id);
            return Err(format!(
                "fx working directory {} does not exist",
                cwd.display()
            ));
        }

        let trimmed_prompt = request.prompt.trim();
        let has_initial_prompt = !trimmed_prompt.is_empty();
        let prompt_opt = has_initial_prompt.then_some(trimmed_prompt);
        let args = if let Some(session_id) = effective_session_id.as_deref() {
            let (resume_args, _) = build_fx_resume_args(
                request.model.as_deref(),
                options.effort.as_deref(),
                options.permission_mode.as_deref(),
                Some(session_id),
                prompt_opt,
            );
            resume_args
        } else {
            build_fx_args(
                request.model.as_deref(),
                options.effort.as_deref(),
                options.permission_mode.as_deref(),
                prompt_opt,
            )
        };

        let mut initial_transcript_path = None;
        if let Some(session_id) = effective_session_id.as_deref() {
            let transcript_path = fx_home()
                .ok()
                .and_then(|home| transcript_path_for_session(&home, session_id))
                .filter(|path| transcript_candidate_is_safe(path))
                .map(|path| path.display().to_string());
            let _ = state.mutate_agent(&agent.id, |live| {
                live.session_id = Some(session_id.to_string());
                if request.fork_session {
                    live.fork_point = resume_session_id.clone();
                    live.root_session_id = resume_session_id.clone();
                }
                if let Some(path) = transcript_path.clone() {
                    live.transcript_path = Some(path);
                }
            });
            initial_transcript_path = transcript_path;
        }

        let pane_id = state.next_id("pane");
        let envs = fx_pane_envs(state, &pane_id, &agent.id)?;
        attach_fx_agent_pane(state, &agent.id, pane_id.clone(), has_initial_prompt)?;

        let spawn_result = plan_to_spec(
            state,
            PaneMeta {
                pane_id: Some(pane_id.clone()),
                agent_id: Some(agent.id.clone()),
                group_id: agent.group_id.clone(),
                kind: PaneKind::Agent,
                title: self.display_name().to_string(),
                last_osc_title: None,
                initial_size: request.initial_size,
                recovered: false,
            },
            CommandPlan {
                program: binary,
                args,
                cwd,
                envs,
                support_files: Vec::new(),
                support_file_fallback: None,
            },
        )
        .and_then(|spec| spawn_pty(state, spec));

        match spawn_result {
            Ok(pane) => {
                if let Some(path) = initial_transcript_path {
                    start_transcript_tail(
                        state.clone(),
                        agent.id.clone(),
                        path,
                        self.id().to_string(),
                    );
                }
                Ok(pane)
            }
            Err(err) => {
                state.revoke_pane_herdr_token(&pane_id);
                state.clear_fx_agent_runtime_state(&agent.id);
                let _ = mark_agent_spawn_failed(state, &agent.id, &pane_id);
                Err(err)
            }
        }
    }

    fn respawn_pane(
        &self,
        state: &AppState,
        pane: &PaneInfo,
        agent: &AgentInfo,
    ) -> Result<PaneInfo, String> {
        ensure_local_group(state, Some(&agent.group_id))?;
        let binary = self.ensure_binary()?;
        let cwd = recoverable_dir(&agent.worktree_dir).ok_or_else(|| {
            format!(
                "agent worktree {} no longer exists; relaunch manually",
                agent.worktree_dir
            )
        })?;
        let (args, resumed) = build_fx_resume_args(
            agent.model.as_deref(),
            agent.effort.as_deref(),
            agent.approval_mode.as_deref(),
            agent.session_id.as_deref(),
            None,
        );
        let envs = fx_pane_envs(state, &pane.id, &agent.id)?;
        state.clear_fx_agent_runtime_state(&agent.id);
        let prev_pane_id = agent.pane_id.clone();
        let prev_status = agent.status;

        // Bind pane_id and status before spawn so immediate Herdr RPCs from the
        // respawned process match `state.agent_by_pane(&pane.id)` and are not
        // clobbered by a post-spawn Idle overwrite.
        let _ = state.mutate_agent(&agent.id, |live| {
            live.pane_id = Some(pane.id.clone());
            live.status = AgentStatus::Idle;
        })?;

        let spawn_result = plan_to_spec(
            state,
            PaneMeta {
                pane_id: Some(pane.id.clone()),
                agent_id: Some(agent.id.clone()),
                group_id: agent.group_id.clone(),
                kind: PaneKind::Agent,
                title: pane.title.clone(),
                last_osc_title: pane.last_osc_title.clone(),
                initial_size: Some(InitialPaneSize {
                    cols: pane.cols,
                    rows: pane.rows,
                }),
                recovered: true,
            },
            CommandPlan {
                program: binary,
                args,
                cwd,
                envs,
                support_files: Vec::new(),
                support_file_fallback: None,
            },
        )
        .and_then(|spec| spawn_pty(state, spec));

        let info = match spawn_result {
            Ok(info) => info,
            Err(err) => {
                state.revoke_pane_herdr_token(&pane.id);
                let _ = state.mutate_agent(&agent.id, |live| {
                    live.pane_id = prev_pane_id;
                    live.status = prev_status;
                });
                return Err(err);
            }
        };

        let restored = state.agent(&agent.id)?.unwrap_or_else(|| agent.clone());
        if let Some(tp) = restored.transcript_path.clone() {
            start_transcript_tail(
                state.clone(),
                restored.id.clone(),
                tp,
                self.id().to_string(),
            );
        }

        state.emit(QmuxEvent::new(
            "agent.restored",
            Some(pane.id.clone()),
            Some(restored.id.clone()),
            json!({ "resumed": resumed, "agent": restored }),
        ));

        Ok(info)
    }

    pub fn fork_pane(
        &self,
        state: &AppState,
        source: &AgentInfo,
        use_worktree: bool,
        prompt: Option<&str>,
    ) -> Result<(PaneInfo, AgentInfo), String> {
        ensure_local_group(state, Some(&source.group_id))?;
        let binary = self.ensure_binary()?;
        let session_id = source
            .session_id
            .as_deref()
            .and_then(valid_fx_session_id)
            .ok_or_else(|| {
                "this fx session isn't ready to fork yet (no session id); send a turn first"
                    .to_string()
            })?
            .to_string();
        let fork_id = self.fork_fx_session(&session_id)?;

        let mut agent = prepare_agent_workspace_with_parent(
            state,
            PrepareAgentWorkspaceRequest {
                group_id: Some(source.group_id.clone()),
                base_repo: if use_worktree {
                    None
                } else {
                    Some(source.worktree_dir.clone())
                },
                base_ref: Some("HEAD".to_string()),
                adapter: self.id().to_string(),
                model: source.model.clone(),
                effort: source.effort.clone(),
                use_worktree,
            },
            Some(&source.id),
        )?;
        agent.approval_mode = source.approval_mode.clone();
        agent.session_id = Some(fork_id.clone());
        agent.fork_point = Some(session_id.clone());
        agent.root_session_id = source
            .root_session_id
            .clone()
            .or_else(|| Some(session_id.clone()));
        agent.transcript_path = fx_home()
            .ok()
            .and_then(|home| transcript_path_for_session(&home, &fork_id))
            .filter(|path| transcript_candidate_is_safe(path))
            .map(|path| path.display().to_string());
        agent.status = AgentStatus::Idle;
        state.update_agent(agent.clone())?;

        let cwd = match recoverable_dir(&agent.worktree_dir) {
            Some(cwd) => cwd,
            None => {
                let _ = mark_agent_failed(state, &agent.id);
                return Err(format!(
                    "fork working directory {} does not exist",
                    agent.worktree_dir
                ));
            }
        };
        let prompt_trimmed = prompt.map(str::trim).unwrap_or_default();
        let has_initial_prompt = !prompt_trimmed.is_empty();
        let (args, _) = build_fx_resume_args(
            agent.model.as_deref(),
            agent.effort.as_deref(),
            agent.approval_mode.as_deref(),
            Some(&fork_id),
            has_initial_prompt.then_some(prompt_trimmed),
        );

        let pane_id = state.next_id("pane");
        let envs = fx_pane_envs(state, &pane_id, &agent.id)?;
        let attached = attach_fx_agent_pane(state, &agent.id, pane_id.clone(), has_initial_prompt)?;

        let spawn_result = plan_to_spec(
            state,
            PaneMeta {
                pane_id: Some(pane_id.clone()),
                agent_id: Some(agent.id.clone()),
                group_id: agent.group_id.clone(),
                kind: PaneKind::Agent,
                title: self.display_name().to_string(),
                last_osc_title: None,
                initial_size: None,
                recovered: false,
            },
            CommandPlan {
                program: binary,
                args,
                cwd,
                envs,
                support_files: Vec::new(),
                support_file_fallback: None,
            },
        )
        .and_then(|spec| spawn_pty(state, spec));

        match spawn_result {
            Ok(pane) => {
                if let Some(tp) = attached.transcript_path.clone() {
                    start_transcript_tail(
                        state.clone(),
                        attached.id.clone(),
                        tp,
                        self.id().to_string(),
                    );
                }
                Ok((pane, attached))
            }
            Err(err) => {
                state.revoke_pane_herdr_token(&pane_id);
                state.clear_fx_agent_runtime_state(&agent.id);
                let _ = mark_agent_spawn_failed(state, &agent.id, &pane_id);
                Err(err)
            }
        }
    }

    fn prepare_shell_launch_inner(
        &self,
        state: &AppState,
        request: PrepareShellAgentLaunchRequest,
    ) -> Result<PreparedShellAgentLaunch, String> {
        let binary = self.ensure_binary()?;
        let cwd = PathBuf::from(&request.cwd);
        if !cwd.is_dir() {
            return Err(format!(
                "fx working directory {} does not exist",
                cwd.display()
            ));
        }
        let cwd_str = cwd.display().to_string();
        let pane_group_id = state
            .pane_group_id(&request.pane_id)?
            .ok_or_else(|| format!("pane {} was not found", request.pane_id))?;
        ensure_local_group(state, Some(&pane_group_id))?;

        let resume_session_id = fx_resume_session_id(&request.args);
        let shell_model = shell_cli_model(&request.args);
        let shell_effort = fx_shell_effort(&request.args);
        let shell_permission_mode = fx_shell_permission_mode(&request.args);
        let prepared = prepared_shell_agent(
            state,
            self.id(),
            request.prepared_agent_id.as_deref(),
            &request.pane_id,
            &pane_group_id,
            &cwd_str,
        )?;
        let agent = match prepared {
            Some(agent) => agent,
            None => match reusable_session_agent(
                state,
                self.id(),
                resume_session_id.as_deref(),
                &cwd_str,
            )? {
                Some(existing) => existing,
                None => prepare_agent_workspace(
                    state,
                    PrepareAgentWorkspaceRequest {
                        group_id: Some(pane_group_id),
                        base_repo: Some(cwd_str.clone()),
                        base_ref: Some("HEAD".to_string()),
                        adapter: self.id().to_string(),
                        model: shell_model,
                        effort: shell_effort.clone(),
                        use_worktree: false,
                    },
                )?,
            },
        };
        let agent = record_shell_session_lineage(
            state,
            agent,
            self.id(),
            None,
            resume_session_id.as_deref(),
            &cwd_str,
        )?;
        let agent = apply_shell_cli_model(state, agent, &request.args)?;
        let agent = if shell_effort.is_some() || shell_permission_mode.is_some() {
            state
                .mutate_agent(&agent.id, |live| {
                    if let Some(effort) = shell_effort.clone() {
                        live.effort = Some(effort);
                    }
                    if let Some(mode) = shell_permission_mode.clone() {
                        live.approval_mode = Some(mode);
                    }
                })?
                .unwrap_or(agent)
        } else {
            agent
        };

        let has_initial_prompt = fx_args_contain_prompt(&request.args);
        let envs = fx_pane_envs(state, &request.pane_id, &agent.id)?;
        let mut agent = attach_fx_agent_pane(
            state,
            &agent.id,
            request.pane_id.clone(),
            has_initial_prompt,
        )?;
        if let Some(session_id) = resume_session_id.as_deref()
            && let Some(tp) = fx_home()
                .ok()
                .and_then(|home| transcript_path_for_session(&home, session_id))
                .filter(|path| transcript_candidate_is_safe(path) && path.is_file())
                .map(|path| path.display().to_string())
        {
            agent = state
                .mutate_agent(&agent.id, |live| {
                    live.transcript_path = Some(tp.clone());
                })?
                .unwrap_or(agent);
            start_transcript_tail(state.clone(), agent.id.clone(), tp, self.id().to_string());
        }

        state.emit(QmuxEvent::new(
            "agent.spawned",
            Some(request.pane_id),
            Some(agent.id.clone()),
            json!({ "agent": agent, "source": "shell" }),
        ));

        Ok(PreparedShellAgentLaunch {
            binary,
            cwd: cwd_str,
            args: request.args,
            envs: envs
                .into_iter()
                .map(|(key, value)| LaunchEnv { key, value })
                .collect(),
            supervised: true,
        })
    }

    fn ingest_fx_notification(
        &self,
        state: &AppState,
        notification: AdapterNotification,
    ) -> Result<AdapterNotificationOutcome, String> {
        let pane_id = notification.pane_id.clone();
        let current = if let Some(agent_id) = notification.agent_id.as_deref() {
            state.agent(agent_id)?
        } else if let Some(pane_id) = pane_id.as_deref() {
            state.agent_by_pane(pane_id)?
        } else {
            None
        };
        let Some(current) = current else {
            return Ok(AdapterNotificationOutcome::Event(QmuxEvent::new(
                format!("agent.hook.{}", notification.event),
                pane_id,
                notification.agent_id,
                json!({ "hookEvent": notification.event, "payload": notification.payload }),
            )));
        };

        let hook_event = notification.event.clone();
        let mut send_tracking = None;
        let mut resolved_prompt = None;

        let event_type = match hook_event.as_str() {
            "SessionStart" => {
                let reported_session = super::string_field(&notification.payload, "session_id")
                    .and_then(|id| valid_fx_session_id(&id).map(ToString::to_string))
                    .filter(|id| current.fork_point.as_deref() != Some(id.as_str()));
                let mut needs_tail = None;
                let mut switched_to_empty = None;
                if let Some(session_id) = reported_session {
                    let transcript_path = fx_home()
                        .ok()
                        .and_then(|home| transcript_path_for_session(&home, &session_id))
                        .filter(|path| transcript_candidate_is_safe(path))
                        .map(|path| path.display().to_string());
                    let prev_path = current.transcript_path.clone();
                    let _ = state.mutate_agent(&current.id, |live| {
                        live.session_id = Some(session_id.clone());
                        if let Some(path) = transcript_path.clone() {
                            live.transcript_path = Some(path);
                        }
                    })?;
                    if let Some(path) = transcript_path
                        && prev_path.as_deref() != Some(path.as_str())
                    {
                        if prev_path.is_some() && !Path::new(&path).exists() {
                            switched_to_empty = Some(path.clone());
                        }
                        needs_tail = Some(path);
                    }
                }
                if let Some(path) = switched_to_empty
                    && state
                        .replace_turns_for_transcript(&current.id, &path, Vec::new())
                        .unwrap_or(false)
                {
                    state.emit(QmuxEvent::new(
                        "turn.updated",
                        None,
                        Some(current.id.clone()),
                        json!({ "reset": true, "turns": [] }),
                    ));
                }
                if let Some(path) = needs_tail {
                    start_transcript_tail(
                        state.clone(),
                        current.id.clone(),
                        path,
                        self.id().to_string(),
                    );
                }
                "agent.session_start"
            }
            "HerdrState" => {
                let reported_state = super::string_field(&notification.payload, "state")
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                let custom_status = super::string_field(&notification.payload, "custom_status")
                    .map(|s| s.to_ascii_lowercase());

                match reported_state.as_str() {
                    "working" => {
                        let awaiting_initial_prompt =
                            state.consume_fx_awaiting_first_working(&current.id);
                        let resuming_from_dialog = state.take_fx_blocked_on_dialog(&current.id);
                        let starting_new_turn = !resuming_from_dialog
                            && matches!(
                                current.status,
                                AgentStatus::Starting
                                    | AgentStatus::Idle
                                    | AgentStatus::Done
                                    | AgentStatus::AwaitingInput
                            );
                        let has_outstanding_turn_send = state.agent_has_outstanding_send_source(
                            &current.id,
                            AgentSendSource::QueuedTurn,
                        )? || state
                            .agent_has_outstanding_send_source(
                                &current.id,
                                AgentSendSource::DirectSend,
                            )?;
                        state.set_agent_status(&current.id, AgentStatus::Running)?;
                        if awaiting_initial_prompt || starting_new_turn || has_outstanding_turn_send
                        {
                            let latest_prompt = current.transcript_path.as_deref().and_then(|tp| {
                                let (seq, text) = latest_fx_user_prompt(tp)?;
                                state
                                    .advance_fx_last_prompt_seq(&current.id, tp, seq)
                                    .then_some(text)
                            });
                            send_tracking = Some(state.match_agent_prompt_submit(
                                &current.id,
                                latest_prompt.as_deref(),
                            )?);
                            // Herdr's `working` report carries no prompt text, and `log.jsonl`
                            // may not yet have flushed the user line. Always clear `QueuedTurn`
                            // and `DirectSend` sends once `fx` reports working so `submit_watch`
                            // stands down and `advance_after_idle` never wedges on a stale send.
                            let _ = state.clear_agent_outstanding_sends_by(&current.id, |send| {
                                matches!(
                                    send.source,
                                    AgentSendSource::QueuedTurn | AgentSendSource::DirectSend
                                )
                            });
                            resolved_prompt = latest_prompt;
                            "agent.prompt_submitted"
                        } else {
                            "agent.running"
                        }
                    }
                    "blocked" => {
                        state.clear_fx_initial_prompt_pending(&current.id);
                        if custom_status.as_deref() == Some("permission") {
                            state.set_fx_blocked_on_dialog(&current.id, false);
                            state.set_agent_status(&current.id, AgentStatus::AwaitingPermission)?;
                            "agent.awaiting_permission"
                        } else {
                            state.set_fx_blocked_on_dialog(&current.id, true);
                            state.set_agent_status(&current.id, AgentStatus::AwaitingInput)?;
                            "agent.awaiting_input"
                        }
                    }
                    "idle" => {
                        if state.consume_fx_startup_idle_suppression(&current.id) {
                            // `fx`'s `configure()` emits one initial `idle` at startup before
                            // the initial prompt starts working. Keep `Running` through that
                            // single startup report while preserving `awaiting_first_working`.
                            "agent.running"
                        } else {
                            state.set_fx_blocked_on_dialog(&current.id, false);
                            if current.status == AgentStatus::Starting {
                                // Transition to Idle first (never Done) so a blocked or
                                // paused queue on promptless startup does not prematurely
                                // mark a never-run agent Done or release dependent waiters.
                                state.set_agent_status(&current.id, AgentStatus::Idle)?;
                                if !state.agent_queued_turns(&current.id)?.is_empty() {
                                    match crate::turn_queue::drain_agent_turn_queue_when_ready(
                                        state,
                                        &current.id,
                                    ) {
                                        Ok(true) => "agent.running",
                                        Ok(false) => "agent.idle",
                                        Err(err) => {
                                            state.emit(QmuxEvent::new(
                                                "agent.queue_error",
                                                pane_id.clone(),
                                                Some(current.id.clone()),
                                                json!({ "error": err }),
                                            ));
                                            "agent.idle"
                                        }
                                    }
                                } else {
                                    "agent.idle"
                                }
                            } else if matches!(
                                current.status,
                                AgentStatus::Running
                                    | AgentStatus::AwaitingPermission
                                    | AgentStatus::AwaitingInput
                            ) {
                                match advance_after_idle(state, &current.id) {
                                    Ok(IdleResolution::Drained) => "agent.running",
                                    Ok(IdleResolution::Paused | IdleResolution::Idle) => {
                                        "agent.done"
                                    }
                                    Err(err) => {
                                        state.emit(QmuxEvent::new(
                                            "agent.queue_error",
                                            pane_id.clone(),
                                            Some(current.id.clone()),
                                            json!({ "error": err }),
                                        ));
                                        "agent.done"
                                    }
                                }
                            } else {
                                "agent.idle"
                            }
                        }
                    }
                    _ => return Err(format!("unsupported fx herdr state '{reported_state}'")),
                }
            }
            "SessionEnd" => {
                state.clear_fx_initial_prompt_pending(&current.id);
                state.set_fx_blocked_on_dialog(&current.id, false);
                if matches!(
                    current.status,
                    AgentStatus::Starting
                        | AgentStatus::Running
                        | AgentStatus::AwaitingPermission
                        | AgentStatus::AwaitingInput
                ) {
                    let _ = advance_after_failure(state, &current.id);
                }
                "agent.session_end"
            }
            other => {
                return Ok(AdapterNotificationOutcome::Event(QmuxEvent::new(
                    format!("agent.hook.{other}"),
                    pane_id,
                    Some(current.id),
                    json!({ "hookEvent": hook_event, "payload": notification.payload }),
                )));
            }
        };

        let latest_agent = state.agent(&current.id)?;
        let mut event_payload = json!({
            "hookEvent": hook_event,
            "agent": latest_agent,
            "payload": notification.payload,
        });
        if let (Some(prompt), Value::Object(map)) = (resolved_prompt, &mut event_payload) {
            map.insert("prompt".to_string(), Value::String(prompt));
        }
        if let (Some(tracking), Value::Object(map)) = (send_tracking, &mut event_payload) {
            map.insert(
                "sendTracking".to_string(),
                serde_json::to_value(tracking)
                    .map_err(|err| format!("failed to encode send tracking: {err}"))?,
            );
        }

        Ok(AdapterNotificationOutcome::Event(QmuxEvent::new(
            event_type,
            pane_id,
            Some(current.id),
            event_payload,
        )))
    }
}

impl AgentAdapter for FxAdapter {
    fn id(&self) -> &'static str {
        "fx"
    }

    fn display_name(&self) -> &'static str {
        "fx"
    }

    fn configured_binary(&self) -> &str {
        &self.binary
    }

    fn launch(&self, state: &AppState, request: SpawnAgentRequest) -> Result<PaneInfo, String> {
        self.spawn_pane(state, request)
    }

    fn resume(
        &self,
        state: &AppState,
        pane: &PaneInfo,
        agent: &AgentInfo,
    ) -> Result<PaneInfo, String> {
        self.respawn_pane(state, pane, agent)
    }

    fn prepare_shell_passthrough(
        &self,
        request: &PrepareShellAgentLaunchRequest,
    ) -> Result<Option<PreparedShellAgentLaunch>, String> {
        match fx_shell_disposition(&request.args) {
            FxShellDisposition::Supervised => Ok(None),
            FxShellDisposition::Passthrough => {
                let binary = self.ensure_binary()?;
                let cwd = PathBuf::from(&request.cwd);
                if !cwd.is_dir() {
                    return Err(format!(
                        "fx working directory {} does not exist",
                        cwd.display()
                    ));
                }
                Ok(Some(PreparedShellAgentLaunch {
                    binary,
                    cwd: request.cwd.clone(),
                    args: request.args.clone(),
                    envs: Vec::new(),
                    supervised: false,
                }))
            }
        }
    }

    fn prepare_shell_launch(
        &self,
        state: &AppState,
        request: PrepareShellAgentLaunchRequest,
    ) -> Result<PreparedShellAgentLaunch, String> {
        self.prepare_shell_launch_inner(state, request)
    }

    fn shell_commands(&self) -> Vec<ShellCommandIntegration> {
        vec![ShellCommandIntegration {
            command_name: "fx",
            adapter_id: self.id(),
        }]
    }

    fn shell_resume_command(&self, session_id: &str) -> Option<String> {
        let session_id = valid_fx_session_id(session_id)?;
        Some(format!("fx --resume={}", shell_quote_arg(session_id)))
    }

    fn ingest_notification(
        &self,
        state: &AppState,
        notification: AdapterNotification,
    ) -> Result<AdapterNotificationOutcome, String> {
        self.ingest_fx_notification(state, notification)
    }

    fn parse_transcript_line(
        &self,
        agent_id: &str,
        source_index: usize,
        line: &str,
    ) -> Option<Turn> {
        parse_fx_transcript_line(agent_id, source_index, line)
    }

    fn transcript_line_model(&self, line: &str) -> Option<String> {
        model_from_fx_transcript_line(line)
    }

    fn transcript_workspace_observation(&self, line: &str) -> Option<WorkspaceObservation> {
        workspace_observation_from_fx_transcript_line(line)
    }

    fn supports_fork(&self) -> bool {
        true
    }

    fn shell_fork_args(
        &self,
        source: &AgentInfo,
        cwd: &Path,
        prompt: Option<&str>,
    ) -> Result<Vec<String>, String> {
        FxAdapter::shell_fork_args(self, source, cwd, prompt)
    }

    fn fork_pane(
        &self,
        state: &AppState,
        source: &AgentInfo,
        use_worktree: bool,
        prompt: Option<&str>,
    ) -> Result<(PaneInfo, AgentInfo), String> {
        FxAdapter::fork_pane(self, state, source, use_worktree, prompt)
    }

    fn composer_policy(&self) -> ComposerPolicy {
        ComposerPolicy {
            ready_statuses: vec![
                AgentStatus::AwaitingInput,
                AgentStatus::Done,
                AgentStatus::Idle,
            ],
            queue_statuses: vec![
                AgentStatus::Starting,
                AgentStatus::Running,
                AgentStatus::AwaitingPermission,
            ],
            steer_statuses: vec![AgentStatus::Starting, AgentStatus::Running],
        }
    }
}

fn parse_fx_fork_output(stdout: &str) -> Option<FxSessionForkOutput> {
    if let Ok(parsed) = serde_json::from_str::<FxSessionForkOutput>(stdout) {
        return Some(parsed);
    }
    stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<FxSessionForkOutput>(line.trim()).ok())
}

fn latest_fx_user_prompt(transcript_path: &str) -> Option<(u64, String)> {
    let mut file = open_regular_file_nofollow(Path::new(transcript_path))?;
    let len = file.metadata().ok()?.len();
    let start = len.saturating_sub(FX_LATEST_PROMPT_TAIL_BYTES);
    file.seek(SeekFrom::Start(start)).ok()?;
    let mut reader = BufReader::new(file);
    if start > 0 {
        // Discard a possibly partial first line when seeking into the tail.
        let mut discard = String::new();
        let _ = reader.read_line(&mut discard);
    }
    let mut latest = None;
    for line in reader.lines().map_while(Result::ok) {
        let Ok(value) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        let Some(seq) = value.get("seq").and_then(Value::as_u64) else {
            continue;
        };
        let kind = value.get("kind").and_then(Value::as_str);
        match kind {
            Some("item") => {
                let item_type = value.get("type").and_then(Value::as_str);
                if matches!(item_type, Some("user" | "steering"))
                    && let Some(text) = value
                        .get("data")
                        .and_then(|d| d.get("text"))
                        .and_then(Value::as_str)
                        .map(str::trim)
                        .filter(|t| !t.is_empty())
                {
                    latest = Some((seq, text.to_string()));
                }
            }
            Some("input_accepted") => {
                if let Some(text) = value
                    .get("text")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                {
                    latest = Some((seq, text.to_string()));
                }
            }
            _ => {}
        }
    }
    latest
}

pub(crate) fn parse_fx_transcript_line(
    agent_id: &str,
    source_index: usize,
    line: &str,
) -> Option<Turn> {
    let value = serde_json::from_str::<Value>(line).ok()?;
    if value.get("kind").and_then(Value::as_str) != Some("item") {
        return None;
    }
    let item_type = value.get("type").and_then(Value::as_str)?;
    let data = value.get("data")?;
    let timestamp = value.get("ts").and_then(Value::as_i64);
    let native_id = value
        .get("seq")
        .and_then(Value::as_u64)
        .map(|s| s.to_string());

    let (role, blocks) = match item_type {
        "user" | "steering" => {
            let text = data
                .get("text")
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_string();
            let image_count = data
                .get("images")
                .and_then(Value::as_array)
                .map_or(0, Vec::len);
            let mut blocks = Vec::new();
            if !text.trim().is_empty() {
                blocks.push(TurnBlock::Text { text });
            } else if image_count > 0 {
                let label = if image_count == 1 {
                    "[1 image attached]".to_string()
                } else {
                    format!("[{image_count} images attached]")
                };
                blocks.push(TurnBlock::Text { text: label });
            }
            ("user", blocks)
        }
        "assistant" => {
            let mut blocks = extract_fx_thinking_blocks(data);
            if let Some(text) = data
                .get("text")
                .and_then(Value::as_str)
                .filter(|text| !text.is_empty())
            {
                blocks.push(TurnBlock::Text {
                    text: text.to_string(),
                });
            }
            ("assistant", blocks)
        }
        "tool_call" => {
            let call_id = super::string_field(data, "call_id");
            let name = super::string_field(data, "tool_name").unwrap_or_else(|| "tool".to_string());
            let input = data
                .get("arguments_json")
                .and_then(Value::as_str)
                .map(|raw| {
                    serde_json::from_str::<Value>(raw)
                        .unwrap_or_else(|_| Value::String(raw.to_string()))
                })
                .unwrap_or(Value::Null);
            (
                "assistant",
                vec![TurnBlock::ToolUse {
                    id: call_id,
                    name,
                    input,
                }],
            )
        }
        "tool_result" => {
            let tool_use_id = super::string_field(data, "call_id");
            let status = data
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("success");
            let is_error = status != "success";
            let content_text = data
                .get("preview")
                .and_then(Value::as_str)
                .filter(|preview| !preview.is_empty())
                .map(ToString::to_string)
                .or_else(|| {
                    data.get("permission_feedback")
                        .and_then(Value::as_array)
                        .map(|items| {
                            items
                                .iter()
                                .filter_map(Value::as_str)
                                .collect::<Vec<_>>()
                                .join("\n")
                        })
                        .filter(|s| !s.trim().is_empty())
                })
                .unwrap_or_else(|| status.to_string());
            (
                "tool",
                vec![TurnBlock::ToolResult {
                    tool_use_id,
                    content: Value::String(content_text),
                    is_error,
                }],
            )
        }
        // Skip provisional streaming records (`assistant_running`, `tool_running`) and
        // internal metadata (`toolbox_menu`, `recovery`, `runtime_context`, `model_call`,
        // `turn_end`, `context_note`, etc.).
        _ => return None,
    };

    if blocks.is_empty() {
        return None;
    }

    Some(Turn {
        id: format!("{agent_id}-{source_index}"),
        agent_id: agent_id.to_string(),
        session_id: None,
        role: role.to_string(),
        blocks,
        source_index,
        timestamp,
        status: None,
        status_reason: None,
        context_status: None,
        native_id,
        parent_native_id: None,
        native_message_id: None,
    })
}

fn extract_fx_thinking_blocks(data: &Value) -> Vec<TurnBlock> {
    let Some(parts_json) = data
        .get("provider_replay")
        .and_then(|replay| replay.get("parts_json"))
        .and_then(Value::as_str)
    else {
        return Vec::new();
    };
    let Ok(Value::Array(parts)) = serde_json::from_str::<Value>(parts_json) else {
        return Vec::new();
    };
    let mut blocks = Vec::new();
    for part in parts {
        let part_type = part.get("type").and_then(Value::as_str);
        if !matches!(part_type, Some("thought" | "thinking" | "reasoning")) {
            continue;
        }
        let text = ["summary", "thinking", "text", "thought", "reasoning"]
            .into_iter()
            .find_map(|key| part.get(key).and_then(Value::as_str))
            .map(str::trim)
            .filter(|s| !s.is_empty());
        if let Some(thinking) = text {
            blocks.push(TurnBlock::Raw {
                value: json!({
                    "type": "thinking",
                    "thinking": thinking,
                }),
            });
        }
    }
    blocks
}

pub(crate) fn model_from_fx_transcript_line(line: &str) -> Option<String> {
    let value = serde_json::from_str::<Value>(line).ok()?;
    match value.get("kind").and_then(Value::as_str)? {
        "set" if value.get("key").and_then(Value::as_str) == Some("prefs") => value
            .get("value")
            .and_then(|prefs| super::string_field(prefs, "model")),
        "item" if value.get("type").and_then(Value::as_str) == Some("model_call") => value
            .get("data")
            .and_then(|data| super::string_field(data, "model")),
        _ => None,
    }
}

fn workspace_observation_from_fx_transcript_line(line: &str) -> Option<WorkspaceObservation> {
    let value = serde_json::from_str::<Value>(line).ok()?;
    let observed_at_millis = value.get("ts").and_then(Value::as_u64).map(u128::from);
    match value.get("kind").and_then(Value::as_str)? {
        "session_created" => {
            // `fx session fork` copies the source workspace path into line 1 of
            // the fork's `log.jsonl`; skip `session_created` when `forked_from`
            // is present so a worktree fork keeps its new launch worktree.
            if value.get("forked_from").is_some_and(|v| !v.is_null()) {
                return None;
            }
            let cwd = super::string_field(&value, "workspace")?;
            let session_id = super::string_field(&value, "id");
            Some(WorkspaceObservation {
                cwd,
                source: ActiveWorkspaceSource::Fx,
                session_id,
                observed_at_millis,
            })
        }
        "set" if value.get("key").and_then(Value::as_str) == Some("workspace") => {
            let cwd = value
                .get("value")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())?
                .to_string();
            Some(WorkspaceObservation {
                cwd,
                source: ActiveWorkspaceSource::Fx,
                session_id: None,
                observed_at_millis,
            })
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{AdapterConfigs, FxAdapterConfig};
    use crate::workspace::AgentInfo;

    fn test_state() -> AppState {
        let dir = std::env::temp_dir().join(format!(
            "qmux-fx-adapter-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_nanos()
        ));
        let _ = fs::create_dir_all(&dir);
        AppState::new(QmuxConfig {
            remotes: Default::default(),
            workspace_root: dir.clone(),
            socket_path: dir.join("qmux.sock"),
            adapters: AdapterConfigs {
                fx: FxAdapterConfig {
                    binary: Some("fx".to_string()),
                },
                ..Default::default()
            },
            legacy_claude_binary: None,
            claude_plugin_dir: PathBuf::new(),
            opencode_plugin_dir: PathBuf::new(),
            pi_extension_dir: PathBuf::new(),
            cursor_plugin_dir: PathBuf::new(),
        })
    }

    fn seed_fx_agent(state: &AppState, status: AgentStatus) -> (String, String) {
        let pane_id = state.next_id("pane");
        let agent_id = state.next_id("agent");
        let group_id = state.next_id("group");
        state
            .insert_agent(AgentInfo {
                id: agent_id.clone(),
                group_id,
                adapter: "fx".to_string(),
                worktree_dir: state.config().workspace_root.display().to_string(),
                branch: None,
                active_workspace: None,
                pane_id: Some(pane_id.clone()),
                orphaned_queue_pane_id: None,
                session_id: None,
                transcript_path: None,
                status,
                model: None,
                effort: None,
                approval_mode: None,
                parent_id: None,
                fork_point: None,
                root_session_id: None,
                thread_id: None,
                branch_id: None,
                native_leaf_id: None,
                created_at: 1,
                paused: false,
            })
            .unwrap();
        (pane_id, agent_id)
    }

    #[test]
    fn valid_fx_session_id_blocks_flag_injection_and_reserved_selectors() {
        assert_eq!(valid_fx_session_id("9oeLHZzk_fs5"), Some("9oeLHZzk_fs5"));
        assert_eq!(
            valid_fx_session_id("_leading_under"),
            Some("_leading_under")
        );
        assert_eq!(valid_fx_session_id("YvfKN-MPlyCy"), Some("YvfKN-MPlyCy"));
        assert_eq!(valid_fx_session_id("--yolo"), None);
        assert_eq!(valid_fx_session_id("--full-access"), None);
        assert_eq!(valid_fx_session_id("-r"), None);
        assert_eq!(valid_fx_session_id("last"), None);
        assert_eq!(valid_fx_session_id("current"), None);
        assert_eq!(valid_fx_session_id("../escape"), None);
        assert_eq!(valid_fx_session_id(""), None);
    }

    #[test]
    fn build_fx_args_guards_prompt_with_double_dash() {
        let args = build_fx_args(
            Some("gemini-4-neon"),
            Some("high"),
            Some("auto"),
            Some("status"),
        );
        assert_eq!(
            args,
            vec![
                "--model",
                "gemini-4-neon",
                "--effort",
                "high",
                "--permission-mode",
                "auto",
                "--",
                "status",
            ]
        );
    }

    #[test]
    fn build_fx_resume_args_uses_equals_form_for_session_id() {
        let (args, resumed) = build_fx_resume_args(
            Some("gemini-4-neon"),
            Some("high"),
            Some("ask"),
            Some("9oeLHZzk_fs5"),
            Some("continue"),
        );
        assert!(resumed);
        assert_eq!(
            args,
            vec![
                "--resume=9oeLHZzk_fs5",
                "--model",
                "gemini-4-neon",
                "--effort",
                "high",
                "--permission-mode",
                "ask",
                "--",
                "continue",
            ]
        );
    }

    #[test]
    fn shell_disposition_classifies_utilities_vs_interactive_runs() {
        let s = |items: &[&str]| items.iter().map(|i| i.to_string()).collect::<Vec<_>>();
        assert_eq!(
            fx_shell_disposition(&s(&[])),
            FxShellDisposition::Supervised
        );
        assert_eq!(
            fx_shell_disposition(&s(&["--", "help"])),
            FxShellDisposition::Supervised
        );
        assert_eq!(
            fx_shell_disposition(&s(&["--", "--help"])),
            FxShellDisposition::Supervised
        );
        assert_eq!(
            fx_shell_disposition(&s(&["-r", "9oeLHZzk_fs5"])),
            FxShellDisposition::Supervised
        );
        assert_eq!(
            fx_shell_disposition(&s(&["-c"])),
            FxShellDisposition::Supervised
        );
        assert_eq!(
            fx_shell_disposition(&s(&["session", "resume", "last"])),
            FxShellDisposition::Supervised
        );
        assert_eq!(
            fx_shell_disposition(&s(&["session", "resume", "--help"])),
            FxShellDisposition::Passthrough
        );
        assert_eq!(
            fx_shell_disposition(&s(&["session", "fork", "last"])),
            FxShellDisposition::Passthrough
        );
        assert_eq!(
            fx_shell_disposition(&s(&["ask", "hello"])),
            FxShellDisposition::Passthrough
        );
        assert_eq!(
            fx_shell_disposition(&s(&["sessions", "--live"])),
            FxShellDisposition::Passthrough
        );
        assert_eq!(
            fx_shell_disposition(&s(&["status", "--json"])),
            FxShellDisposition::Passthrough
        );
        assert_eq!(
            fx_shell_disposition(&s(&["--version"])),
            FxShellDisposition::Passthrough
        );
        assert_eq!(
            fx_shell_disposition(&s(&["--model", "foo", "--help"])),
            FxShellDisposition::Passthrough
        );
    }

    #[test]
    fn resume_session_id_and_prompt_detection_handle_cli_forms() {
        let s = |items: &[&str]| items.iter().map(|i| i.to_string()).collect::<Vec<_>>();
        assert_eq!(
            fx_resume_session_id(&s(&["--resume", "9oeLHZzk_fs5"])),
            Some("9oeLHZzk_fs5".to_string())
        );
        assert_eq!(
            fx_resume_session_id(&s(&["-r=YvfKN-MPlyCy"])),
            Some("YvfKN-MPlyCy".to_string())
        );
        assert_eq!(
            fx_resume_session_id(&s(&["session", "resume", "9oeLHZzk_fs5"])),
            Some("9oeLHZzk_fs5".to_string())
        );
        assert_eq!(fx_resume_session_id(&s(&["-r", "last"])), None);
        assert_eq!(fx_resume_session_id(&s(&["-r", "/tmp/dir"])), None);
        assert_eq!(fx_resume_session_id(&s(&["-r"])), None);

        assert!(!fx_args_contain_prompt(&s(&[])));
        assert!(!fx_args_contain_prompt(&s(&["-r", "9oeLHZzk_fs5"])));
        assert!(!fx_args_contain_prompt(&s(&["session", "resume", "last"])));
        assert!(fx_args_contain_prompt(&s(&["--", "fix", "tests"])));
        assert!(fx_args_contain_prompt(&s(&[
            "-r",
            "9oeLHZzk_fs5",
            "continue"
        ])));
    }

    #[test]
    fn herdr_state_machine_suppresses_startup_idle_and_clears_queued_send() {
        let state = test_state();
        let adapter = FxAdapter::new(state.config());
        let (pane_id, agent_id) = seed_fx_agent(&state, AgentStatus::Running);
        state.mark_fx_initial_prompt_pending(&agent_id);

        // First startup idle from configure() is suppressed while initial prompt warms up.
        let outcome = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "idle" }),
                },
            )
            .unwrap();
        let events = outcome.into_events();
        assert_eq!(events[0].event_type, "agent.running");
        assert_eq!(
            state.agent(&agent_id).unwrap().unwrap().status,
            AgentStatus::Running
        );

        // Working clears pending flag and clears outstanding QueuedTurn and DirectSend sends.
        state
            .record_agent_send(
                &agent_id,
                "next prompt".to_string(),
                AgentSendSource::QueuedTurn,
            )
            .unwrap();
        state
            .record_agent_send(
                &agent_id,
                "direct prompt".to_string(),
                AgentSendSource::DirectSend,
            )
            .unwrap();
        assert!(
            state
                .agent_has_outstanding_send_source(&agent_id, AgentSendSource::QueuedTurn)
                .unwrap()
        );
        assert!(
            state
                .agent_has_outstanding_send_source(&agent_id, AgentSendSource::DirectSend)
                .unwrap()
        );

        let outcome = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "working" }),
                },
            )
            .unwrap();
        assert_eq!(
            outcome.into_events()[0].event_type,
            "agent.prompt_submitted"
        );
        assert!(
            !state
                .agent_has_outstanding_send_source(&agent_id, AgentSendSource::QueuedTurn)
                .unwrap()
        );
        assert!(
            !state
                .agent_has_outstanding_send_source(&agent_id, AgentSendSource::DirectSend)
                .unwrap()
        );

        // Blocked on permission -> AwaitingPermission; question -> AwaitingInput.
        let perm = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "blocked", "custom_status": "permission" }),
                },
            )
            .unwrap();
        assert_eq!(
            perm.into_events()[0].event_type,
            "agent.awaiting_permission"
        );
        assert_eq!(
            state.agent(&agent_id).unwrap().unwrap().status,
            AgentStatus::AwaitingPermission
        );

        let question = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "blocked", "custom_status": "question" }),
                },
            )
            .unwrap();
        assert_eq!(question.into_events()[0].event_type, "agent.awaiting_input");
        assert_eq!(
            state.agent(&agent_id).unwrap().unwrap().status,
            AgentStatus::AwaitingInput
        );

        // Resume working, then idle settles cleanly to Done.
        let _ = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "working" }),
                },
            )
            .unwrap();
        let done = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "idle" }),
                },
            )
            .unwrap();
        assert_eq!(done.into_events()[0].event_type, "agent.done");
        assert_eq!(
            state.agent(&agent_id).unwrap().unwrap().status,
            AgentStatus::Done
        );
    }

    #[test]
    fn parse_fx_transcript_line_maps_user_thinking_assistant_tools_and_skips_running() {
        let user_line = r#"{"v":1,"seq":7,"ts":1796887139925,"kind":"item","turn":1,"type":"user","data":{"text":"hello fx","images":[],"work_id":null},"crc":"00000000"}"#;
        let user = parse_fx_transcript_line("agent-1", 0, user_line).expect("user turn");
        assert_eq!(user.role, "user");
        assert_eq!(user.timestamp, Some(1796887139925));
        assert_eq!(user.native_id.as_deref(), Some("7"));
        assert_eq!(
            user.blocks,
            vec![TurnBlock::Text {
                text: "hello fx".to_string()
            }]
        );

        let running_line = r#"{"v":1,"seq":16,"ts":1796887151877,"kind":"item","turn":1,"type":"assistant_running","data":{"text":"partial"},"crc":"00000000"}"#;
        assert!(parse_fx_transcript_line("agent-1", 1, running_line).is_none());

        let assistant_line = r#"{"v":1,"seq":23,"ts":1796887174648,"kind":"item","turn":1,"type":"assistant","data":{"text":"Done.","provider_replay":{"source":{"provider":"google","model":"gemini-4-neon"},"parts_json":"[{\"type\":\"thought\",\"summary\":\"Checking files\",\"signature\":\"HUGE_BASE64\"}]"},"standalone_response":false},"crc":"00000000"}"#;
        let assistant =
            parse_fx_transcript_line("agent-1", 2, assistant_line).expect("assistant turn");
        assert_eq!(assistant.role, "assistant");
        assert_eq!(assistant.blocks.len(), 2);
        assert_eq!(
            assistant.blocks[0],
            TurnBlock::Raw {
                value: json!({ "type": "thinking", "thinking": "Checking files" })
            }
        );
        assert_eq!(
            assistant.blocks[1],
            TurnBlock::Text {
                text: "Done.".to_string()
            }
        );

        // Thought-only assistant turn (empty text) still emits a Turn.
        let thought_only_line = r#"{"v":1,"seq":24,"ts":1796887174650,"kind":"item","turn":1,"type":"assistant","data":{"text":"","provider_replay":{"parts_json":"[{\"type\":\"thought\",\"summary\":\"Planning next step\"}]"}},"crc":"00000000"}"#;
        let thought_only = parse_fx_transcript_line("agent-1", 3, thought_only_line)
            .expect("thought-only assistant turn");
        assert_eq!(thought_only.blocks.len(), 1);

        let call_line = r#"{"v":1,"seq":25,"ts":1796887174700,"kind":"item","turn":1,"type":"tool_call","data":{"call_id":"call_1","tool_name":"read_file","arguments_json":"{\"path\":\"README.md\"}"},"crc":"00000000"}"#;
        let call = parse_fx_transcript_line("agent-1", 4, call_line).expect("tool_call");
        assert_eq!(call.role, "assistant");
        assert_eq!(
            call.blocks,
            vec![TurnBlock::ToolUse {
                id: Some("call_1".to_string()),
                name: "read_file".to_string(),
                input: json!({ "path": "README.md" }),
            }]
        );

        let result_line = r#"{"v":1,"seq":26,"ts":1796887174800,"kind":"item","turn":1,"type":"tool_result","data":{"call_id":"call_1","tool_name":"read_file","status":"error","preview":"not found"},"crc":"00000000"}"#;
        let result = parse_fx_transcript_line("agent-1", 5, result_line).expect("tool_result");
        assert_eq!(result.role, "tool");
        assert_eq!(
            result.blocks,
            vec![TurnBlock::ToolResult {
                tool_use_id: Some("call_1".to_string()),
                content: Value::String("not found".to_string()),
                is_error: true,
            }]
        );
    }

    #[test]
    fn model_and_workspace_extractors_parse_fx_records() {
        let prefs = r#"{"v":1,"seq":2,"ts":100,"kind":"set","key":"prefs","value":{"provider":"google","model":"gemini-4-neon","effort":"high"},"crc":"00000000"}"#;
        assert_eq!(
            model_from_fx_transcript_line(prefs).as_deref(),
            Some("gemini-4-neon")
        );

        let model_call = r#"{"v":1,"seq":14,"ts":200,"kind":"item","turn":1,"type":"model_call","data":{"model":"gemini-4-hydrogen"},"crc":"00000000"}"#;
        assert_eq!(
            model_from_fx_transcript_line(model_call).as_deref(),
            Some("gemini-4-hydrogen")
        );

        let created = r#"{"v":1,"seq":1,"ts":100,"kind":"session_created","id":"9oeLHZzk_fs5","workspace":"/Users/raymond/Code/qmux","role":"root","host":"app","crc":"00000000"}"#;
        let obs = workspace_observation_from_fx_transcript_line(created).expect("workspace obs");
        assert_eq!(obs.cwd, "/Users/raymond/Code/qmux");
        assert_eq!(obs.session_id.as_deref(), Some("9oeLHZzk_fs5"));
        assert_eq!(obs.observed_at_millis, Some(100));

        // Forked session_created copies source workspace and must not override a worktree fork.
        let forked = r#"{"v":1,"seq":1,"ts":200,"kind":"session_created","id":"fork12345678","workspace":"/Users/raymond/Code/source","role":"root","host":"app","forked_from":{"id":"9oeLHZzk_fs5","seq":20},"crc":"00000000"}"#;
        assert!(workspace_observation_from_fx_transcript_line(forked).is_none());
    }

    #[test]
    fn initial_prompt_working_emits_prompt_submitted_and_releases_fork_barrier() {
        let state = test_state();
        let adapter = FxAdapter::new(state.config());
        let (_src_pane, source_id) = seed_fx_agent(&state, AgentStatus::Idle);
        let (pane_id, agent_id) = seed_fx_agent(&state, AgentStatus::Starting);
        state
            .mutate_agent(&agent_id, |live| {
                live.fork_point = Some("SrcSess_0001".to_string());
                live.session_id = Some("ForkSes_0002".to_string());
            })
            .unwrap();
        attach_fx_agent_pane(&state, &agent_id, pane_id.clone(), true).unwrap();
        assert_eq!(
            state.agent(&agent_id).unwrap().unwrap().status,
            AgentStatus::Running
        );
        assert!(
            state
                .begin_agent_fork_barrier(&source_id, &agent_id, true)
                .unwrap()
        );

        // Startup configure() idle is suppressed, while awaiting_first_working stays armed.
        let startup_idle = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "idle" }),
                },
            )
            .unwrap();
        assert_eq!(startup_idle.into_events()[0].event_type, "agent.running");
        assert!(
            state
                .take_ready_agent_fork_barrier(&agent_id)
                .unwrap()
                .is_none()
        );

        // First working report for the initial prompt emits prompt_submitted and bumps ups_seq,
        // releasing the queued fork barrier on the source agent.
        let working = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "working" }),
                },
            )
            .unwrap();
        let ev = &working.into_events()[0];
        assert_eq!(ev.event_type, "agent.prompt_submitted");
        assert!(ev.payload["sendTracking"].is_object());
        let released = state
            .take_ready_agent_fork_barrier(&agent_id)
            .unwrap()
            .expect("fork barrier must release once initial prompt enters working");
        assert_eq!(released.source_agent_id, source_id);
    }

    #[test]
    fn promptless_launch_starts_in_starting_and_settles_to_idle_not_done() {
        let state = test_state();
        let adapter = FxAdapter::new(state.config());
        let (pane_id, agent_id) = seed_fx_agent(&state, AgentStatus::Running);
        let attached = attach_fx_agent_pane(&state, &agent_id, pane_id.clone(), false).unwrap();
        assert_eq!(attached.status, AgentStatus::Starting);

        let idle = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "idle" }),
                },
            )
            .unwrap();
        assert_eq!(idle.into_events()[0].event_type, "agent.idle");
        assert_eq!(
            state.agent(&agent_id).unwrap().unwrap().status,
            AgentStatus::Idle
        );
    }

    #[test]
    fn blocked_question_dialog_resumes_without_duplicate_submit_and_settles_on_idle() {
        let state = test_state();
        let adapter = FxAdapter::new(state.config());
        let (pane_id, agent_id) = seed_fx_agent(&state, AgentStatus::Running);

        // Question dialog moves agent to AwaitingInput.
        let q = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "blocked", "custom_status": "question" }),
                },
            )
            .unwrap();
        assert_eq!(q.into_events()[0].event_type, "agent.awaiting_input");

        // Answering the question -> working continues active turn without duplicate prompt_submitted.
        let resumed = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "working" }),
                },
            )
            .unwrap();
        assert_eq!(resumed.into_events()[0].event_type, "agent.running");

        // Dismissing a second question directly into idle settles the agent out of AwaitingInput.
        let _ = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "blocked", "custom_status": "question" }),
                },
            )
            .unwrap();
        let settled = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "idle" }),
                },
            )
            .unwrap();
        assert_eq!(settled.into_events()[0].event_type, "agent.done");
        assert_eq!(
            state.agent(&agent_id).unwrap().unwrap().status,
            AgentStatus::Done
        );
    }

    #[test]
    fn shell_permission_mode_skips_value_flags_and_prefers_last_flag() {
        let s = |items: &[&str]| items.iter().map(|i| i.to_string()).collect::<Vec<_>>();
        assert_eq!(fx_shell_permission_mode(&s(&["--model", "--yolo"])), None);
        assert_eq!(
            fx_shell_permission_mode(&s(&["--ask", "--permission-mode=auto"])),
            Some("auto".to_string())
        );
        assert_eq!(
            fx_shell_permission_mode(&s(&["--auto", "--yolo"])),
            Some("full-access".to_string())
        );
    }

    #[test]
    fn promptless_starting_with_paused_queue_settles_to_idle_not_done() {
        let state = test_state();
        let adapter = FxAdapter::new(state.config());
        let (pane_id, agent_id) = seed_fx_agent(&state, AgentStatus::Starting);
        state
            .mutate_agent(&agent_id, |live| {
                live.paused = true;
            })
            .unwrap();
        state
            .enqueue_agent_turn(&agent_id, "queued prompt".to_string())
            .unwrap();

        let idle = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "idle" }),
                },
            )
            .unwrap();
        assert_eq!(idle.into_events()[0].event_type, "agent.idle");
        assert_eq!(
            state.agent(&agent_id).unwrap().unwrap().status,
            AgentStatus::Idle
        );
    }

    #[test]
    fn working_does_not_reemit_stale_prior_turn_prompt_when_log_not_flushed() {
        let state = test_state();
        let adapter = FxAdapter::new(state.config());
        let (pane_id, agent_id) = seed_fx_agent(&state, AgentStatus::Idle);
        let log_path = state.config().workspace_root.join("log.jsonl");
        fs::write(
            &log_path,
            r#"{"v":1,"seq":5,"ts":100,"kind":"item","turn":1,"type":"user","data":{"text":"turn one prompt"},"crc":"00000000"}"#,
        )
        .unwrap();
        state
            .mutate_agent(&agent_id, |live| {
                live.transcript_path = Some(log_path.display().to_string());
            })
            .unwrap();

        // Turn 1 reads seq 5 and emits "turn one prompt".
        let ev1 = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "working" }),
                },
            )
            .unwrap();
        assert_eq!(ev1.into_events()[0].payload["prompt"], "turn one prompt");

        // Turn 1 settles to Done.
        let _ = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id.clone()),
                    agent_id: Some(agent_id.clone()),
                    payload: json!({ "state": "idle" }),
                },
            )
            .unwrap();

        // Turn 2 starts working before log.jsonl flushes Turn 2's user line: must NOT reuse seq 5.
        let ev2 = adapter
            .ingest_notification(
                &state,
                AdapterNotification {
                    adapter_id: Some("fx".to_string()),
                    event: "HerdrState".to_string(),
                    pane_id: Some(pane_id),
                    agent_id: Some(agent_id),
                    payload: json!({ "state": "working" }),
                },
            )
            .unwrap();
        assert!(ev2.into_events()[0].payload.get("prompt").is_none());
    }
}
