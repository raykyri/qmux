use super::*;

#[derive(Default, Serialize, Deserialize)]
pub(super) struct Checkpoint {
    pub(super) cursor: Cursor,
    pub(super) generation: u64,
    pub(super) source: String,
    #[serde(default)]
    pub(super) digest: Vec<u8>,
    #[serde(skip)]
    pub(super) verified: Option<VerifiedMirror>,
}

#[derive(PartialEq, Eq)]
struct MirrorStamp {
    device: u64,
    inode: u64,
    len: u64,
    mtime: (i64, i64),
    ctime: (i64, i64),
}
impl From<fs::Metadata> for MirrorStamp {
    fn from(meta: fs::Metadata) -> Self {
        Self {
            device: meta.dev(),
            inode: meta.ino(),
            len: meta.len(),
            mtime: (meta.mtime(), meta.mtime_nsec()),
            ctime: (meta.ctime(), meta.ctime_nsec()),
        }
    }
}
pub(super) struct VerifiedMirror {
    stamp: MirrorStamp,
    hash: Sha256,
}

// Read the prefix once on recovery (or an unexpected metadata change), then
// extend its hash incrementally. Normal frame commits never reread old history.
fn verify_prefix(file: &mut fs::File, checkpoint: &mut Checkpoint) -> Result<bool, String> {
    let stamp = MirrorStamp::from(file.metadata().map_err(|e| e.to_string())?);
    if stamp.len < checkpoint.cursor.offset {
        return Ok(false);
    }
    if checkpoint
        .verified
        .as_ref()
        .is_some_and(|verified| verified.stamp == stamp)
    {
        return Ok(true);
    }
    file.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut remaining = checkpoint.cursor.offset;
    let mut buffer = [0; 64 * 1024];
    while remaining > 0 {
        let n = remaining.min(buffer.len() as u64) as usize;
        file.read_exact(&mut buffer[..n])
            .map_err(|e| e.to_string())?;
        hash.update(&buffer[..n]);
        remaining -= n as u64;
    }
    if !checkpoint.digest.is_empty() && hash.clone().finalize()[..] != checkpoint.digest {
        return Ok(false);
    }
    // Legacy checkpoints lack a digest; retain their remote suffix check when
    // upgrading. Previously damaged bytes before that suffix are unknowable.
    if checkpoint.digest.is_empty() {
        let len = checkpoint.cursor.offset.min(256) as usize;
        file.seek(SeekFrom::Start(checkpoint.cursor.offset - len as u64))
            .map_err(|e| e.to_string())?;
        let mut anchor = vec![0; len];
        file.read_exact(&mut anchor).map_err(|e| e.to_string())?;
        if anchor != checkpoint.cursor.anchor {
            return Ok(false);
        }
    }
    if MirrorStamp::from(file.metadata().map_err(|e| e.to_string())?) != stamp {
        return Err("local transcript changed during verification".into());
    }
    checkpoint.digest = hash.clone().finalize().to_vec();
    checkpoint.verified = Some(VerifiedMirror { stamp, hash });
    Ok(true)
}

pub(super) fn recover(dir: &Path, binding: &Binding) -> Result<Checkpoint, String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join("checkpoint.json");
    let restart_without_cursor = || -> Result<Checkpoint, String> {
        let mut generation = 0;
        for entry in fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            if let Ok(value) = entry.file_name().to_string_lossy().parse::<u64>() {
                generation = generation.max(value);
            }
        }
        restart_checkpoint(
            &path,
            Checkpoint {
                generation,
                ..Default::default()
            },
        )
    };
    let mut checkpoint: Checkpoint = match fs::read(&path) {
        Ok(bytes) => match serde_json::from_slice(&bytes) {
            Ok(checkpoint) => checkpoint,
            Err(_) => return restart_without_cursor(),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return restart_without_cursor(),
        Err(e) => return Err(e.to_string()),
    };
    if !checkpoint.cursor.identity.is_empty() && checkpoint.digest.is_empty() {
        // Old checkpoints cannot attest to bytes before their 256-byte anchor.
        // Replay once on upgrade, including prefixes damaged by older clients.
        return restart_checkpoint(&path, checkpoint);
    }
    if !checkpoint.cursor.identity.is_empty() {
        let mut file = match OpenOptions::new()
            .read(true)
            .write(true)
            .custom_flags(libc::O_NOFOLLOW)
            .open(mirror(dir, &checkpoint, binding))
        {
            Ok(file) => file,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                return restart_checkpoint(&path, checkpoint);
            }
            Err(e) => return Err(e.to_string()),
        };
        if !verify_prefix(&mut file, &mut checkpoint)? {
            return restart_checkpoint(&path, checkpoint);
        }
        // Discard an uncommitted suffix left by a crash between data and cursor.
        file.set_len(checkpoint.cursor.offset)
            .map_err(|e| e.to_string())?;
        checkpoint.verified.as_mut().unwrap().stamp =
            MirrorStamp::from(file.metadata().map_err(|e| e.to_string())?);
    }
    Ok(checkpoint)
}

/// Forgets a checkpoint whose mirror can no longer back it. An empty cursor
/// identity never matches the remote file, so the next frame is a reset from
/// byte 0 and `accept` writes it to a fresh generation directory instead of
/// appending to (or failing on) the damaged mirror.
fn restart_checkpoint(path: &Path, damaged: Checkpoint) -> Result<Checkpoint, String> {
    let restarted = Checkpoint {
        cursor: Cursor::default(),
        generation: damaged.generation,
        source: damaged.source,
        ..Default::default()
    };
    save_json(path, &restarted)?;
    Ok(restarted)
}

pub(super) fn accept(
    dir: &Path,
    binding: &Binding,
    checkpoint: &mut Checkpoint,
    frame: Frame,
) -> Result<PathBuf, String> {
    if frame.session != binding.session
        || frame.data.len() > MAX_CHUNK
        || frame.start.checked_add(frame.data.len() as u64) != Some(frame.cursor.offset)
        || frame.cursor.anchor.len() != frame.cursor.offset.min(256) as usize
        || (frame.reset && frame.start != 0)
        || (!frame.reset
            && (frame.start != checkpoint.cursor.offset
                || frame.cursor.identity != checkpoint.cursor.identity))
    {
        return Err("invalid remote transcript frame".into());
    }
    let mut expected_anchor = if frame.reset {
        Vec::new()
    } else {
        checkpoint.cursor.anchor.clone()
    };
    expected_anchor.extend_from_slice(frame.data.as_bytes());
    let suffix = expected_anchor.len().saturating_sub(256);
    if expected_anchor[suffix..] != frame.cursor.anchor {
        return Err("invalid remote transcript anchor".into());
    }
    // Frames may end inside a JSON record. Persist the exact fragments; the
    // ordinary local tail only parses bytes through the last complete newline.
    let mut next = Checkpoint {
        cursor: frame.cursor,
        generation: checkpoint
            .generation
            .checked_add(u64::from(frame.reset))
            .ok_or("transcript generation exhausted")?,
        source: frame.path,
        ..Default::default()
    };
    let path = mirror(dir, &next, binding);
    fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
    let mut file = match OpenOptions::new()
        .create(frame.reset)
        .read(true)
        .write(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW)
        .open(&path)
    {
        Ok(file) => file,
        Err(e) if !frame.reset && e.kind() == std::io::ErrorKind::NotFound => {
            *checkpoint =
                restart_checkpoint(&dir.join("checkpoint.json"), std::mem::take(checkpoint))?;
            return Err("local transcript disappeared; restarting".into());
        }
        Err(e) => return Err(e.to_string()),
    };
    let mut hash = if frame.reset {
        Sha256::new()
    } else {
        if !verify_prefix(&mut file, checkpoint)? {
            *checkpoint =
                restart_checkpoint(&dir.join("checkpoint.json"), std::mem::take(checkpoint))?;
            return Err("local transcript prefix changed; restarting".into());
        }
        checkpoint.verified.as_ref().unwrap().hash.clone()
    };
    if !frame.data.is_empty() || frame.reset {
        file.set_len(frame.start).map_err(|e| e.to_string())?;
        file.seek(SeekFrom::Start(frame.start))
            .map_err(|e| e.to_string())?;
        file.write_all(frame.data.as_bytes())
            .and_then(|_| file.sync_all())
            .map_err(|e| e.to_string())?;
        hash.update(frame.data.as_bytes());
        next.digest = hash.clone().finalize().to_vec();
        next.verified = Some(VerifiedMirror {
            stamp: MirrorStamp::from(file.metadata().map_err(|e| e.to_string())?),
            hash,
        });
        if MirrorStamp::from(fs::symlink_metadata(&path).map_err(|e| e.to_string())?)
            != next.verified.as_ref().unwrap().stamp
        {
            return Err("local transcript pathname changed during commit".into());
        }
        save_json(&dir.join("checkpoint.json"), &next)?;
        *checkpoint = next;
    }
    Ok(path)
}
