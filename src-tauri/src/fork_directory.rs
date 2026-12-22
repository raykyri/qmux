//! Interactive forks may change their launch directory, never the source session.
use crate::host::Host;
use crate::state::AppState;
use crate::workspace::{WorkspaceScope, git_main_checkout, local_worktrees};
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
use std::ffi::CString;
use std::fs::{self, File};
use std::io;
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use tauri_plugin_dialog::DialogExt;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Choose,
    CreateEmpty,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    source_id: String,
    path: String,
    action: Action,
}

#[derive(Debug, Serialize)]
#[serde(untagged, rename_all_fields = "camelCase")]
pub enum LaunchError {
    Missing {
        missing_fork_directory: String,
        source_id: String,
        can_create: bool,
        worktree: bool,
        message: Option<String>,
    },
    Other(String),
}

impl From<String> for LaunchError {
    fn from(value: String) -> Self {
        Self::Other(value)
    }
}

// Only accept a repository whose Git inventory still identifies this exact
// checkout. Groups can contain unrelated projects, so their cwd is only a hint.
fn registered_main(
    original: &Path,
    candidates: impl IntoIterator<Item = PathBuf>,
) -> Option<PathBuf> {
    let mut checked = HashSet::new();
    let mut found = None;
    for candidate in candidates {
        if !checked.insert(candidate.clone()) || !candidate.is_dir() {
            continue;
        }
        let Some(trees) = local_worktrees(&candidate) else {
            continue;
        };
        if !trees
            .iter()
            .any(|tree| !tree.is_main && Path::new(&tree.path) == original)
        {
            continue;
        }
        let main = PathBuf::from(&trees.first()?.path);
        if found.as_ref().is_some_and(|other| other != &main) {
            return None;
        }
        found = Some(main);
    }
    let main = found?;
    (git_main_checkout(&Host::Local, main.to_str()?).ok()? == main).then_some(main)
}

// Pin every ancestor and create one leaf relative to the verified parent.
// Neither symlinks nor a competing mkdir can redirect or replace the target.
fn creation_parent(path: &Path) -> io::Result<(File, CString)> {
    let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
    let name = |value: &std::ffi::OsStr| CString::new(value.as_bytes()).map_err(|_| invalid());
    if !path.is_absolute()
        || path
            .as_os_str()
            .as_bytes()
            .split(|&c| c == b'/')
            .any(|p| p == b"." || p == b"..")
    {
        return Err(invalid());
    }
    let leaf = name(path.file_name().ok_or_else(invalid)?)?;
    let mut parent = File::open("/")?;
    for component in path.parent().ok_or_else(invalid)?.components().skip(1) {
        let Component::Normal(part) = component else {
            return Err(invalid());
        };
        let part = name(part)?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        // SAFETY: parent owns the directory fd and part is a single C string.
        let fd = unsafe { libc::openat(parent.as_raw_fd(), part.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: openat returned a new, exclusively owned file descriptor.
        parent = unsafe { File::from_raw_fd(fd) };
    }
    Ok((parent, leaf))
}

fn create_empty(path: &Path) -> io::Result<()> {
    let (parent, leaf) = creation_parent(path)?;
    // SAFETY: parent remains open and leaf contains only the last path component.
    if unsafe { libc::mkdirat(parent.as_raw_fd(), leaf.as_ptr(), 0o700) } != 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

pub fn resolve(
    state: &AppState,
    source_id: &str,
    original: &str,
    worktree: bool,
    recovery: Option<Recovery>,
    window: &tauri::Window,
) -> Result<Option<String>, LaunchError> {
    let path = Path::new(original);
    if path.is_dir() && recovery.is_none() {
        return Ok(None);
    }
    if worktree
        && recovery.is_none()
        && matches!(fs::symlink_metadata(path), Err(e) if e.kind() == io::ErrorKind::NotFound)
    {
        let groups = state.list_groups()?;
        let candidates = groups
            .into_iter()
            .filter(|g| g.scope == WorkspaceScope::Terminal && !g.is_remote())
            .flat_map(|g| g.base_repo.into_iter().chain([g.dir]))
            .map(PathBuf::from);
        let project = path
            .parent()
            .filter(|p| p.ends_with("worktrees"))
            .and_then(|p| p.parent())
            .filter(|p| p.ends_with(".qmux") || p.ends_with(".claude"))
            .and_then(Path::parent)
            .map(Path::to_path_buf);
        if let Some(main) = registered_main(path, project.into_iter().chain(candidates)) {
            return Ok(Some(main.display().to_string()));
        }
    }
    recover(source_id, original, worktree, recovery, || {
        let title = if worktree {
            "Choose a Git repository for the new worktree"
        } else {
            "Choose a folder for the fork"
        };
        window
            .dialog()
            .file()
            .set_parent(window)
            .set_title(title)
            .blocking_pick_folder()
            .map(|path| path.into_path().map_err(|e| e.to_string()))
            .transpose()
    })
}

fn recover(
    source_id: &str,
    original: &str,
    worktree: bool,
    recovery: Option<Recovery>,
    pick: impl FnOnce() -> Result<Option<PathBuf>, String>,
) -> Result<Option<String>, LaunchError> {
    if recovery
        .as_ref()
        .is_some_and(|r| r.source_id != source_id || r.path != original)
    {
        return Err("The source session changed. Start the fork again."
            .to_string()
            .into());
    }
    let path = Path::new(original);
    let missing =
        matches!(fs::symlink_metadata(path), Err(e) if e.kind() == io::ErrorKind::NotFound);
    let can_create = !worktree && missing && creation_parent(path).is_ok();
    let prompt = |message| LaunchError::Missing {
        missing_fork_directory: original.to_string(),
        source_id: source_id.to_string(),
        can_create,
        worktree,
        message,
    };
    match recovery.map(|r| r.action) {
        None => Err(prompt(None)),
        Some(Action::CreateEmpty) if can_create => {
            create_empty(path)
                .map_err(|e| prompt(Some(format!("Could not create the folder: {e}"))))?;
            Ok(Some(original.to_string()))
        }
        Some(Action::CreateEmpty) => Err(prompt(Some(
            "The folder can’t be created here. Choose another folder.".into(),
        ))),
        Some(Action::Choose) => {
            let selected = pick()
                .map_err(|e| prompt(Some(e)))?
                .ok_or_else(|| prompt(None))?;
            let selected = selected
                .canonicalize()
                .map_err(|e| prompt(Some(e.to_string())))?;
            let dir = selected
                .to_str()
                .filter(|_| selected.is_dir())
                .ok_or_else(|| prompt(Some("Choose an existing folder.".into())))?;
            if worktree {
                let main = git_main_checkout(&Host::Local, dir)
                    .map_err(|_| prompt(Some("Choose a folder in a Git repository.".into())))?;
                return Ok(Some(main.display().to_string()));
            }
            Ok(Some(dir.to_string()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;
    use std::process::Command;

    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "qmux-fork-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        dir.canonicalize().unwrap()
    }

    #[test]
    fn creates_only_an_absent_leaf_without_following_symlinks() {
        let root = scratch("create");
        let leaf = root.join("empty folder");
        create_empty(&leaf).unwrap();
        assert!(leaf.read_dir().unwrap().next().is_none());
        assert!(create_empty(&leaf).is_err());
        fs::write(root.join("file"), "keep").unwrap();
        assert!(create_empty(&root.join("file")).is_err());
        assert_eq!(fs::read(root.join("file")).unwrap(), b"keep");
        symlink(&leaf, root.join("link")).unwrap();
        symlink(root.join("missing"), root.join("dangling")).unwrap();
        for path in [
            "link/child",
            "dangling",
            "missing/child",
            "empty folder/../other",
        ] {
            assert!(create_empty(&root.join(path)).is_err());
        }
        assert!(!root.join("missing").exists());
        assert!(!leaf.join("child").exists());
        assert!(creation_parent(Path::new("relative")).is_err());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn recovery_is_explicit_and_bound_to_the_source_and_path() {
        let root = scratch("recover");
        let gone = root.join("deleted");
        let original = gone.to_str().unwrap();
        let request = |action| {
            Some(Recovery {
                source_id: "session".into(),
                path: original.into(),
                action,
            })
        };
        let ask = recover("session", original, false, None, || panic!()).unwrap_err();
        let json = serde_json::to_value(ask).unwrap();
        assert_eq!(json["missingForkDirectory"], original);
        assert_eq!(json["sourceId"], "session");
        assert_eq!(json["canCreate"], true);
        assert!(
            recover(
                "other",
                original,
                false,
                request(Action::CreateEmpty),
                || panic!()
            )
            .is_err()
        );
        assert!(
            recover(
                "session",
                original,
                true,
                request(Action::CreateEmpty),
                || panic!()
            )
            .is_err()
        );
        assert!(
            recover("session", original, false, request(Action::Choose), || Ok(
                None
            ))
            .is_err()
        );
        assert!(
            recover("session", original, true, request(Action::Choose), || Ok(
                Some(root.clone())
            ))
            .is_err()
        );
        assert_eq!(
            recover("session", original, false, request(Action::Choose), || Ok(
                Some(root.clone())
            ))
            .unwrap()
            .as_deref(),
            root.to_str()
        );
        assert!(!gone.exists());
        assert_eq!(
            recover(
                "session",
                original,
                false,
                request(Action::CreateEmpty),
                || panic!()
            )
            .unwrap()
            .as_deref(),
            Some(original)
        );
        assert!(gone.is_dir());
        assert!(
            recover(
                "session",
                original,
                false,
                request(Action::CreateEmpty),
                || panic!()
            )
            .is_err()
        );
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn main_checkout_requires_an_exact_worktree_registration() {
        let root = scratch("repo");
        let main = root.join("main");
        let linked = root.join("deleted");
        fs::create_dir(&main).unwrap();
        let git = |args: &[&str]| {
            let result = Command::new("git")
                .current_dir(&main)
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.org",
                    "-c",
                    "commit.gpgsign=false",
                    "-c",
                    "core.hooksPath=/dev/null",
                ])
                .args(args)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
        };
        git(&["init"]);
        git(&["commit", "--allow-empty", "-m", "init"]);
        git(&["worktree", "add", "--detach", linked.to_str().unwrap()]);
        fs::remove_dir_all(&linked).unwrap();
        assert_eq!(registered_main(&linked, [main.clone()]), Some(main.clone()));
        assert_eq!(
            registered_main(&root.join("unrelated"), [main.clone()]),
            None
        );
        git(&["worktree", "prune", "--expire", "now"]);
        assert_eq!(registered_main(&linked, [main]), None);
        fs::remove_dir_all(root).unwrap();
    }
}
