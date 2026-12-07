use std::path::PathBuf;

/// Return the process image and its arguments after argv[0], excluding the environment.
pub fn macos_command(pid: u32) -> Option<(PathBuf, Vec<String>)> {
    use std::{ffi::OsStr, os::unix::ffi::OsStrExt};
    let mut path = [0u8; 4096];
    let n = unsafe { libc::proc_pidpath(pid as i32, path.as_mut_ptr().cast(), path.len() as u32) };
    if n <= 0 {
        return None;
    }
    let exe = PathBuf::from(OsStr::from_bytes(&path[..n as usize]));
    let mut mib = [libc::CTL_KERN, libc::KERN_PROCARGS2, pid as i32];
    let mut size = 0usize;
    unsafe {
        if libc::sysctl(
            mib.as_mut_ptr(),
            3,
            std::ptr::null_mut(),
            &mut size,
            std::ptr::null_mut(),
            0,
        ) != 0
            || size > 4 * 1024 * 1024
        {
            return None;
        }
    }
    let mut buf = vec![0; size];
    unsafe {
        if libc::sysctl(
            mib.as_mut_ptr(),
            3,
            buf.as_mut_ptr().cast(),
            &mut size,
            std::ptr::null_mut(),
            0,
        ) != 0
        {
            return None;
        }
    }
    buf.truncate(size);
    let count = i32::from_ne_bytes(buf.get(..4)?.try_into().ok()?);
    if !(1..=4096).contains(&count) {
        return None;
    }
    let path_end = 4 + buf.get(4..)?.iter().position(|b| *b == 0)?;
    let start = path_end + buf[path_end..].iter().position(|b| *b != 0)?;
    let args = buf[start..]
        .split(|b| *b == 0)
        .skip(1)
        .take(count as usize - 1)
        .map(|s| String::from_utf8(s.to_vec()).ok())
        .collect::<Option<Vec<_>>>()?;
    (args.len() == count as usize - 1).then_some((exe, args))
}
