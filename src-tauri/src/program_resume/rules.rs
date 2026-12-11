//! Local executable and argument policy for authenticated OSC 7577 reports.
use crate::config::{CustomResumeRule, QmuxConfig};
use crate::launch_path::resolve_binary;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};

struct Builtin {
    id: &'static str,
    command: &'static str,
    selector: &'static str,
    configured: fn(&QmuxConfig) -> String,
}

const BUILTINS: &[Builtin] = &[
    Builtin {
        id: "claude",
        command: "claude",
        selector: "--resume",
        configured: QmuxConfig::claude_binary,
    },
    Builtin {
        id: "codex",
        command: "codex",
        selector: "resume",
        configured: QmuxConfig::codex_binary,
    },
    Builtin {
        id: "opencode",
        command: "opencode",
        selector: "--session",
        configured: QmuxConfig::opencode_binary,
    },
    Builtin {
        id: "grok",
        command: "grok",
        selector: "--resume",
        configured: QmuxConfig::grok_binary,
    },
    Builtin {
        id: "muse",
        command: "muse",
        selector: "resume",
        configured: QmuxConfig::muse_binary,
    },
    Builtin {
        id: "pi",
        command: "pi",
        selector: "--session",
        configured: QmuxConfig::pi_binary,
    },
    Builtin {
        id: "cursor",
        command: "cursor-agent",
        selector: "--resume",
        configured: QmuxConfig::cursor_binary,
    },
    Builtin {
        id: "devin",
        command: "devin",
        selector: "--resume",
        configured: QmuxConfig::devin_binary,
    },
    Builtin {
        id: "antigravity",
        command: "agy",
        selector: "--conversation",
        configured: QmuxConfig::antigravity_binary,
    },
    Builtin {
        id: "fx",
        command: "fx",
        selector: "--resume",
        configured: QmuxConfig::fx_binary,
    },
];

fn executable(path: &Path) -> Option<PathBuf> {
    if !path.is_absolute() {
        return None;
    }
    let path = path.canonicalize().ok()?;
    let meta = path.metadata().ok()?;
    (meta.is_file() && meta.permissions().mode() & 0o111 != 0).then_some(path)
}

fn configured(config: &QmuxConfig, rule: &Builtin) -> Option<PathBuf> {
    let binary = (rule.configured)(config);
    executable(&resolve_binary(&binary)?)
}

fn reported_matches(name: &str, bare: &str, expected: &Path) -> bool {
    name == bare || executable(Path::new(name)).as_deref() == Some(expected)
}

// A CLI installed as a Node shebang script runs under the interpreter's process
// image. Require both the known interpreter and its actual first script argument.
fn application_args<'a>(expected: &Path, owner: &Path, args: &'a [String]) -> Option<&'a [String]> {
    if expected == owner {
        return Some(args);
    }
    let (script, rest) = args.split_first()?;
    if executable(Path::new(script)).as_deref() != Some(expected) {
        return None;
    }
    let node = resolve_binary("node").and_then(|p| executable(&p))?;
    (owner == node).then_some(rest)
}

pub(crate) fn owner_adapter(
    config: &QmuxConfig,
    owner_executable: &Path,
    owner_args: &[String],
) -> Option<&'static str> {
    let owner = executable(owner_executable)?;
    BUILTINS.iter().find_map(|rule| {
        let expected = configured(config, rule)?;
        application_args(&expected, &owner, owner_args).map(|_| rule.id)
    })
}

/// A matching string in prompt text or another option's value is not a
/// managed-session binding. Only use a leading selector for this exact
/// executable/adapter, followed by options whose arity we understand.
pub(super) fn owner_matches_session(
    config: &QmuxConfig,
    adapter: &str,
    session: &str,
    exe: &Path,
    owner_args: &[String],
) -> bool {
    let Some(rule) = BUILTINS.iter().find(|rule| rule.id == adapter) else {
        return false;
    };
    let Some((expected, owner)) = configured(config, rule).zip(executable(exe)) else {
        return false;
    };
    let Some(app_args) = application_args(&expected, &owner, owner_args) else {
        return false;
    };
    fn strip_fx_prompt<'a>(adapter: &str, rest: &'a [String]) -> &'a [String] {
        if adapter == "fx"
            && let Some(sep) = rest.iter().position(|arg| arg == "--")
        {
            &rest[..sep]
        } else {
            rest
        }
    }
    if let Some([selector, value, rest @ ..]) = Some(app_args)
        && selector == rule.selector
        && value == session
        && session_id(config, rule, session)
        && flags(config, rule, strip_fx_prompt(rule.id, rest), None).is_some()
    {
        return true;
    }
    if rule.id == "fx"
        && let Some((first, rest)) = app_args.split_first()
        && let Some(value) = first.strip_prefix("--resume=")
    {
        return value == session
            && session_id(config, rule, session)
            && flags(config, rule, strip_fx_prompt(rule.id, rest), None).is_some();
    }
    false
}

fn identifier(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id.as_bytes()[0].is_ascii_alphanumeric()
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

fn uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}

fn pi_profile_path(config: &QmuxConfig, path: &Path, sessions: bool) -> bool {
    if !path.is_absolute()
        || path
            .components()
            .any(|c| c == std::path::Component::ParentDir)
    {
        return false;
    }
    let Ok(real) = path.canonicalize() else {
        return false;
    };
    let default = dirs::home_dir().map(|p| p.join(".pi/agent"));
    default
        .iter()
        .chain(&config.adapters.program_resume.pi_profile_dirs)
        .any(|root| {
            if !root.is_absolute() {
                return false;
            }
            let Ok(profile) = root.canonicalize() else {
                return false;
            };
            if sessions {
                // Keep the boundary at the trusted profile even if its sessions
                // directory is replaced with a symlink to a different location.
                path.starts_with(root.join("sessions"))
                    && real.starts_with(profile.join("sessions"))
            } else {
                path == root && real == profile
            }
        })
}

fn session_id(config: &QmuxConfig, rule: &Builtin, id: &str) -> bool {
    if rule.id == "pi" && Path::new(id).is_absolute() {
        let path = Path::new(id);
        return path.extension().and_then(|ext| ext.to_str()) == Some("jsonl")
            && path.is_file()
            && pi_profile_path(config, path, true);
    }
    if rule.id == "fx" {
        return crate::adapters::fx::valid_fx_session_id(id).is_some();
    }
    if matches!(rule.id, "claude" | "codex" | "pi" | "cursor" | "muse") {
        uuid(id)
    } else {
        identifier(id)
    }
}

fn flag_values(config: &QmuxConfig, adapter: &str, args: &[String]) -> Option<usize> {
    let flag = args.first()?.as_str();
    let value = || args.get(1).map(String::as_str);
    match (adapter, flag) {
        (
            "pi",
            "--no-extensions"
            | "--no-skills"
            | "--no-prompt-templates"
            | "--no-themes"
            | "--no-tools"
            | "--no-context-files"
            | "-ne"
            | "-ns"
            | "-nt"
            | "-np"
            | "-nc",
        )
        | ("devin", "--respect-workspace-trust")
        | ("fx", "--ask" | "--auto" | "--fast" | "--no-fast" | "--ultrafast" | "--no-ultrafast") => {
            Some(0)
        }
        ("fx", "--permission-mode") if matches!(value()?, "ask" | "auto") => Some(1),
        ("fx", "--effort")
            if matches!(
                value()?,
                "auto" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max"
            ) =>
        {
            Some(1)
        }
        ("fx", "--provider") if identifier(value()?) => Some(1),
        ("pi", "--agent-dir" | "--session-dir")
            if {
                let path = Path::new(value()?);
                path.is_dir() && pi_profile_path(config, path, flag == "--session-dir")
            } =>
        {
            Some(1)
        }
        ("pi", "--tools" | "-t" | "--exclude-tools" | "-xt")
            if value()?.split(',').all(identifier) =>
        {
            Some(1)
        }
        ("pi", "--thinking")
            if matches!(
                value()?,
                "off" | "minimal" | "low" | "medium" | "high" | "xhigh"
            ) =>
        {
            Some(1)
        }
        ("claude", "--permission-mode")
            if matches!(value()?, "default" | "plan" | "dontAsk" | "auto") =>
        {
            Some(1)
        }
        ("codex", "--sandbox") if matches!(value()?, "read-only" | "workspace-write") => Some(1),
        ("claude", "--effort") | ("muse", "--reasoning-effort")
            if matches!(value()?, "low" | "medium" | "high" | "xhigh" | "max") =>
        {
            Some(1)
        }
        ("cursor", "--mode") if matches!(value()?, "plan" | "ask") => Some(1),
        ("codex", "--ask-for-approval") if matches!(value()?, "untrusted" | "on-request") => {
            Some(1)
        }
        (_, "--model")
            if value()?.split('/').all(|part| {
                !part.is_empty()
                    && part.len() <= 128
                    && part.as_bytes()[0].is_ascii_alphanumeric()
                    && part.bytes().all(|b| {
                        b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':')
                    })
            }) =>
        {
            Some(1)
        }
        _ => None,
    }
}

// The managed launcher regenerates its observer arguments, including a new
// private Claude settings filename. Never replay plugin paths from a report.
struct LaunchContext<'a> {
    config: &'a QmuxConfig,
    cwd: &'a Path,
    pane_id: Option<&'a str>,
}

impl LaunchContext<'_> {
    fn observer_or_directory(&self, rule: &Builtin, args: &[String]) -> bool {
        let [flag, value, ..] = args else {
            return false;
        };
        let path = Path::new(value);
        if !path.is_absolute() {
            return false;
        }
        match (rule.id, flag.as_str()) {
            ("pi", "--extension") => path == self.config.pi_extension_dir.join("index.js"),
            ("claude", "--plugin-dir") => path == self.config.claude_plugin_dir,
            ("claude", "--settings") => self.claude_hook_settings(path),
            ("grok", "--cwd") | ("cursor", "--workspace") | ("codex", "--cd") => {
                path.canonicalize().ok().as_deref() == Some(self.cwd)
            }
            _ => false,
        }
    }

    fn claude_hook_settings(&self, path: &Path) -> bool {
        use std::io::Read;
        use std::os::unix::fs::MetadataExt;
        let Some(pane_id) = self.pane_id else {
            return false;
        };
        let hooks_dir = self.config.workspace_root.join(".qmux/hooks");
        if path.parent() != Some(&hooks_dir) {
            return false;
        }
        let Some(nonce) = path
            .file_stem()
            .and_then(|s| s.to_str())
            .and_then(|s| s.strip_prefix(pane_id))
            .and_then(|s| s.strip_prefix('-'))
        else {
            return false;
        };
        if path.extension().and_then(|s| s.to_str()) != Some("json")
            || nonce.len() != 32
            || !nonce.bytes().all(|b| b.is_ascii_hexdigit())
        {
            return false;
        }
        // A user-provided --settings can also contain sandbox/permission
        // restrictions. Only a qmux hook-only file may be omitted.
        use std::os::unix::fs::OpenOptionsExt;
        let Ok(file) = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(path)
        else {
            return false;
        };
        let Ok(meta) = file.metadata() else {
            return false;
        };
        if !meta.is_file()
            || meta.uid() != unsafe { libc::geteuid() }
            || meta.mode() & 0o077 != 0
            || meta.len() > 65536
        {
            return false;
        }
        serde_json::from_reader::<_, serde_json::Value>(file.take(65537))
            .ok()
            .and_then(|v| {
                v.as_object()
                    .map(|obj| obj.len() == 1 && obj.get("hooks").is_some_and(|h| h.is_object()))
            })
            .unwrap_or(false)
    }
}

fn flags<'a>(
    config: &QmuxConfig,
    rule: &Builtin,
    mut args: &'a [String],
    context: Option<&LaunchContext<'_>>,
) -> Option<Vec<&'a [String]>> {
    let mut flags: Vec<&[String]> = Vec::new();
    let mut saw_selector = false;
    let mut saw_positional = false;
    while let Some(flag) = args.first() {
        if context.is_some() && flag == "--" {
            if rule.id == "pi" {
                return None;
            }
            break;
        }
        if context.is_some()
            && !saw_selector
            && flag == rule.selector
            && args
                .get(1)
                .is_some_and(|next| session_id(config, rule, next))
        {
            saw_selector = true;
            args = &args[2..];
            continue;
        }
        if context.is_some() && rule.id == "fx" {
            if !saw_selector {
                if let Some(value) = flag
                    .strip_prefix("--resume=")
                    .or_else(|| flag.strip_prefix("-r="))
                {
                    if value == "last" || session_id(config, rule, value) {
                        saw_selector = true;
                        args = &args[1..];
                        continue;
                    }
                    return None;
                }
                if matches!(flag.as_str(), "-r" | "--resume") {
                    if let Some(next) = args.get(1)
                        && !next.starts_with('-')
                    {
                        if next == "last" || session_id(config, rule, next) {
                            saw_selector = true;
                            args = &args[2..];
                            continue;
                        }
                        return None;
                    }
                    saw_selector = true;
                    args = &args[1..];
                    continue;
                }
                if matches!(flag.as_str(), "-c" | "--continue") {
                    saw_selector = true;
                    args = &args[1..];
                    continue;
                }
                if flag == "session" && args.get(1).map(String::as_str) == Some("resume") {
                    saw_selector = true;
                    if let Some(next) = args.get(2)
                        && !next.starts_with('-')
                    {
                        if next == "last" || session_id(config, rule, next) {
                            args = &args[3..];
                            continue;
                        }
                        return None;
                    }
                    args = &args[2..];
                    continue;
                }
            }
            if !flag.starts_with('-') {
                if !saw_selector
                    && !saw_positional
                    && matches!(
                        flag.as_str(),
                        "ask"
                            | "pr"
                            | "issue"
                            | "sessions"
                            | "session"
                            | "login"
                            | "logout"
                            | "provider"
                            | "models"
                            | "teams"
                            | "credits"
                            | "balance"
                            | "usage"
                            | "status"
                            | "doctor"
                            | "mcp"
                            | "hook"
                            | "slack"
                            | "permissions"
                            | "workspace"
                            | "config"
                            | "theme"
                            | "upgrade"
                            | "update"
                            | "acp"
                            | "completion"
                            | "help"
                    )
                {
                    return None;
                }
                saw_positional = true;
                // Interactive `fx` accepts a trailing positional prompt; skip it
                // when validating the live owner invocation.
                args = &args[1..];
                continue;
            }
        }
        if let Some(ctx) = context {
            if rule.id == "pi" && !flag.starts_with(['-', '@']) {
                if matches!(
                    flag.as_str(),
                    "install" | "uninstall" | "remove" | "update" | "list" | "config" | "auth"
                ) {
                    return None;
                }
                // Pi takes positional prompts and continues parsing later flags.
                args = &args[1..];
                continue;
            }
            if ctx.observer_or_directory(rule, args) {
                args = &args[2..];
                continue;
            }
            if rule.id == "opencode"
                && args.len() == 1
                && Path::new(flag).is_absolute()
                && Path::new(flag).canonicalize().ok().as_deref() == Some(ctx.cwd)
            {
                break;
            }
        }
        if rule.id == "pi"
            && matches!(flag.as_str(), "-e" | "--extension")
            && args.get(1).is_some_and(|v| {
                Path::new(v).is_absolute()
                    && Path::new(v) == config.pi_extension_dir.join("index.js")
            })
        {
            // qmux's observer is provisioned by the managed launcher.
            args = &args[2..];
            continue;
        }
        let n = flag_values(config, rule.id, args)? + 1;
        if flags.iter().any(|prior| prior[0] == *flag) {
            return None;
        }
        flags.push(&args[..n]);
        args = &args[n..];
    }
    Some(flags)
}

fn custom_matches(rule: &CustomResumeRule, args: &[String], cwd: &Path) -> bool {
    rule.args == args
        && rule.directory.as_ref().is_none_or(|dir| {
            dir.is_absolute() && dir.canonicalize().is_ok_and(|root| cwd.starts_with(root))
        })
}

fn validate_inner(
    config: &QmuxConfig,
    argv: &[String],
    cwd: &Path,
    owner: Option<(&Path, &[String])>,
    pane_id: Option<&str>,
) -> Option<Vec<String>> {
    let settings = &config.adapters.program_resume;
    if !settings.enabled || !cwd.is_absolute() || !cwd.is_dir() {
        return None;
    }
    let cwd = cwd.canonicalize().ok()?;
    let (name, args) = argv.split_first()?;
    for rule in BUILTINS {
        if !Path::new(name).is_absolute() && name != rule.command {
            continue;
        }
        let Some(expected) = configured(config, rule) else {
            continue;
        };
        if !reported_matches(name, rule.command, &expected) {
            continue;
        }
        if settings.disabled_adapters.iter().any(|id| id == rule.id) {
            return None;
        }
        // Pi reports profile/session directories before its session selector.
        let mut selector_at = 0;
        if rule.id == "pi" {
            while args
                .get(selector_at)
                .is_some_and(|s| matches!(s.as_str(), "--agent-dir" | "--session-dir"))
            {
                selector_at += 2;
            }
        }
        let (session, after_selector) =
            if args.get(selector_at).map(String::as_str) == Some(rule.selector) {
                (args.get(selector_at + 1)?.as_str(), selector_at + 2)
            } else if rule.id == "fx"
                && let Some(value) = args
                    .get(selector_at)
                    .and_then(|arg| arg.strip_prefix("--resume="))
            {
                (value, selector_at + 1)
            } else {
                return None;
            };
        if !session_id(config, rule, session) {
            return None;
        }
        let report_flags: Vec<_> = args[..selector_at]
            .iter()
            .chain(&args[after_selector..])
            .cloned()
            .collect();
        let reported = flags(config, rule, &report_flags, None)?;
        let kept = if let Some((owner, owner_args)) = owner {
            let context = LaunchContext {
                config,
                cwd: &cwd,
                pane_id,
            };
            let mut observed = flags(
                config,
                rule,
                application_args(&expected, owner, owner_args)?,
                Some(&context),
            )?;
            // A report may omit scoped flags. Rebuild them from the actual
            // invocation, rejecting flags or values the owner never used.
            for flag in reported {
                if observed.contains(&flag) {
                    continue;
                }
                // Pi reports profile directories set via environment as flags.
                // Only roots approved independently of its report reach here.
                if rule.id == "pi"
                    && matches!(flag[0].as_str(), "--agent-dir" | "--session-dir")
                    && !observed.iter().any(|other| other[0] == flag[0])
                {
                    observed.push(flag);
                } else {
                    return None;
                }
            }
            observed
        } else {
            reported
        };
        let mut result = vec![
            expected.to_str()?.to_owned(),
            rule.selector.to_owned(),
            session.to_owned(),
        ];
        result.extend(kept.into_iter().flatten().cloned());
        return Some(result);
    }
    for rule in &settings.custom_rules {
        let Some(expected) = executable(&rule.executable) else {
            continue;
        };
        if !reported_matches(name, rule.executable.file_name()?.to_str()?, &expected)
            || !custom_matches(rule, args, &cwd)
        {
            continue;
        }
        if let Some((owner, _)) = owner
            && owner != expected
        {
            continue;
        }
        let mut result = vec![expected.to_str()?.to_owned()];
        result.extend_from_slice(args);
        return Some(result);
    }
    None
}

#[cfg(test)]
fn validate(
    config: &QmuxConfig,
    argv: &[String],
    cwd: &Path,
    owner_executable: &Path,
    owner_args: &[String],
) -> Option<Vec<String>> {
    let owner = executable(owner_executable)?;
    validate_inner(config, argv, cwd, Some((&owner, owner_args)), None)
}

pub(crate) fn validate_in_pane(
    config: &QmuxConfig,
    argv: &[String],
    cwd: &Path,
    owner_executable: &Path,
    owner_args: &[String],
    pane_id: &str,
) -> Option<Vec<String>> {
    let owner = executable(owner_executable)?;
    validate_inner(config, argv, cwd, Some((&owner, owner_args)), Some(pane_id))
}

pub(crate) fn revalidate(config: &QmuxConfig, argv: &[String], cwd: &Path) -> bool {
    validate_inner(config, argv, cwd, None, None).as_deref() == Some(argv)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{env, fs, os::unix::fs::symlink};

    const ID: &str = "a6802199-84ab-4591-8085-5c51128fb235";

    fn config() -> QmuxConfig {
        serde_json::from_value(json!({
            "workspaceRoot": "/tmp",
            "socketPath": "/tmp/qmux.sock",
            "adapters": { "pi": { "binary": env::current_exe().unwrap() } }
        }))
        .unwrap()
    }

    fn args(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn positional_session_selector_does_not_bind_a_sibling() {
        let config = config();
        let exe = env::current_exe().unwrap();
        let matches =
            |arguments: &[&str]| owner_matches_session(&config, "pi", ID, &exe, &args(arguments));
        assert!(matches(&["--session", ID, "--no-extensions"]));
        assert!(!matches(&["--", "--session", ID]));
        assert!(!matches(&["--", "--resume", ID]));
        assert!(!matches(&["--model", "--session", ID]));
        assert!(!matches(&["--resume", ID]));
        assert!(!matches(&["--session", ID, "--session", ID]));
    }

    #[test]
    fn observed_restrictions_survive_partial_reports() {
        let mut config = config();
        let exe = env::current_exe().unwrap();
        let cwd = exe.parent().unwrap();
        let report = args(&["pi", "--session", ID]);
        let owner = args(&["--no-extensions", "--tools", "read,grep"]);
        let validated = validate(&config, &report, cwd, &exe, &owner).unwrap();
        assert_eq!(
            validated[1..],
            args(&["--session", ID, "--no-extensions", "--tools", "read,grep"])
        );
        assert!(revalidate(&config, &validated, cwd));
        config
            .adapters
            .program_resume
            .disabled_adapters
            .push("pi".into());
        assert!(!revalidate(&config, &validated, cwd));
    }

    #[test]
    fn rejects_unknown_options_and_changed_owner_or_flags() {
        let config = config();
        let exe = env::current_exe().unwrap();
        let cwd = exe.parent().unwrap();
        let report = args(&["pi", "--session", ID]);
        assert!(validate(&config, &report, cwd, Path::new("/bin/sh"), &[]).is_none());
        for invalid in [
            &["--extension", "code.js"][..],
            &["--print"],
            &["--model"],
            &["--tools", "--extension"],
        ] {
            assert!(validate(&config, &report, cwd, &exe, &args(invalid)).is_none());
        }
        assert!(
            validate(
                &config,
                &args(&["pi", "--session", ID, "--model", "opus"]),
                cwd,
                &exe,
                &[]
            )
            .is_none()
        );
        for invalid in ["--help", "../session", "/tmp/session.json", "x"] {
            assert!(
                validate(
                    &config,
                    &args(&["pi", "--session", invalid]),
                    cwd,
                    &exe,
                    &[]
                )
                .is_none()
            );
        }
    }

    #[test]
    fn custom_commands_require_an_explicit_literal_rule_and_canonical_directory() {
        let mut config = config();
        let exe = executable(Path::new("/bin/sh")).unwrap();
        let dir = env::temp_dir().join(format!("qmux-resume-rule-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let link = dir.join("outside");
        symlink("/", &link).unwrap();
        let report = vec![exe.to_str().unwrap().to_owned(), "-i".to_owned()];
        assert!(validate(&config, &report, &dir, &exe, &[]).is_none());
        config
            .adapters
            .program_resume
            .custom_rules
            .push(CustomResumeRule {
                executable: exe.clone(),
                args: vec!["-i".to_owned()],
                directory: Some(dir.clone()),
            });
        assert!(validate(&config, &report, &dir, &exe, &[]).is_some());
        assert!(validate(&config, &report, &link, &exe, &[]).is_none());
        assert!(!revalidate(
            &config,
            &args(&[exe.to_str().unwrap(), "-c", "echo"]),
            &dir
        ));
        fs::remove_file(&link).unwrap();
        fs::remove_dir(&dir).unwrap();
    }

    #[test]
    fn validates_pi_native_profile_report_and_original_session_file_and_prompt() {
        let mut config = config();
        let exe = env::current_exe().unwrap();
        let profile = env::temp_dir().join(format!("qmux-pi-profile-{}", std::process::id()));
        let sessions = profile.join("sessions");
        fs::create_dir_all(&sessions).unwrap();
        let session = sessions.join(format!("started_{ID}.jsonl"));
        fs::write(&session, format!(r#"{{"type":"session","id":"{ID}"}}"#)).unwrap();
        let profile_arg = profile.to_str().unwrap();
        let dir_arg = sessions.to_str().unwrap();
        let owner = args(&[
            "--session",
            session.to_str().unwrap(),
            "initial prompt",
            "-t",
            "read,grep",
            "--no-extensions",
        ]);
        let report = args(&[
            "pi",
            "--agent-dir",
            profile_arg,
            "--session-dir",
            dir_arg,
            "--session",
            ID,
            "-t",
            "read,grep",
            "--no-extensions",
        ]);
        assert!(validate(&config, &report, &profile, &exe, &owner).is_none());
        config
            .adapters
            .program_resume
            .pi_profile_dirs
            .push(profile.clone());
        let validated = validate(&config, &report, &profile, &exe, &owner).unwrap();
        assert!(revalidate(&config, &validated, &profile));
        assert!(
            validated
                .windows(2)
                .any(|v| v == ["--agent-dir", profile_arg])
        );
        assert!(validated.windows(2).any(|v| v == ["-t", "read,grep"]));
        assert!(!validated.iter().any(|v| v == "initial prompt"));
        let from_file = args(&["pi", "--session", session.to_str().unwrap()]);
        let validated_file = validate(&config, &from_file, &profile, &exe, &owner).unwrap();
        assert!(revalidate(&config, &validated_file, &profile));
        fs::remove_file(&session).unwrap();
        symlink(&exe, &session).unwrap();
        assert!(!revalidate(&config, &validated_file, &profile));
        let plain = args(&["pi", "--session", ID]);
        assert!(
            validate(
                &config,
                &plain,
                &profile,
                &exe,
                &args(&["--", "--no-extensions"])
            )
            .is_none()
        );
        assert!(
            validate(
                &config,
                &plain,
                &profile,
                &exe,
                &args(&["review files", "--print"])
            )
            .is_none()
        );
        fs::remove_dir_all(profile).unwrap();
    }

    #[test]
    fn only_pane_owned_hook_settings_can_be_regenerated() {
        let mut config = config();
        let exe = env::current_exe().unwrap();
        config.adapters.pi.binary = None;
        config.adapters.claude.binary = Some(exe.display().to_string());
        let root = env::temp_dir().join(format!("qmux-resume-hooks-{}", std::process::id()));
        config.workspace_root = root.clone();
        let dir = root.join(".qmux/hooks");
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("pane-a-0123456789abcdef0123456789abcdef.json");
        fs::write(&path, r#"{"hooks":{}}"#).unwrap();
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        let report = args(&["claude", "--resume", ID]);
        let owner_args = args(&[
            "--settings",
            path.to_str().unwrap(),
            "--permission-mode",
            "auto",
            "--",
            "initial prompt",
        ]);
        let check = |pane| validate_in_pane(&config, &report, &root, &exe, &owner_args, pane);
        assert_eq!(
            &check("pane-a").unwrap()[1..],
            &args(&["--resume", ID, "--permission-mode", "auto"])
        );
        assert!(check("pane-b").is_none());
        fs::write(&path, r#"{"hooks":{},"permissions":{}}"#).unwrap();
        assert!(check("pane-a").is_none());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn emission_and_consumption_are_independent() {
        let config = config();
        let settings = config.adapters.program_resume;
        assert!(settings.enabled && settings.prefer_validated && !settings.emit);
        let settings: crate::config::ProgramResumeConfig =
            serde_json::from_value(json!({"emit": true, "preferValidated": false})).unwrap();
        assert!(settings.enabled && settings.emit && !settings.prefer_validated);
    }

    #[test]
    fn fx_resume_rules_accept_safe_flags_and_reject_privilege_widening() {
        let exe = env::current_exe().unwrap();
        let cwd = exe.parent().unwrap();
        let config: QmuxConfig = serde_json::from_value(json!({
            "workspaceRoot": "/tmp",
            "socketPath": "/tmp/qmux.sock",
            "adapters": { "fx": { "binary": exe } }
        }))
        .unwrap();

        let report = args(&["fx", "--resume", "_9oeLHZzk_fs5"]);
        let owner = args(&[
            "--resume=_9oeLHZzk_fs5",
            "--model",
            "gemini-4-neon",
            "--effort",
            "high",
            "--permission-mode",
            "auto",
            "--",
            "continue",
        ]);
        let validated = validate(&config, &report, cwd, &exe, &owner).unwrap();
        assert_eq!(
            validated[1..],
            args(&[
                "--resume",
                "_9oeLHZzk_fs5",
                "--model",
                "gemini-4-neon",
                "--effort",
                "high",
                "--permission-mode",
                "auto",
            ])
        );
        assert!(revalidate(&config, &validated, cwd));
        assert!(owner_matches_session(
            &config,
            "fx",
            "_9oeLHZzk_fs5",
            &exe,
            &args(&["--resume=_9oeLHZzk_fs5", "--effort", "high"])
        ));

        // Privilege-widening flags and flag-like session IDs must be rejected.
        for disallowed in [
            &["--full-access"][..],
            &["--yolo"][..],
            &["--permission-mode", "full-access"][..],
        ] {
            assert!(validate(&config, &report, cwd, &exe, &args(disallowed)).is_none());
        }
        assert!(
            validate(
                &config,
                &args(&["fx", "--resume", "--yolo"]),
                cwd,
                &exe,
                &[]
            )
            .is_none()
        );
        assert!(validate(&config, &args(&["fx", "--resume", "last"]), cwd, &exe, &[]).is_none());
        assert!(validate(&config, &report, cwd, &exe, &args(&["ask", "hello"])).is_none());
        assert!(
            validate(
                &config,
                &report,
                cwd,
                &exe,
                &args(&["session", "fork", "last"])
            )
            .is_none()
        );

        // Bare `fx --resume` picker launch and `--resume=<id>` OSC 7577 report both validate.
        let bare_resume = validate(&config, &report, cwd, &exe, &args(&["--resume"])).unwrap();
        assert_eq!(bare_resume[1..], args(&["--resume", "_9oeLHZzk_fs5"]));
        let eq_report = args(&["fx", "--resume=_9oeLHZzk_fs5"]);
        let from_eq = validate(&config, &eq_report, cwd, &exe, &owner).unwrap();
        assert_eq!(
            from_eq[1..],
            args(&[
                "--resume",
                "_9oeLHZzk_fs5",
                "--model",
                "gemini-4-neon",
                "--effort",
                "high",
                "--permission-mode",
                "auto",
            ])
        );
        // `owner_matches_session` matches `--resume=<id> -- <prompt>` as well.
        assert!(owner_matches_session(
            &config,
            "fx",
            "_9oeLHZzk_fs5",
            &exe,
            &args(&["--resume=_9oeLHZzk_fs5", "--effort", "high", "--", "hello"])
        ));
        // Interactive prompts containing subcommand words after a selector or first word pass.
        assert!(
            validate(
                &config,
                &report,
                cwd,
                &exe,
                &args(&["--resume", "_9oeLHZzk_fs5", "status"])
            )
            .is_some()
        );
        assert!(validate(&config, &report, cwd, &exe, &args(&["check", "status"])).is_some());
    }
}
