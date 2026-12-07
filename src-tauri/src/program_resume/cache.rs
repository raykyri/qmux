use super::Entry;
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs::{self, OpenOptions},
    io::{self, Read, Write},
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

fn directory(root: &Path) -> io::Result<PathBuf> {
    let parent = fs::metadata(root)?;
    if !parent.is_dir() || parent.uid() != unsafe { libc::geteuid() } || parent.mode() & 0o022 != 0
    {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "insecure resume workspace root",
        ));
    }
    let base = root.join(".qmux");
    for (dir, forbid) in [(&base, 0o022), (&base.join("program-resume"), 0o077)] {
        match fs::DirBuilder::new().mode(0o700).create(dir) {
            Ok(()) => {}
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
        let m = fs::symlink_metadata(dir)?;
        if !m.is_dir() || m.uid() != unsafe { libc::geteuid() } || m.mode() & forbid != 0 {
            return Err(io::Error::new(
                io::ErrorKind::PermissionDenied,
                "insecure resume directory",
            ));
        }
    }
    Ok(base.join("program-resume"))
}
fn path(root: &Path, id: &str) -> io::Result<PathBuf> {
    Ok(directory(root)?.join(format!("{:x}.json", Sha256::digest(id.as_bytes()))))
}
pub(super) fn erase(root: &Path, id: &str) -> io::Result<()> {
    let path = path(root, id)?;
    match fs::remove_file(&path) {
        Ok(()) => fs::File::open(path.parent().unwrap())?.sync_all(),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}
pub(super) fn save(root: &Path, id: &str, entries: &BTreeMap<u32, Entry>) -> io::Result<()> {
    if entries.is_empty() {
        return erase(root, id);
    }
    let path = path(root, id)?;
    let mut salt = [0; 8];
    getrandom::getrandom(&mut salt).map_err(|_| io::Error::other("random unavailable"))?;
    let tmp = path.with_extension(format!("{:x}.tmp", u64::from_ne_bytes(salt)));
    let mut file = OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp)?;
    let result = (|| {
        let bytes = serde_json::to_vec(entries)?;
        if bytes.len() > 8 * 1024 * 1024 {
            return Err(io::Error::other("resume cache size limit"));
        }
        file.write_all(&bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, &path)?;
        fs::File::open(path.parent().unwrap())?.sync_all()
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}
pub(super) fn take(root: &Path, id: &str) -> io::Result<BTreeMap<u32, Entry>> {
    let path = path(root, id)?;
    let mut nonce = [0; 16];
    getrandom::getrandom(&mut nonce).map_err(|_| io::Error::other("random unavailable"))?;
    let claimed = path.with_extension(format!("{:x}.claim", u128::from_ne_bytes(nonce)));
    match fs::rename(&path, &claimed) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Default::default()),
        Err(e) => return Err(e),
    }
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(&claimed);
    fs::remove_file(&claimed)?;
    fs::File::open(path.parent().unwrap())?.sync_all()?;
    let f = file?;
    let m = f.metadata()?;
    if !m.is_file()
        || m.uid() != unsafe { libc::geteuid() }
        || m.mode() & 0o077 != 0
        || m.len() > 8 * 1024 * 1024
    {
        return Err(io::Error::other("invalid resume cache"));
    }
    serde_json::from_reader(f.take(8 * 1024 * 1024)).map_err(io::Error::other)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_one_reader_can_claim_private_record_file() {
        let mut bytes = [0; 8];
        getrandom::getrandom(&mut bytes).unwrap();
        let root =
            std::env::temp_dir().join(format!("qmux-resume-cache-{:x}", u64::from_ne_bytes(bytes)));
        std::fs::DirBuilder::new()
            .mode(0o700)
            .create(&root)
            .unwrap();
        let entry = super::super::tests::entry(&[3, 2, 1], true);
        save(
            &root,
            "../untrusted/pane-id",
            &[(3, entry)].into_iter().collect(),
        )
        .unwrap();
        let file = path(&root, "../untrusted/pane-id").unwrap();
        assert_eq!(fs::metadata(&file).unwrap().mode() & 0o777, 0o600);
        assert_eq!(
            fs::metadata(file.parent().unwrap()).unwrap().mode() & 0o777,
            0o700
        );
        std::thread::scope(|scope| {
            let readers: Vec<_> = (0..2)
                .map(|_| scope.spawn(|| take(&root, "../untrusted/pane-id").unwrap().len()))
                .collect();
            let consumed: usize = readers.into_iter().map(|t| t.join().unwrap()).sum();
            assert_eq!(consumed, 1);
        });
        fs::remove_dir_all(&root).unwrap();
    }
}
