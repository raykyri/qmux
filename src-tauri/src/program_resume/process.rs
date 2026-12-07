use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
pub(super) struct Identity {
    pub pid: u32,
    pub start: u64,
    pub uid: u32,
    pub tty: u64,
}

struct Process {
    identity: Identity,
    parent: u32,
    foreground: bool,
}

#[cfg(target_os = "macos")]
fn process(pid: u32) -> Option<Process> {
    let mut info = std::mem::MaybeUninit::<libc::proc_bsdinfo>::uninit();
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
    if n != size {
        return None;
    }
    let i = unsafe { info.assume_init() };
    if i.pbi_status == 5 || i.pbi_ruid != i.pbi_uid {
        return None;
    }
    Some(Process {
        identity: Identity {
            pid: i.pbi_pid,
            start: i.pbi_start_tvsec * 1_000_000 + i.pbi_start_tvusec,
            uid: i.pbi_uid,
            tty: i.e_tdev as u64,
        },
        parent: i.pbi_ppid,
        foreground: i.e_tpgid > 0 && i.pbi_pgid == i.e_tpgid,
    })
}

#[cfg(target_os = "macos")]
pub(super) use qmux_cli::process_command::macos_command as command;

#[cfg(target_os = "linux")]
fn process(pid: u32) -> Option<Process> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let fields: Vec<_> = stat.rsplit_once(')')?.1.split_whitespace().collect();
    if *fields.first()? == "Z" {
        return None;
    }
    let status = std::fs::read_to_string(format!("/proc/{pid}/status")).ok()?;
    let mut uids = status
        .lines()
        .find_map(|l| l.strip_prefix("Uid:"))?
        .split_whitespace();
    let uid: u32 = uids.next()?.parse().ok()?;
    if uids.next()?.parse::<u32>().ok()? != uid {
        return None;
    }
    Some(Process {
        identity: Identity {
            pid,
            start: fields.get(19)?.parse().ok()?,
            uid,
            tty: fields.get(4)?.parse::<i32>().ok()? as u32 as u64,
        },
        parent: fields.get(1)?.parse().ok()?,
        foreground: fields.get(2)? == fields.get(5)? && *fields.get(5)? != "0",
    })
}
#[cfg(target_os = "linux")]
pub(super) fn command(pid: u32) -> Option<(PathBuf, Vec<String>)> {
    let exe = std::fs::read_link(format!("/proc/{pid}/exe")).ok()?;
    let buf = std::fs::read(format!("/proc/{pid}/cmdline")).ok()?;
    let args = buf
        .strip_suffix(&[0])?
        .split(|b| *b == 0)
        .skip(1)
        .map(|v| String::from_utf8(v.to_vec()).ok())
        .collect::<Option<_>>()?;
    Some((exe, args))
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
fn process(_: u32) -> Option<Process> {
    None
}
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(super) fn command(_: u32) -> Option<(PathBuf, Vec<String>)> {
    None
}

pub(super) fn identity(pid: u32) -> Option<Identity> {
    Some(process(pid)?.identity)
}
pub(super) fn lineage(root: Identity, pid: u32) -> Option<Vec<Identity>> {
    let mut chain = Vec::new();
    let mut next = pid;
    while next > 0 && chain.len() < 128 {
        let p = process(next)?;
        if p.identity.uid != root.uid || p.identity.tty != root.tty {
            return None;
        }
        chain.push(p.identity);
        if p.identity == root {
            return Some(chain);
        }
        next = p.parent;
    }
    None
}

pub(super) fn sample(pid: u32) -> Option<(Identity, bool)> {
    let p = process(pid)?;
    Some((p.identity, p.foreground))
}

#[cfg(target_os = "macos")]
pub(super) fn cwd(pid: u32) -> Option<PathBuf> {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
    let mut info = std::mem::MaybeUninit::<libc::proc_vnodepathinfo>::uninit();
    let size = std::mem::size_of::<libc::proc_vnodepathinfo>() as i32;
    let n = unsafe {
        libc::proc_pidinfo(
            pid as i32,
            libc::PROC_PIDVNODEPATHINFO,
            0,
            info.as_mut_ptr().cast(),
            size,
        )
    };
    if n != size {
        return None;
    }
    let info = unsafe { info.assume_init() };
    let raw = info.pvi_cdir.vip_path.as_flattened();
    let end = raw.iter().position(|c| *c == 0)?;
    let bytes: Vec<_> = raw[..end].iter().map(|c| *c as u8).collect();
    let path = PathBuf::from(OsStr::from_bytes(&bytes));
    path.is_absolute().then_some(path)
}
#[cfg(target_os = "linux")]
pub(super) fn cwd(pid: u32) -> Option<PathBuf> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok()
}
#[cfg(not(any(target_os = "linux", target_os = "macos")))]
pub(super) fn cwd(_: u32) -> Option<PathBuf> {
    None
}
