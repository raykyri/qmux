use crate::request_value_with_timeout;
use qmux_proto::PreparedShellAgentLaunch;
use serde_json::json;
use std::collections::BTreeMap;
use std::env;
use std::ffi::{CString, OsString};
use std::os::unix::ffi::OsStrExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::Command;

pub(crate) fn run(args: Vec<String>) -> Result<(), String> {
    match args.as_slice() {
        [] => match env::var("QMUX_RESTORE_AGENT_ID") {
            Ok(agent_id) => supervise(&agent_id),
            Err(_) => claim_and_exec(),
        },
        [child] if child == "--child" => claim_and_exec(),
        _ => Err("usage: qmux exec-restore".into()),
    }
}

fn supervise(agent_id: &str) -> Result<(), String> {
    let mut command = Command::new(env::current_exe().map_err(|e| e.to_string())?);
    command.args(["exec-restore", "--child"]);
    // The shell treats the supervisor and child as one foreground job. Only
    // the child should die on an interrupt so the supervisor can detach it.
    unsafe {
        libc::signal(libc::SIGINT, libc::SIG_IGN);
        libc::signal(libc::SIGQUIT, libc::SIG_IGN);
        command.pre_exec(|| {
            libc::signal(libc::SIGINT, libc::SIG_DFL);
            libc::signal(libc::SIGQUIT, libc::SIG_DFL);
            Ok(())
        });
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("restore helper: {e}"))?;
    let job_id = format!("restore-{}", child.id());
    let status = child.wait().map_err(|e| e.to_string())?;
    let _ = crate::request_silent(
        "agent.detach_pane",
        json!({
            "jobId":job_id, "agentId":agent_id,
        }),
    );
    std::process::exit(crate::exit_code_for_status(status))
}

fn claim_and_exec() -> Result<(), String> {
    let ticket = env::var("QMUX_RESTORE_TICKET").map_err(|_| "no pending restore")?;
    let reply = request_value_with_timeout(
        "pane.claim_restore",
        json!({
            "ticket": ticket, "pid": std::process::id(),
        }),
        std::time::Duration::from_secs(30),
    )?;
    let result = execute(reply);
    let _ = crate::request_silent(
        "pane.restore_exec_failed",
        json!({"pid":std::process::id()}),
    );
    result
}

fn execute(reply: serde_json::Value) -> Result<(), String> {
    #[derive(serde::Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Restore {
        launch: PreparedShellAgentLaunch,
        reported_name: String,
    }
    let Restore {
        launch,
        reported_name,
    } = serde_json::from_value(reply).map_err(|err| format!("invalid restore handoff: {err}"))?;
    if !Path::new(&launch.binary).is_absolute() {
        return Err("restore executable must be an absolute path".into());
    }
    env::set_current_dir(launch.cwd).map_err(|err| format!("restore directory: {err}"))?;
    if resolved_program(&reported_name).as_deref() != Some(Path::new(&launch.binary)) {
        return Err("executable in the restored shell differs from the trusted program".into());
    }
    let binary = CString::new(launch.binary).map_err(|_| "invalid restore executable")?;
    let mut args = vec![CString::new(reported_name).map_err(|_| "invalid restore program name")?];
    for arg in launch.args {
        args.push(CString::new(arg).map_err(|_| "invalid restore argument")?);
    }
    let mut envs: BTreeMap<OsString, OsString> = env::vars_os().collect();
    for entry in launch.envs {
        envs.insert(entry.key.into(), entry.value.into());
    }
    envs.remove(std::ffi::OsStr::new("QMUX_RESTORE_TICKET"));
    envs.remove(std::ffi::OsStr::new("QMUX_RESTORE_AGENT_ID"));
    envs.remove(std::ffi::OsStr::new("QMUX_USER_TOKEN"));
    let envs = envs
        .into_iter()
        .map(|(mut key, value)| {
            key.push("=");
            key.push(value);
            CString::new(key.as_os_str().as_bytes()).map_err(|_| "invalid restore environment")
        })
        .collect::<Result<Vec<_>, _>>()?;
    let pointers = |values: &[CString]| {
        values
            .iter()
            .map(|s| s.as_ptr())
            .chain(std::iter::once(std::ptr::null()))
            .collect::<Vec<_>>()
    };
    // execve retains the foreground PID and never interprets an ENOEXEC file as shell text.
    unsafe {
        libc::execve(
            binary.as_ptr(),
            pointers(&args).as_ptr(),
            pointers(&envs).as_ptr(),
        )
    };
    Err(format!(
        "restore exec failed: {}",
        std::io::Error::last_os_error()
    ))
}

fn resolved_program(name: &str) -> Option<PathBuf> {
    if name.contains('/') {
        return std::fs::canonicalize(name).ok();
    }
    let path = env::var_os("PATH").unwrap_or_else(|| "/usr/bin:/bin".into());
    env::split_paths(&path)
        .map(|dir| dir.join(name))
        .find(|file| {
            let Ok(path) = CString::new(file.as_os_str().as_bytes()) else {
                return false;
            };
            file.is_file() && unsafe { libc::access(path.as_ptr(), libc::X_OK) == 0 }
        })?
        .canonicalize()
        .ok()
}
