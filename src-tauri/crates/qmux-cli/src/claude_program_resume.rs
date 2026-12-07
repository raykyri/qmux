//! Best-effort, local Claude SessionStart reporting. Hook stdout belongs to Claude.
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::ffi::OsStr;
use std::fs::OpenOptions;
use std::io::Write;
use std::mem::MaybeUninit;
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

pub(super) fn emit(binary: &str, node: &str, settings: &str, plugin: &str, payload: &Value) {
    if [
        "QMUX_REMOTE",
        "TMUX",
        "STY",
        "SSH_CONNECTION",
        "SSH_CLIENT",
        "SSH_TTY",
    ]
    .iter()
    .any(|key| std::env::var_os(key).is_some())
    {
        return;
    }
    let Ok(token) = std::env::var("OSC7577_TOKEN") else {
        return;
    };
    let Some(session) = payload["session_id"].as_str() else {
        return;
    };
    if !valid_session(session)
        || !(22..=64).contains(&token.len())
        || !token
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
    {
        return;
    }
    let binary = Path::new(binary);
    if !binary.is_absolute() || binary.file_name() != Some(OsStr::new("claude")) {
        return;
    }
    let Ok(expected) = binary.canonicalize() else {
        return;
    };
    let Ok(mut tty) = OpenOptions::new()
        .write(true)
        .custom_flags(libc::O_NOCTTY | libc::O_NONBLOCK)
        .open("/dev/tty")
    else {
        return;
    };
    let foreground = unsafe { libc::tcgetpgrp(tty.as_raw_fd()) };
    if foreground <= 0 || foreground != unsafe { libc::getpgrp() } {
        return;
    }
    let node = Path::new(node)
        .canonicalize()
        .ok()
        .filter(|_| Path::new(node).is_absolute());
    let Some((pid, args)) = claude_ancestor(&expected, node.as_deref(), foreground as u32) else {
        return;
    };
    let Ok(time) = SystemTime::now().duration_since(UNIX_EPOCH) else {
        return;
    };
    let Some(flags) = resume_flags(&args, settings, plugin) else {
        return;
    };
    if session.contains(&token) || flags.iter().any(|arg| arg.contains(&token)) {
        return;
    }
    let _ = tty.write_all(frame(pid, time.as_secs(), session, &flags, &token).as_bytes());
}

fn valid_session(session: &str) -> bool {
    session.len() == 36
        && session.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

// Copy only known restriction/value pairs. A positional prompt is safe to omit
// after the explicit end-of-options marker. Unknown flags might be restrictions.
fn resume_flags<'a>(mut args: &'a [String], settings: &str, plugin: &str) -> Option<Vec<&'a str>> {
    let mut flags = Vec::new();
    let mut seen = std::collections::HashSet::new();
    while let Some(flag) = args.first().map(String::as_str) {
        if flag == "--" {
            break;
        }
        if !seen.insert(flag) {
            return None;
        }
        let value = args.get(1)?.as_str();
        match flag {
            "--settings" if !settings.is_empty() && value == settings => {}
            "--plugin-dir" if !plugin.is_empty() && value == plugin => {}
            "--resume" if valid_session(value) => {}
            "--model"
                if value.len() <= 128
                    && value.split('/').all(|part| {
                        part.as_bytes()
                            .first()
                            .is_some_and(u8::is_ascii_alphanumeric)
                            && part.bytes().all(|b| {
                                b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b':')
                            })
                    }) =>
            {
                flags.extend([flag, value])
            }
            "--permission-mode" if matches!(value, "default" | "plan" | "dontAsk" | "auto") => {
                flags.extend([flag, value])
            }
            "--effort" if matches!(value, "low" | "medium" | "high" | "xhigh" | "max") => {
                flags.extend([flag, value])
            }
            _ => return None,
        }
        args = &args[2..];
    }
    Some(flags)
}

fn frame(pid: u32, time: u64, session: &str, flags: &[&str], token: &str) -> String {
    let argv = ["claude", "--resume", session]
        .into_iter()
        .chain(flags.iter().copied())
        .map(|arg| STANDARD.encode(arg))
        .collect::<Vec<_>>()
        .join(",");
    let body = format!("pid={pid}:time={time}:argv={argv}");
    let mac = Sha256::new()
        .chain_update(body.as_bytes())
        .chain_update(b":")
        .chain_update(token.as_bytes())
        .finalize();
    format!("\x1b]7577;{body}:mac={mac:x}\x1b\\")
}

fn bsd_info(pid: u32) -> Option<libc::proc_bsdinfo> {
    let mut info = MaybeUninit::<libc::proc_bsdinfo>::uninit();
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    let n = unsafe {
        libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDTBSDINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    (n == size).then(|| unsafe { info.assume_init() })
}

fn claude_ancestor(
    expected: &Path,
    node: Option<&Path>,
    foreground: u32,
) -> Option<(u32, Vec<String>)> {
    let hook = bsd_info(std::process::id())?;
    let mut pid = hook.pbi_ppid;
    for _ in 0..32 {
        let info = bsd_info(pid)?;
        if pid <= 1
            || info.pbi_uid != hook.pbi_uid
            || info.e_tdev != hook.e_tdev
            || info.pbi_pgid != foreground
            || info.e_tpgid != foreground
        {
            return None;
        }
        let (image, mut args) = crate::process_command::macos_command(pid)?;
        if image == expected {
            return Some((pid, args));
        }
        if Some(image.as_path()) == node {
            let script = Path::new(args.first()?);
            if script.is_absolute() && script.canonicalize().ok().as_deref() == Some(expected) {
                args.remove(0);
                return Some((pid, args));
            }
            // An unrelated Node program sits between the hook and its apparent owner.
            return None;
        }
        pid = info.pbi_ppid;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allows_only_session_uuids() {
        assert!(valid_session("12345678-abcd-ABCD-9876-123456789abc"));
        for value in [
            "--help",
            "abc;touch xyz",
            "12345678-abcd-ABCD-9876-123456789ab\n",
        ] {
            assert!(!valid_session(value));
        }
    }

    #[test]
    fn preserves_known_restrictions_and_refuses_ambiguous_launches() {
        let args = [
            "--settings",
            "/hook.json",
            "--permission-mode",
            "plan",
            "--model",
            "model-2",
            "--",
            "private prompt",
        ]
        .map(String::from);
        assert_eq!(
            resume_flags(&args, "/hook.json", ""),
            Some(vec!["--permission-mode", "plan", "--model", "model-2"])
        );
        for args in [
            vec!["--print"],
            vec!["--settings", "/other"],
            vec!["--plugin-dir", "/other"],
            vec!["--permission-mode", "bypassPermissions"],
            vec!["--allowedTools", "Read"],
            vec!["--effort", "low", "--effort", "max"],
            vec!["--model", "-unsafe"],
        ] {
            assert!(
                resume_flags(
                    &args.into_iter().map(String::from).collect::<Vec<_>>(),
                    "/hook.json",
                    ""
                )
                .is_none()
            );
        }
    }

    #[test]
    fn signs_only_the_wire_body_and_separates_argument_boundaries() {
        let msg = frame(
            42,
            123,
            "12345678-abcd-ABCD-9876-123456789abc",
            &[],
            "dummy-token-replace-me",
        );
        assert_eq!(
            msg,
            "\x1b]7577;pid=42:time=123:argv=Y2xhdWRl,LS1yZXN1bWU=,MTIzNDU2NzgtYWJjZC1BQkNELTk4NzYtMTIzNDU2Nzg5YWJj:mac=99f72059bdd5273865f9ad7ab32d1525c6613bc45c1f5f4a4ea3c8cd7534b6d6\x1b\\"
        );
    }
}
