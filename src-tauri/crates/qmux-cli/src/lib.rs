//! The qmux in-pane CLI. On the local machine the qmux app binary doubles as
//! the CLI (the app's `main` dispatches through [`run_cli_if_requested`]
//! before starting Tauri); the standalone `qmux-cli` binary built from this
//! crate carries the same commands without the app, so a host that never runs
//! the app — a remote box reached over ssh — can still service hooks, cwd
//! reporting, and forks once a transport exists.

#[cfg(target_os = "macos")]
mod claude_program_resume;
mod cursor;
mod exec_restore;
pub mod file_fetch;
mod hook_delivery;
mod mcp;
mod muse;
#[cfg(target_os = "macos")]
pub mod process_command;
mod public_cli;
pub mod restored_launch;
mod startup_retry;
pub mod transcript_stream;

use qmux_proto::PreparedShellAgentLaunch as PreparedAgentLaunch;
use qmux_proto::{
    BrowserOpenFileHeader, ControlRequest, ControlResponse, MAX_REMOTE_OPEN_FILE_BYTES,
    WorkspaceObservation, WorkspaceObservationKind,
};
use serde_json::{Value, json};
use std::env;
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::net::UnixStream;
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant};

const INITIAL_REMOTE_REPORT_TIMEOUT: Duration = Duration::from_secs(5);
const INITIAL_REMOTE_REPORT_RETRY_INTERVAL: Duration = Duration::from_millis(50);
const MCP_USAGE_HINT: &str = "Add `qmux mcp` as a stdio MCP server in your agent CLI.\nRun it inside a qmux agent pane so it inherits the authenticated environment.";
const SYNTAX_ERROR_PREFIX: &str = "\u{1d}qmux-syntax:";

fn syntax_error(message: String) -> String {
    format!("{SYNTAX_ERROR_PREFIX}{message}")
}

pub fn error_report(error: &str) -> (&str, i32) {
    if let Some(message) = error.strip_prefix(SYNTAX_ERROR_PREFIX) {
        (message, 2)
    } else if error.starts_with("usage:") {
        (error, 2)
    } else {
        (error, 1)
    }
}

pub const HOOK_DELIVERY_VERSION: u32 = 2;
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

pub fn version_line() -> String {
    format!("qmux-cli {VERSION}")
}

/// Parses `qmux-cli 0.3.2` (and trailing noise) into the version token.
pub fn parse_version_line(line: &str) -> Option<&str> {
    line.trim()
        .strip_prefix("qmux-cli ")?
        .split_whitespace()
        .next()
}

pub fn run_cli_if_requested() -> Result<bool, String> {
    let mut args = env::args().skip(1);
    let Some(command) = args.next() else {
        if env::var_os("QMUX_SOCK").is_some() && env::var_os("QMUX_TOKEN").is_some() {
            println!("{MCP_USAGE_HINT}");
            return Ok(true);
        }
        return Ok(false);
    };
    if command == "--version" || command == "-V" {
        println!("{}", version_line());
        return Ok(true);
    }
    if command == "--skill" {
        print!("{}", public_cli::SKILL);
        return Ok(true);
    }
    let remaining = args.collect::<Vec<_>>();
    if matches!(command.as_str(), "notify" | "send") {
        run_notification_send(remaining)?;
        return Ok(true);
    }
    if public_cli::run(&command, remaining.clone())? {
        return Ok(true);
    }
    let mut args = remaining.into_iter();

    match command.as_str() {
        "exec-restore" => exec_restore::run(args.collect()).map(|()| true),
        "--hook-delivery-version" => {
            println!("{HOOK_DELIVERY_VERSION}");
            Ok(true)
        }
        "hook-delivery-resume" | "hook-delivery-health" => {
            hook_delivery::resume_or_health(
                command == "hook-delivery-health",
                args.next().as_deref() == Some("--probe"),
            )?;
            Ok(true)
        }
        "hook-delivery-worker" => {
            let queue = args.next().ok_or("missing hook outbox path")?;
            hook_delivery::run(PathBuf::from(queue))?;
            Ok(true)
        }
        "file-fetch" => {
            file_fetch::run(args.collect())?;
            Ok(true)
        }
        "--file-fetch-version" => {
            println!("1");
            Ok(true)
        }
        "transcript-stream" => {
            transcript_stream::run(args.collect())?;
            Ok(true)
        }
        "--transcript-stream-version" => {
            println!("4");
            Ok(true)
        }
        "--remote-open-file-version" => {
            println!("1");
            Ok(true)
        }
        "--workspace-observation-version" => {
            println!("2");
            Ok(true)
        }
        "hook" => {
            // Capture before reading stdin or waiting for transport. Compare only
            // against hooks from this same agent, never against the receiving Mac.
            let started = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .ok()
                .map(|duration| duration.as_nanos() as u64);
            const USAGE: &str = "usage: qmux hook <event> [--adapter <muse|cursor> [bindings-dir]]";
            let event = args.next().ok_or(USAGE)?;
            // Muse and Cursor strip the pane environment. Their generated
            // shims supply a bindings directory to resolve it from stdin.
            let option = args.next();
            if option.as_deref() == Some("--adapter") {
                let adapter = args.next().ok_or(USAGE)?;
                let bindings = args.next();
                if args.next().is_some() {
                    return Err(USAGE.into());
                }
                match adapter.as_str() {
                    "muse" => muse::notify(event, bindings)?,
                    "cursor" => cursor::notify(event, bindings)?,
                    _ => return Err(USAGE.into()),
                }
                return Ok(true);
            }
            let mut stdin = String::new();
            std::io::stdin()
                .read_to_string(&mut stdin)
                .map_err(|err| format!("failed to read stdin: {err}"))?;
            let mut payload = parse_payload(&stdin);
            if env::var("QMUX_ADAPTER_ID").map_or(true, |adapter| adapter == "claude")
                && let Some(object) = payload.as_object_mut()
            {
                object.insert("_qmuxHookStartedNs".into(), json!(started));
            }
            #[cfg(target_os = "macos")]
            if event == "SessionStart" && option.as_deref() == Some("--emit-claude-program-resume")
            {
                if let (Some(binary), Some(node), Some(settings), Some(plugin)) =
                    (args.next(), args.next(), args.next(), args.next())
                {
                    claude_program_resume::emit(&binary, &node, &settings, &plugin, &payload);
                }
            }
            add_transcript_path(
                &mut payload,
                env::var("QMUX_TRANSCRIPT_PATH").ok().as_deref(),
            );
            request_silent(
                "hook.notify",
                json!({
                    "event": event,
                    "paneId": env::var("QMUX_PANE_ID").ok(),
                    "agentId": env::var("QMUX_AGENT_ID").ok(),
                    "adapterId": env::var("QMUX_ADAPTER_ID").ok(),
                    "payload": payload,
                }),
            )?;
            Ok(true)
        }
        "cwd" => {
            // Reports the shell pane's current directory so a restart can reopen it
            // where the user left off. The server binds the update to the pane that
            // owns the presented token, so the claimed paneId is advisory only.
            let initial = match args.next().as_deref() {
                None => false,
                Some("--initial") if args.next().is_none() => true,
                _ => return Err(syntax_error("usage: qmux cwd [--initial]".to_string())),
            };
            let cwd = env::current_dir()
                .map_err(|err| format!("failed to read current directory: {err}"))?;
            let payload = json!({
                "paneId": env::var("QMUX_PANE_ID").ok(),
                "cwd": cwd.display().to_string(),
                "activeWorkspace": inspect_workspace(&cwd),
            });
            if initial && env::var("QMUX_REMOTE").ok().as_deref() == Some("1") {
                retry_initial_remote_report(|| {
                    request_silent("pane.set_workspace", payload.clone())
                })?;
            } else {
                request_silent("pane.set_workspace", payload)?;
            }
            Ok(true)
        }
        "pane-write" => {
            let pane_id = args
                .next()
                .ok_or_else(|| "usage: qmux pane-write <pane-id> <text>".to_string())?;
            let data = args.collect::<Vec<_>>().join(" ");
            request_and_print(
                "pane.write",
                json!({
                    "paneId": pane_id,
                    "data": data,
                    "paste": true,
                    "submit": true,
                }),
            )?;
            Ok(true)
        }
        "agent-exec" => {
            let mut adapter_id = args
                .next()
                .ok_or_else(|| "usage: qmux agent-exec <adapter-id> [args...]".to_string())?;
            let retry_startup = adapter_id == "--retry-codex-startup";
            if retry_startup {
                adapter_id = args.next().ok_or("missing adapter for restored launch")?;
            }
            run_agent_exec_with_retry(adapter_id, args.collect(), retry_startup)?;
            Ok(true)
        }
        "agent-detach" => {
            // Run by the shell wrapper once an in-shell agent process exits, so the tab
            // reverts to a plain shell rather than keeping the agent's last status. The
            // server detaches the agent bound to this pane's token; the claimed paneId is
            // advisory. Best-effort — failures (e.g. no agent attached) must not surface
            // at the prompt, so the wrapper discards this command's output.
            request_silent(
                "agent.detach_pane",
                json!({ "paneId": env::var("QMUX_PANE_ID").ok() }),
            )?;
            Ok(true)
        }
        "claude" => {
            run_agent_exec("claude".to_string(), args.collect())?;
            Ok(true)
        }
        "codex" => {
            run_agent_exec("codex".to_string(), args.collect())?;
            Ok(true)
        }
        "grok" => {
            run_agent_exec("grok".to_string(), args.collect())?;
            Ok(true)
        }
        "muse" => {
            run_agent_exec("muse".to_string(), args.collect())?;
            Ok(true)
        }
        "devin" => {
            run_agent_exec("devin".to_string(), args.collect())?;
            Ok(true)
        }
        "antigravity" | "agy" => {
            run_agent_exec("antigravity".to_string(), args.collect())?;
            Ok(true)
        }
        "fx" => {
            run_agent_exec("fx".to_string(), args.collect())?;
            Ok(true)
        }
        "mcp" => {
            mcp::run()?;
            Ok(true)
        }
        "fork" => {
            let mut use_worktree = false;
            let mut prompt_parts = Vec::new();
            let mut parse_options = true;
            for arg in args {
                if parse_options && arg == "--" {
                    parse_options = false;
                    continue;
                }
                if parse_options && (arg == "--worktree" || arg == "-w") {
                    use_worktree = true;
                    continue;
                }
                prompt_parts.push(arg);
            }
            let prompt = (!prompt_parts.is_empty()).then(|| prompt_parts.join(" "));
            let pane = request_value(
                "agent.fork",
                json!({ "useWorktree": use_worktree, "prompt": prompt }),
            )?;
            let title = pane
                .get("title")
                .and_then(Value::as_str)
                .unwrap_or("the session");
            let suffix = if use_worktree {
                " in a fresh worktree"
            } else {
                ""
            };
            let prompt_suffix = if prompt.is_some() {
                " and submitted the launch message"
            } else {
                ""
            };
            println!("Forked {title} into a new tab after this one{suffix}{prompt_suffix}.");
            Ok(true)
        }
        "open" => {
            let (target, bundle_root) = parse_open_args(args.collect())?;
            if env::var("QMUX_REMOTE").ok().as_deref() == Some("1") {
                if bundle_root.is_some() {
                    return Err("remote qmux open does not support bundle directories".to_string());
                }
                if target.starts_with("http://") || target.starts_with("https://") {
                    return Err(
                        "remote qmux open supports files only; remote URLs are not forwarded"
                            .to_string(),
                    );
                }
                request_remote_file_open(&target)?;
                println!("Opened {target} in the qmux browser overlay.");
                return Ok(true);
            }
            let cwd = env::current_dir()
                .ok()
                .map(|path| path.display().to_string());
            let data = request_value(
                "browser.open",
                json!({ "target": target, "cwd": cwd, "bundleRoot": bundle_root }),
            )?;
            let url = data
                .get("url")
                .and_then(Value::as_str)
                .unwrap_or(target.as_str());
            println!("Opened {url} in the qmux browser overlay.");
            Ok(true)
        }
        "ping" => {
            request_and_print("ping", json!({}))?;
            Ok(true)
        }
        "help" | "--help" | "-h" => {
            println!("{}", public_cli::HELP);
            Ok(true)
        }
        // Stale global plugin shims run without QMUX_ENV. Reject their retired
        // commands here so they cannot fall through to desktop app startup.
        _ if matches!(command.as_str(), "muse-notify" | "cursor-notify")
            || env::var("QMUX_ENV").ok().as_deref() == Some("1") =>
        {
            Err(syntax_error(format!("unknown qmux command '{command}'")))
        }
        _ => Ok(false),
    }
}

fn retry_initial_remote_report(
    mut report: impl FnMut() -> Result<(), String>,
) -> Result<(), String> {
    let deadline = Instant::now() + INITIAL_REMOTE_REPORT_TIMEOUT;
    loop {
        match report() {
            Ok(()) => return Ok(()),
            Err(error)
                if error.starts_with("failed to connect to ") && Instant::now() < deadline =>
            {
                std::thread::sleep(INITIAL_REMOTE_REPORT_RETRY_INTERVAL);
            }
            Err(error) => return Err(error),
        }
    }
}

/// Inspect the shell's cwd where the shell actually runs. In a remote pane this
/// is deliberately done by qmux-cli on the remote host, not by the desktop.
fn inspect_workspace(cwd: &Path) -> WorkspaceObservation {
    let reported = cwd.display().to_string();
    let canonical = std::fs::canonicalize(cwd).unwrap_or_else(|_| cwd.to_path_buf());
    let fields = Command::new("git")
        .arg("-C")
        .arg(&canonical)
        .args([
            "rev-parse",
            "--show-toplevel",
            "--absolute-git-dir",
            "--git-common-dir",
            "--abbrev-ref",
            "HEAD",
        ])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|stdout| {
            let mut lines = stdout.lines();
            Some((
                lines.next()?.trim().to_string(),
                lines.next()?.trim().to_string(),
                lines.next()?.trim().to_string(),
                lines.next().map(str::trim).unwrap_or_default().to_string(),
            ))
        })
        .filter(|(root, git_dir, common_dir, _)| {
            !root.is_empty() && !git_dir.is_empty() && !common_dir.is_empty()
        });
    let Some((git_root, git_dir, common_dir, branch)) = fields else {
        return WorkspaceObservation {
            cwd: reported,
            git_root: None,
            branch: None,
            kind: WorkspaceObservationKind::Directory,
        };
    };
    let resolve = |raw: &str| {
        let path = PathBuf::from(raw);
        let path = if path.is_absolute() {
            path
        } else {
            canonical.join(path)
        };
        std::fs::canonicalize(&path).unwrap_or(path)
    };
    let kind = if resolve(&git_dir) == resolve(&common_dir) {
        WorkspaceObservationKind::MainCheckout
    } else {
        WorkspaceObservationKind::LinkedWorktree
    };
    WorkspaceObservation {
        cwd: reported,
        git_root: Some(resolve(&git_root).display().to_string()),
        branch: (!branch.is_empty() && branch != "HEAD").then_some(branch),
        kind,
    }
}

const OPEN_USAGE: &str = "usage: qmux open [--bundle-root <directory>] <file|url>";

fn parse_open_args(args: Vec<String>) -> Result<(String, Option<String>), String> {
    let mut args = args.into_iter();
    let mut target = None;
    let mut bundle_root = None;
    let mut positional_only = false;
    while let Some(arg) = args.next() {
        if !positional_only && arg == "--" {
            positional_only = true;
        } else if !positional_only && arg == "--bundle-root" {
            if bundle_root.is_some() {
                return Err(syntax_error(OPEN_USAGE.to_string()));
            }
            bundle_root = Some(
                args.next()
                    .filter(|root| !root.is_empty())
                    .ok_or_else(|| syntax_error(OPEN_USAGE.to_string()))?,
            );
        } else if (!positional_only && arg.starts_with('-')) || target.is_some() {
            return Err(syntax_error(OPEN_USAGE.to_string()));
        } else {
            target = Some(arg);
        }
    }
    Ok((
        target
            .filter(|target| !target.is_empty())
            .ok_or_else(|| syntax_error(OPEN_USAGE.to_string()))?,
        bundle_root,
    ))
}

fn request_remote_file_open(target: &str) -> Result<(), String> {
    let requested = Path::new(target);
    let requested = if requested.is_absolute() {
        requested.to_path_buf()
    } else {
        env::current_dir()
            .map_err(|err| format!("failed to read current directory: {err}"))?
            .join(requested)
    };
    let canonical = std::fs::canonicalize(&requested)
        .map_err(|err| format!("'{}' was not found: {err}", requested.display()))?;
    let mut file = std::fs::File::open(&canonical)
        .map_err(|err| format!("failed to open {}: {err}", canonical.display()))?;
    let metadata = file
        .metadata()
        .map_err(|err| format!("failed to inspect {}: {err}", canonical.display()))?;
    if !metadata.is_file() {
        return Err(format!("'{}' is not a regular file", canonical.display()));
    }
    let size = metadata.len();
    if size > MAX_REMOTE_OPEN_FILE_BYTES {
        return Err(format!(
            "'{}' is larger than the {} MiB remote preview limit",
            canonical.display(),
            MAX_REMOTE_OPEN_FILE_BYTES / (1024 * 1024)
        ));
    }
    let name = canonical
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "remote preview filename is not valid UTF-8".to_string())?
        .to_string();
    if !qmux_proto::is_safe_browser_preview_name(&name) {
        return Err(format!("'{name}' is not a browser-previewable file"));
    }

    let socket_path = env::var("QMUX_SOCK").map_err(|_| "QMUX_SOCK is not set".to_string())?;
    let token = env::var("QMUX_TOKEN").map_err(|_| "QMUX_TOKEN is not set".to_string())?;
    let mut stream = UnixStream::connect(&socket_path)
        .map_err(|err| format!("failed to connect to {socket_path}: {err}"))?;
    let timeout = Some(Duration::from_secs(60));
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    let request = ControlRequest {
        token,
        command: "browser.open_file".to_string(),
        payload: serde_json::to_value(BrowserOpenFileHeader { name, size })
            .map_err(|err| format!("failed to encode remote preview header: {err}"))?,
    };
    serde_json::to_writer(&mut stream, &request)
        .map_err(|err| format!("failed to encode remote preview request: {err}"))?;
    stream
        .write_all(b"\n")
        .map_err(|err| format!("failed to send remote preview header: {err}"))?;
    let copied = std::io::copy(&mut Read::by_ref(&mut file).take(size), &mut stream)
        .map_err(|err| format!("failed to send remote preview: {err}"))?;
    if copied != size {
        return Err(format!(
            "remote preview changed while reading: sent {copied} of {size} bytes"
        ));
    }
    stream
        .flush()
        .map_err(|err| format!("failed to flush remote preview: {err}"))?;

    let mut response = String::new();
    let read = BufReader::new(stream)
        .read_line(&mut response)
        .map_err(|err| format!("failed to read remote preview response: {err}"))?;
    if read == 0 {
        return Err("qmux closed the remote preview connection without a response".to_string());
    }
    let response = serde_json::from_str::<ControlResponse>(response.trim_end())
        .map_err(|err| format!("invalid qmux response: {err}"))?;
    if response.ok {
        Ok(())
    } else {
        Err(response
            .error
            .unwrap_or_else(|| "qmux remote preview failed".to_string()))
    }
}

const SEND_USAGE: &str = "usage: qmux notify [--title <text>] [--mode <auto|native|overlay>] [--tone <info|success|warning|error>] [--sound|--no-sound] [--timeout <seconds>] [--stdin] [--] <message>\nAlias: qmux send";

#[derive(Debug, PartialEq)]
struct NotificationSendArgs {
    title: Option<String>,
    body: String,
    mode: String,
    tone: String,
    sound: Option<bool>,
    timeout_ms: u64,
}

fn run_notification_send(args: Vec<String>) -> Result<(), String> {
    if args.as_slice() == ["--help"] || args.as_slice() == ["-h"] {
        println!("{SEND_USAGE}");
        return Ok(());
    }
    let parsed = parse_notification_send(args, || {
        let mut input = String::new();
        std::io::stdin()
            .read_to_string(&mut input)
            .map_err(|error| format!("failed to read notification body from stdin: {error}"))?;
        Ok(input.trim_end_matches(['\r', '\n']).to_string())
    })
    .map_err(syntax_error)?;
    let socket_path = notification_socket_path()?;
    // A pane token gives the notification a trusted source pane. Outside qmux
    // the empty token selects the peer-credential-gated notification-only path.
    let token = env::var("QMUX_TOKEN").unwrap_or_default();
    let raw = send_request_with_timeout(
        socket_path.to_string_lossy().as_ref(),
        &token,
        "notification.send",
        json!({
            "title": parsed.title,
            "body": parsed.body,
            "mode": parsed.mode,
            "tone": parsed.tone,
            "sound": parsed.sound,
            "timeoutMs": parsed.timeout_ms,
        }),
        // macOS permission/settings IPC and Notification Center scheduling can
        // occasionally exceed the two-second hook fast path. Avoid reporting a
        // false failure for a notification the app is still delivering.
        Duration::from_secs(10),
    )?;
    let response = serde_json::from_str::<ControlResponse>(&raw)
        .map_err(|error| format!("invalid qmux response: {error}"))?;
    if response.ok {
        Ok(())
    } else {
        Err(response
            .error
            .unwrap_or_else(|| "qmux rejected the notification".to_string()))
    }
}

fn parse_notification_send(
    mut args: Vec<String>,
    read_stdin: impl FnOnce() -> Result<String, String>,
) -> Result<NotificationSendArgs, String> {
    let mut title = None;
    let mut mode = "auto".to_string();
    let mut tone = "info".to_string();
    let mut sound = None;
    let mut timeout_ms = 5_000_u64;
    let mut stdin = false;
    let mut message = Vec::new();
    let mut options = true;

    while !args.is_empty() {
        let argument = args.remove(0);
        if options && argument == "--" {
            options = false;
            continue;
        }
        if !options || !argument.starts_with('-') || argument == "-" {
            message.push(argument);
            continue;
        }
        match argument.as_str() {
            "--title" => title = Some(take_send_value(&mut args, &argument)?),
            "--mode" => {
                let value = take_send_value(&mut args, &argument)?;
                if !matches!(value.as_str(), "auto" | "native" | "overlay") {
                    return Err(format!(
                        "invalid notification mode {value:?}; expected auto, native, or overlay"
                    ));
                }
                mode = value;
            }
            "--auto" => mode = "auto".to_string(),
            "--native" => mode = "native".to_string(),
            "--overlay" => mode = "overlay".to_string(),
            "--tone" => {
                let value = take_send_value(&mut args, &argument)?;
                if !matches!(value.as_str(), "info" | "success" | "warning" | "error") {
                    return Err(format!(
                        "invalid notification tone {value:?}; expected info, success, warning, or error"
                    ));
                }
                tone = value;
            }
            "--sound" => sound = Some(true),
            "--no-sound" => sound = Some(false),
            "--timeout" => {
                let value = take_send_value(&mut args, &argument)?;
                let seconds = value.parse::<u64>().map_err(|_| {
                    format!("invalid notification timeout {value:?}; expected whole seconds")
                })?;
                if !(1..=30).contains(&seconds) {
                    return Err("notification timeout must be between 1 and 30 seconds".to_string());
                }
                timeout_ms = seconds * 1_000;
            }
            "--stdin" => stdin = true,
            "--help" | "-h" => return Err(SEND_USAGE.to_string()),
            _ => return Err(format!("unknown notification option {argument:?}")),
        }
    }

    if stdin && !message.is_empty() {
        return Err("expected either --stdin or a message, not both".to_string());
    }
    let body = if stdin {
        read_stdin()?
    } else {
        message.join(" ")
    };
    if body.trim().is_empty() {
        return Err(SEND_USAGE.to_string());
    }
    Ok(NotificationSendArgs {
        title,
        body,
        mode,
        tone,
        sound,
        timeout_ms,
    })
}

fn take_send_value(args: &mut Vec<String>, flag: &str) -> Result<String, String> {
    if args.is_empty() {
        return Err(format!("{flag} requires a value"));
    }
    Ok(args.remove(0))
}

fn notification_socket_path() -> Result<PathBuf, String> {
    if let Some(path) = env::var_os("QMUX_SOCK").filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(path));
    }
    if let Some(path) = configured_notification_socket_path()? {
        return Ok(path);
    }
    dirs::runtime_dir()
        .map(|root| root.join("qmux").join("qmux.sock"))
        .or_else(|| dirs::data_dir().map(|root| root.join("qmux").join("run").join("qmux.sock")))
        .ok_or_else(|| {
            "could not locate qmux's control socket; set QMUX_SOCK explicitly".to_string()
        })
}

fn configured_notification_socket_path() -> Result<Option<PathBuf>, String> {
    let cwd = env::current_dir().map_err(|error| format!("failed to read cwd: {error}"))?;
    let explicit = env::var_os("QMUX_CONFIG").filter(|value| !value.is_empty());
    let config_path = if let Some(path) = explicit.as_ref() {
        let path = PathBuf::from(path);
        Some(if path.is_absolute() {
            path
        } else {
            cwd.join(path)
        })
    } else if cfg!(debug_assertions) {
        let path = cwd.join("qmux.config.json");
        path.exists().then_some(path)
    } else {
        None
    };
    let Some(config_path) = config_path else {
        return Ok(None);
    };
    let raw = std::fs::read_to_string(&config_path).map_err(|error| {
        format!(
            "failed to read qmux config {}: {error}",
            config_path.display()
        )
    })?;
    let config = serde_json::from_str::<Value>(&raw).map_err(|error| {
        format!(
            "failed to parse qmux config {}: {error}",
            config_path.display()
        )
    })?;
    let configured = config
        .get("socketPath")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            format!(
                "qmux config {} has no string socketPath",
                config_path.display()
            )
        })?;
    let config_dir = config_path.parent().unwrap_or(&cwd);
    Ok(Some(resolve_notification_socket_path(
        config_dir,
        Path::new(configured),
        env::var_os("HOME")
            .filter(|value| !value.is_empty())
            .map(PathBuf::from)
            .as_deref(),
    )))
}

fn resolve_notification_socket_path(
    config_dir: &Path,
    configured: &Path,
    home: Option<&Path>,
) -> PathBuf {
    if let Some(home) = home
        && let Ok(suffix) = configured.strip_prefix("~")
    {
        return home.join(suffix);
    }
    if configured.is_absolute() {
        return configured.to_path_buf();
    }
    if home.is_some_and(|home| config_dir.starts_with(home)) {
        return config_dir.join(configured);
    }
    dirs::runtime_dir()
        .map(|root| root.join("qmux").join("qmux.sock"))
        .or_else(|| dirs::data_dir().map(|root| root.join("qmux").join("run").join("qmux.sock")))
        .unwrap_or_else(|| config_dir.join(configured))
}

fn run_agent_exec(adapter_id: String, args: Vec<String>) -> Result<(), String> {
    run_agent_exec_with_retry(adapter_id, args, false)
}

fn run_agent_exec_with_retry(
    adapter_id: String,
    args: Vec<String>,
    retry_startup: bool,
) -> Result<(), String> {
    let restored_command = env::var(restored_launch::COMMAND_ENV).ok();
    let result = supervise_agent_exec(adapter_id, args, retry_startup, restored_command.as_deref());
    // Preparation can fail before a child or job binding exists. Normal child
    // exits are reported by the supervisor after its detach/terminal cleanup.
    if let Err(error) = &result
        && let Some(message) =
            restored_launch::failure_message(restored_command.as_deref(), &Err(error.clone()))
    {
        eprintln!("{message}");
    }
    result
}

fn supervise_agent_exec(
    adapter_id: String,
    args: Vec<String>,
    retry_startup: bool,
    restored_command: Option<&str>,
) -> Result<(), String> {
    if retry_startup
        && (adapter_id != "codex"
            || args.len() != 2
            || args[0] != "resume"
            || args[1].trim().is_empty()
            || args[1].starts_with('-'))
    {
        return Err("startup retry requires codex resume <session-id>".to_string());
    }
    let pane_id = env::var("QMUX_PANE_ID")
        .map_err(|_| "QMUX_PANE_ID is not set; run this from a qmux shell pane".to_string())?;
    let cwd = env::current_dir()
        .map_err(|err| format!("failed to read current directory for agent launch: {err}"))?;
    let supervisor_pid = std::process::id();
    let shell_job_id = format!(
        "shell-job-{supervisor_pid}-{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default()
    );
    let launch = request_value(
        "agent.prepare_shell_launch",
        json!({
            "adapterId": adapter_id.clone(),
            "hookDeliveryVersion": HOOK_DELIVERY_VERSION,
            "paneId": pane_id,
            "cwd": cwd.display().to_string(),
            "args": args.clone(),
            "shellJobId": shell_job_id,
            "supervisorPid": supervisor_pid,
            "preparedAgentId": env::var("QMUX_PREPARED_AGENT_ID").ok(),
        }),
    )?;
    let launch = serde_json::from_value::<PreparedAgentLaunch>(launch)
        .map_err(|err| format!("invalid prepared agent launch response: {err}"))?;

    let agent_id = prepared_agent_id(&launch)?;
    let mut command = Command::new(&launch.binary);
    command.args(launch.args).current_dir(&launch.cwd);
    for env in launch.envs {
        command.env(env.key, env.value);
    }
    // This metadata belongs only to the supervisor, never to the agent or
    // commands it launches later in the restored session.
    command.env_remove(restored_launch::COMMAND_ENV);
    // The containing shell is a user principal. The agent process receives the
    // pane token needed by hooks/MCP, but never inherits cross-pane user power.
    if launch.supervised {
        command.env_remove("QMUX_USER_TOKEN");
    }
    // Lifecycle notifications normally resolve their adapter through the bound
    // agent id. Preserve an explicit hint as well so an authenticated SessionStart
    // can reconstruct that binding if preparation state was lost.
    if launch.supervised {
        command.env("QMUX_ADAPTER_ID", &adapter_id);
    }

    // The agent must own Ctrl-C/Ctrl-\ itself, so restore the default disposition in the
    // child after fork (it inherits the SIG_IGN we install below before exec). SIGTSTP is
    // left untouched so a stop still suspends both processes together.
    unsafe {
        command.pre_exec(|| {
            // Runs in the forked child before exec; only async-signal-safe calls allowed.
            libc::signal(libc::SIGINT, libc::SIG_DFL);
            libc::signal(libc::SIGQUIT, libc::SIG_DFL);
            Ok(())
        });
    }

    // Keep the supervisor alive on SIGINT/SIGQUIT so it can reap and detach the
    // child. Restored Codex launches also record the signal to cancel backoff.
    if retry_startup {
        startup_retry::install_signal_handlers();
    } else {
        unsafe {
            libc::signal(libc::SIGINT, libc::SIG_IGN);
            libc::signal(libc::SIGQUIT, libc::SIG_IGN);
        }
    }

    let (status, retry_message) = if retry_startup {
        startup_retry::run(&mut command, &shell_job_id, &args)
    } else {
        (
            command
                .spawn()
                .and_then(|mut child| child.wait())
                .map_err(|err| format!("failed to run agent binary '{}': {err}", launch.binary)),
            None,
        )
    };

    // Cleanup belongs to the runner, not the injected shell function. A suspended or
    // backgrounded job can return control to the shell before exiting; detaching here,
    // after wait() reports a real exit, keeps the pane-agent binding alive across
    // job-control stop/continue cycles.
    if let Some(agent_id) = agent_id {
        let _ = request_silent(
            "agent.detach_pane",
            json!({
                "paneId": env::var("QMUX_PANE_ID").ok(),
                "jobId": shell_job_id,
                "agentId": agent_id,
            }),
        );
    }

    if let Some(message) = retry_message.or_else(|| {
        // Errors are handled by the caller, including errors during preparation.
        status
            .as_ref()
            .ok()
            .and_then(|status| restored_launch::failure_message(restored_command, &Ok(*status)))
    }) {
        eprintln!("{message}");
    }
    let status = status?;
    std::process::exit(exit_code_for_status(status));
}

fn prepared_agent_id(launch: &PreparedAgentLaunch) -> Result<Option<String>, String> {
    if !launch.supervised {
        return Ok(None);
    }
    launch
        .envs
        .iter()
        .find(|env| env.key == "QMUX_AGENT_ID")
        .map(|env| Some(env.value.clone()))
        .ok_or_else(|| "prepared shell launch is missing its agent id".to_string())
}

fn exit_code_for_status(status: std::process::ExitStatus) -> i32 {
    status
        .code()
        .unwrap_or_else(|| status.signal().map(|signal| 128 + signal).unwrap_or(1))
}

pub(crate) fn request_silent(command: &str, payload: Value) -> Result<(), String> {
    if command == "hook.notify" && env::var("QMUX_REMOTE").as_deref() == Ok("1") {
        let socket = env::var("QMUX_SOCK").map_err(|_| "QMUX_SOCK is not set")?;
        let token = env::var("QMUX_TOKEN").map_err(|_| "QMUX_TOKEN is not set")?;
        return hook_delivery::enqueue(&socket, &token, payload);
    }
    validate_ack(&request(command, payload)?)
}

/// As [`request_silent`], but with the socket and token supplied by the caller
/// rather than read from the environment. The Muse hook path needs this: its
/// shim runs with `QMUX_*` stripped and recovers both values from the pane
/// binding file instead.
pub(crate) fn request_silent_with(
    socket_path: &str,
    token: &str,
    command: &str,
    payload: Value,
) -> Result<(), String> {
    validate_ack(&send_request(socket_path, token, command, payload)?)
}

fn validate_ack(raw: &str) -> Result<(), String> {
    let response: ControlResponse = serde_json::from_str(raw)
        .map_err(|error| format!("invalid qmux acknowledgment: {error}"))?;
    if response.ok {
        Ok(())
    } else {
        Err(response
            .error
            .unwrap_or_else(|| "qmux request failed".to_string()))
    }
}

fn request_and_print(command: &str, payload: Value) -> Result<(), String> {
    let response = request(command, payload)?;
    println!("{response}");
    Ok(())
}

fn request_value(command: &str, payload: Value) -> Result<Value, String> {
    request_value_with_timeout(command, payload, Duration::from_secs(2))
}

pub(crate) fn request_value_with_timeout(
    command: &str,
    payload: Value,
    timeout: Duration,
) -> Result<Value, String> {
    let raw = request_with_timeout(command, payload, timeout)?;
    let response = serde_json::from_str::<ControlResponse>(&raw)
        .map_err(|err| format!("invalid qmux response: {err}"))?;
    if response.ok {
        Ok(response.data)
    } else {
        Err(response
            .error
            .unwrap_or_else(|| "qmux request failed".to_string()))
    }
}

pub(crate) fn request_public(
    operation: &str,
    arguments: Value,
) -> Result<qmux_proto::PublicControlResponse, String> {
    let socket_path = env::var("QMUX_SOCK").map_err(|_| "QMUX_SOCK is not set".to_string())?;
    let token = env::var("QMUX_USER_TOKEN")
        .or_else(|_| env::var("QMUX_TOKEN"))
        .map_err(|_| "neither QMUX_USER_TOKEN nor QMUX_TOKEN is set".to_string())?;
    let timeout = public_request_timeout(operation, &arguments);
    let raw = send_request_with_timeout(
        &socket_path,
        &token,
        "cli.call",
        json!({ "operation": operation, "arguments": arguments }),
        timeout,
    )?;
    let outer = serde_json::from_str::<ControlResponse>(&raw)
        .map_err(|error| format!("invalid qmux response: {error}"))?;
    if !outer.ok {
        return Err(outer
            .error
            .unwrap_or_else(|| "qmux request failed".to_string()));
    }
    decode_public_response(outer.data)
}

fn decode_public_response(data: Value) -> Result<qmux_proto::PublicControlResponse, String> {
    let response = serde_json::from_value::<qmux_proto::PublicControlResponse>(data)
        .map_err(|error| format!("invalid qmux public response: {error}"))?;
    if response.api_version != qmux_proto::PUBLIC_API_VERSION {
        return Err(format!(
            "unsupported qmux public API version {}; this CLI supports version {}",
            response.api_version,
            qmux_proto::PUBLIC_API_VERSION
        ));
    }
    Ok(response)
}

fn public_request_timeout(operation: &str, arguments: &Value) -> Duration {
    const MAX_WAIT_MS: u64 = 600_000;
    const RESPONSE_GRACE_MS: u64 = 5_000;
    if matches!(operation, "pane.waitOutput" | "agent.wait") {
        let wait_ms = arguments
            .get("timeoutMs")
            .and_then(Value::as_u64)
            .unwrap_or(30_000)
            .min(MAX_WAIT_MS);
        return Duration::from_millis(wait_ms + RESPONSE_GRACE_MS);
    }
    // Agent launches and native-pane creation can legitimately take longer than
    // the two-second hook/control fast path. Public calls still stay bounded.
    Duration::from_secs(30)
}

fn request(command: &str, payload: Value) -> Result<String, String> {
    request_with_timeout(command, payload, Duration::from_secs(2))
}

fn request_with_timeout(
    command: &str,
    payload: Value,
    timeout: Duration,
) -> Result<String, String> {
    let socket_path = env::var("QMUX_SOCK").map_err(|_| "QMUX_SOCK is not set".to_string())?;
    let token = env::var("QMUX_TOKEN").map_err(|_| "QMUX_TOKEN is not set".to_string())?;
    send_request_with_timeout(&socket_path, &token, command, payload, timeout)
}

fn send_request(
    socket_path: &str,
    token: &str,
    command: &str,
    payload: Value,
) -> Result<String, String> {
    send_request_with_timeout(socket_path, token, command, payload, Duration::from_secs(2))
}

fn send_request_with_timeout(
    socket_path: &str,
    token: &str,
    command: &str,
    payload: Value,
    timeout: Duration,
) -> Result<String, String> {
    let token = token.to_string();
    let mut stream = UnixStream::connect(socket_path)
        .map_err(|err| format!("failed to connect to {socket_path}: {err}"))?;
    let timeout = Some(timeout);
    let _ = stream.set_read_timeout(timeout);
    let _ = stream.set_write_timeout(timeout);
    let request = ControlRequest {
        token,
        command: command.to_string(),
        payload,
    };

    serde_json::to_writer(&mut stream, &request)
        .map_err(|err| format!("failed to encode request: {err}"))?;
    stream
        .write_all(b"\n")
        .map_err(|err| format!("failed to send request: {err}"))?;
    stream
        .flush()
        .map_err(|err| format!("failed to flush request: {err}"))?;

    let mut response = String::new();
    BufReader::new(stream)
        .read_line(&mut response)
        .map_err(|err| format!("failed to read response: {err}"))?;
    if response.is_empty() {
        return Err("qmux connection closed without an acknowledgment".to_string());
    }
    Ok(response.trim_end().to_string())
}

fn parse_payload(input: &str) -> Value {
    if input.trim().is_empty() {
        Value::Null
    } else {
        serde_json::from_str(input).unwrap_or_else(|_| Value::String(input.to_string()))
    }
}

fn add_transcript_path(payload: &mut Value, path: Option<&str>) {
    if let Some(path) = path.filter(|path| path.len() <= 8192)
        && let Some(payload) = payload.as_object_mut()
        && !payload.contains_key("transcript_path")
        && !payload.contains_key("transcriptPath")
    {
        payload.insert("transcript_path".to_string(), json!(path));
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn open_bundle_arguments_are_explicit_and_unambiguous() {
        let parse =
            |args: &[&str]| super::parse_open_args(args.iter().map(|s| s.to_string()).collect());
        assert_eq!(
            parse(&["report.html"]).unwrap(),
            ("report.html".into(), None)
        );
        assert_eq!(
            parse(&["--bundle-root", "report", "report/index.html"]).unwrap(),
            ("report/index.html".into(), Some("report".into()))
        );
        assert_eq!(
            parse(&["report/index.html", "--bundle-root", "report"]).unwrap(),
            ("report/index.html".into(), Some("report".into()))
        );
        assert_eq!(
            parse(&["--", "-report.html"]).unwrap(),
            ("-report.html".into(), None)
        );
        for args in [
            &[][..],
            &["--bundle-root"][..],
            &["a", "b"][..],
            &["--bundle-root", "a", "--bundle-root", "b", "index.html"][..],
        ] {
            assert!(parse(args).is_err(), "{args:?}");
        }
    }

    use super::*;
    use qmux_proto::LaunchEnv as PreparedLaunchEnv;

    #[test]
    fn hook_payload_adds_a_bounded_transcript_hint_without_overriding_native_metadata() {
        let mut payload = json!({"session_id":"session"});
        add_transcript_path(&mut payload, Some("/remote/transcript.json"));
        assert_eq!(payload["transcript_path"], "/remote/transcript.json");
        add_transcript_path(&mut payload, Some("/other"));
        assert_eq!(payload["transcript_path"], "/remote/transcript.json");
        let mut scalar = Value::Null;
        add_transcript_path(&mut scalar, Some("/remote/transcript.json"));
        assert!(scalar.is_null());
    }

    #[test]
    fn mcp_usage_hint_is_at_most_two_lines_and_names_the_server_command() {
        assert!(MCP_USAGE_HINT.lines().count() <= 2);
        assert!(MCP_USAGE_HINT.contains("qmux mcp"));
        assert!(MCP_USAGE_HINT.contains("stdio"));
    }

    fn prepared_launch(supervised: bool, envs: Vec<PreparedLaunchEnv>) -> PreparedAgentLaunch {
        PreparedAgentLaunch {
            binary: "/usr/bin/true".to_string(),
            cwd: "/tmp".to_string(),
            args: Vec::new(),
            envs,
            supervised,
        }
    }

    #[test]
    fn shell_passthrough_does_not_require_an_agent_binding() {
        assert_eq!(
            prepared_agent_id(&prepared_launch(false, Vec::new())).unwrap(),
            None
        );
    }

    #[test]
    fn supervised_shell_launch_requires_an_agent_binding() {
        let error = prepared_agent_id(&prepared_launch(true, Vec::new())).unwrap_err();
        assert_eq!(error, "prepared shell launch is missing its agent id");

        let launch = prepared_launch(
            true,
            vec![PreparedLaunchEnv {
                key: "QMUX_AGENT_ID".to_string(),
                value: "agent-1".to_string(),
            }],
        );
        assert_eq!(
            prepared_agent_id(&launch).unwrap().as_deref(),
            Some("agent-1")
        );
    }

    #[test]
    fn version_line_matches_package_and_parses() {
        let line = version_line();
        assert_eq!(line, format!("qmux-cli {VERSION}"));
        assert_eq!(parse_version_line(&line), Some(VERSION));
        assert_eq!(parse_version_line("qmux-cli 0.3.2\n"), Some("0.3.2"));
        assert_eq!(parse_version_line("not-a-version"), None);
    }

    #[test]
    fn initial_remote_workspace_report_retries_until_forward_is_ready() {
        let attempts = std::cell::Cell::new(0);
        retry_initial_remote_report(|| {
            attempts.set(attempts.get() + 1);
            (attempts.get() >= 3)
                .then_some(())
                .ok_or_else(|| "failed to connect to forwarded socket".to_string())
        })
        .unwrap();
        assert_eq!(attempts.get(), 3);
    }

    #[test]
    fn initial_remote_workspace_report_does_not_retry_server_errors() {
        let attempts = std::cell::Cell::new(0);
        let error = retry_initial_remote_report(|| {
            attempts.set(attempts.get() + 1);
            Err("pane token was rejected".to_string())
        })
        .unwrap_err();
        assert_eq!(error, "pane token was rejected");
        assert_eq!(attempts.get(), 1);
    }

    #[test]
    fn workspace_inspection_distinguishes_directories_and_linked_worktrees() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!("qmux-cli-workspace-{nonce}"));
        let repo = root.join("repo");
        let linked = root.join("linked");
        std::fs::create_dir_all(&repo).unwrap();
        let git = |cwd: &Path, args: &[&str]| {
            let output = Command::new("git")
                .arg("-C")
                .arg(cwd)
                .args(args)
                .output()
                .unwrap();
            assert!(
                output.status.success(),
                "git {args:?} failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        };
        git(&repo, &["init", "-b", "main"]);
        git(&repo, &["config", "user.email", "test@example.com"]);
        git(&repo, &["config", "user.name", "qmux test"]);
        git(&repo, &["commit", "--allow-empty", "-m", "init"]);
        git(
            &repo,
            &[
                "worktree",
                "add",
                "-b",
                "feature/remote",
                linked.to_str().unwrap(),
                "HEAD",
            ],
        );

        let plain = inspect_workspace(&root);
        assert_eq!(plain.kind, WorkspaceObservationKind::Directory);
        assert_eq!(plain.git_root, None);

        let main = inspect_workspace(&repo);
        assert_eq!(main.kind, WorkspaceObservationKind::MainCheckout);
        assert_eq!(main.branch.as_deref(), Some("main"));

        let worktree = inspect_workspace(&linked);
        assert_eq!(worktree.kind, WorkspaceObservationKind::LinkedWorktree);
        assert_eq!(worktree.branch.as_deref(), Some("feature/remote"));
        assert_eq!(
            worktree.git_root.as_deref(),
            std::fs::canonicalize(&linked).unwrap().to_str()
        );

        std::fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn public_parser_failures_are_syntax_errors() {
        let error = public_cli::run("pane", vec!["wat".into()]).unwrap_err();
        let (message, exit_code) = error_report(&error);
        assert_eq!(exit_code, 2);
        assert_eq!(message, "unknown pane command 'wat'");
    }

    #[test]
    fn public_wait_timeout_includes_the_requested_wait_and_response_grace() {
        assert_eq!(
            public_request_timeout("pane.waitOutput", &json!({ "timeoutMs": 120_000 })),
            Duration::from_secs(125)
        );
        assert_eq!(
            public_request_timeout("agent.wait", &json!({ "timeoutMs": 900_000 })),
            Duration::from_secs(605)
        );
        assert_eq!(
            public_request_timeout("pane.list", &json!({})),
            Duration::from_secs(30)
        );
    }

    #[test]
    fn public_response_rejects_an_unknown_api_version() {
        let error = decode_public_response(json!({
            "ok": true,
            "apiVersion": qmux_proto::PUBLIC_API_VERSION + 1,
            "result": {},
            "error": null
        }))
        .unwrap_err();
        assert!(error.contains("unsupported qmux public API version"));
    }

    #[test]
    fn notification_send_parser_preserves_explicit_message_options() {
        let parsed = parse_notification_send(
            vec![
                "--title".into(),
                "Tests".into(),
                "--native".into(),
                "--tone".into(),
                "success".into(),
                "--no-sound".into(),
                "--timeout".into(),
                "12".into(),
                "--".into(),
                "-all".into(),
                "passed".into(),
            ],
            || panic!("stdin must not be read without --stdin"),
        )
        .unwrap();
        assert_eq!(
            parsed,
            NotificationSendArgs {
                title: Some("Tests".into()),
                body: "-all passed".into(),
                mode: "native".into(),
                tone: "success".into(),
                sound: Some(false),
                timeout_ms: 12_000,
            }
        );
    }

    #[test]
    fn notification_send_reads_stdin_only_when_requested() {
        let parsed =
            parse_notification_send(vec!["--stdin".into()], || Ok("hello\n".into())).unwrap();
        assert_eq!(parsed.body, "hello\n");

        let error =
            parse_notification_send(vec!["--stdin".into(), "also-an-argument".into()], || {
                Ok("stdin".into())
            })
            .unwrap_err();
        assert!(error.contains("either --stdin or a message"));
    }

    #[test]
    fn notification_send_rejects_invalid_enums_and_timeouts() {
        assert!(
            parse_notification_send(
                vec!["--mode".into(), "carrier-pigeon".into(), "hello".into()],
                || unreachable!(),
            )
            .unwrap_err()
            .contains("invalid notification mode")
        );
        assert!(
            parse_notification_send(
                vec!["--timeout".into(), "31".into(), "hello".into()],
                || unreachable!(),
            )
            .unwrap_err()
            .contains("between 1 and 30")
        );
    }

    #[test]
    fn notification_socket_config_expands_home_and_relative_paths() {
        let home = Path::new("/tmp/qmux-cli-home");
        assert_eq!(
            resolve_notification_socket_path(
                Path::new("/tmp/qmux-cli-home/config"),
                Path::new("~/run/qmux.sock"),
                Some(home),
            ),
            PathBuf::from("/tmp/qmux-cli-home/run/qmux.sock")
        );
        assert_eq!(
            resolve_notification_socket_path(
                Path::new("/tmp/qmux-cli-home/config"),
                Path::new("run/qmux.sock"),
                Some(home),
            ),
            PathBuf::from("/tmp/qmux-cli-home/config/run/qmux.sock")
        );
    }
}
