//! Transcript filename lookup. Git supplies labels and boundaries, never read permissions.
use crate::{file_server, workspace};
use serde::Serialize;
use std::path::{Path, PathBuf};

#[derive(Debug, Serialize)]
pub struct Group {
    root: PathBuf,
    branch: Option<String>,
    current: bool,
    paths: Vec<PathBuf>,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Choices {
    groups: Vec<Group>,
    can_expand: bool,
    incomplete: bool,
}

pub enum Lookup {
    Open(PathBuf),
    Choose(Choices),
    Missing,
}

pub fn message_target(name: &str, cwd: Option<&str>, roots: &[PathBuf]) -> Option<PathBuf> {
    let cwd = Path::new(cwd?);
    if !cwd.is_absolute() || roots.is_empty() || Path::new(name).is_absolute() {
        return None;
    }
    let base = file_server::resolve_under_roots(cwd, roots)?;
    file_server::resolve_under_roots(&base.join(name), roots)
}

pub fn lookup(name: &str, roots: &[PathBuf], cwd: Option<&Path>, all: bool) -> Lookup {
    let roots: Vec<_> = roots
        .iter()
        .filter_map(|p| p.canonicalize().ok())
        .filter(|p| p.is_dir())
        .collect();
    let Some(project) = roots.first() else {
        return Lookup::Missing;
    };
    let cwd = cwd
        .and_then(|p| file_server::resolve_under_roots(p, &roots))
        .filter(|p| p.is_dir())
        .unwrap_or_else(|| project.clone());
    let trees = workspace::local_worktrees(&cwd).unwrap_or_default();
    search(name, &roots, &cwd, trees, all)
}

fn search(
    name: &str,
    roots: &[PathBuf],
    cwd: &Path,
    trees: Vec<workspace::RepositoryWorktree>,
    all: bool,
) -> Lookup {
    let mut scopes = Vec::new();
    for tree in trees {
        if tree.prunable {
            continue;
        }
        if let Some(root) = file_server::resolve_under_roots(Path::new(&tree.path), roots)
            && root.is_dir()
        {
            scopes.push((root, tree.branch, tree.is_main));
        }
    }
    let current = scopes
        .iter()
        .map(|s| &s.0)
        .filter(|p| cwd.starts_with(p))
        .max_by_key(|p| p.components().count())
        .or_else(|| {
            roots
                .iter()
                .filter(|p| cwd.starts_with(p))
                .min_by_key(|p| p.components().count())
        })
        .cloned()
        .unwrap_or_else(|| roots[0].clone());
    // Keep non-Git projects and restricted subfolders usable, without walking overlapping roots twice.
    for root in roots {
        if !scopes.iter().any(|s| root.starts_with(&s.0))
            && !roots
                .iter()
                .any(|other| root != other && root.starts_with(other))
        {
            scopes.push((root.clone(), None, true));
        }
    }
    scopes.sort_by_key(|(root, _, main)| (root != &current, !main));
    let mut result = Choices::default();
    let mut seen = std::collections::HashSet::new();
    for (root, branch, main) in &scopes {
        let is_current = root == &current;
        if !is_current && !main && !all {
            result.can_expand = true;
            continue;
        }
        // Exclude registered siblings, without skipping ordinary submodules.
        let nested: Vec<_> = scopes
            .iter()
            .map(|scope| scope.0.as_path())
            .filter(|other| *other != root && other.starts_with(root))
            .collect();
        let mut matches =
            file_server::find_filename_under_roots(name, std::slice::from_ref(root), &nested);
        result.incomplete |= matches.incomplete;
        matches.paths.retain(|p| seen.insert(p.clone()));
        if matches.paths.is_empty() {
            continue;
        }
        if is_current && !all && !result.incomplete && matches.paths.len() == 1 {
            return Lookup::Open(matches.paths.remove(0));
        }
        result.groups.push(Group {
            root: root.clone(),
            branch: branch.clone(),
            current: is_current,
            paths: matches.paths,
        });
    }
    if !all && !result.incomplete && result.groups.len() == 1 && result.groups[0].paths.len() == 1 {
        return Lookup::Open(result.groups[0].paths.remove(0));
    }
    if !all && result.groups.is_empty() && !result.can_expand {
        return Lookup::Missing;
    }
    Lookup::Choose(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    #[test]
    fn message_directory_is_confined_and_preserved() {
        let turn = crate::adapters::parse_claude_native_transcript_value(
            "agent", 1, &serde_json::json!({"cwd":"/project/a", "message":{"role":"assistant","content":"see preview.html"}})
        ).unwrap();
        assert_eq!(turn.message_cwd.as_deref(), Some("/project/a"));
        let project = Path::new(env!("CARGO_MANIFEST_DIR"))
            .canonicalize()
            .unwrap();
        let src = project.join("src");
        let roots = std::slice::from_ref(&src);
        assert_eq!(
            message_target("main.rs", src.to_str(), roots),
            Some(src.join("main.rs"))
        );
        assert!(message_target("../Cargo.toml", src.to_str(), roots).is_none());
        assert!(message_target("src/main.rs", project.to_str(), roots).is_none());
        assert!(message_target("main.rs", src.to_str(), &[]).is_none());
    }

    #[test]
    fn checkout_precedence_and_explicit_expansion() {
        let base = std::env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("qmux-lookup-{}", std::process::id()));
        let project = base.join("project");
        let current = project.join(".claude/worktrees/current");
        let sibling = project.join(".claude/worktrees/sibling");
        let outside = base.join("outside");
        let roots = [project.clone(), current.clone()];
        let mut trees = Vec::new();
        for (i, root) in [&project, &sibling, &current, &outside]
            .into_iter()
            .enumerate()
        {
            fs::create_dir_all(root.join("dev")).unwrap();
            fs::write(root.join(".git"), "gitdir: example").unwrap();
            fs::write(root.join("dev/test.html"), "test").unwrap();
            trees.push(workspace::RepositoryWorktree {
                path: root.to_string_lossy().into_owned(),
                branch: Some(format!("branch-{i}")),
                head: String::new(),
                is_main: i == 0,
                prunable: false,
                locked: false,
            });
        }
        let run = |name, all| search(name, &roots, &current.join("dev"), trees.clone(), all);
        assert!(
            matches!(run("test.html",false),Lookup::Open(path) if path==current.join("dev/test.html"))
        );
        fs::write(current.join("test.html"), "duplicate").unwrap();
        let Lookup::Choose(local) = run("test.html", false) else {
            panic!()
        };
        assert!(local.can_expand);
        assert_eq!(local.groups.len(), 2);
        assert!(local.groups[0].current);
        assert_eq!(local.groups[0].paths.len(), 2);
        assert_eq!(local.groups[1].paths, vec![project.join("dev/test.html")]);
        fs::write(sibling.join("other.html"), "sibling").unwrap();
        let Lookup::Choose(missing) = run("other.html", false) else {
            panic!()
        };
        assert!(missing.can_expand && missing.groups.is_empty());
        let Lookup::Choose(all) = run("test.html", true) else {
            panic!()
        };
        assert!(!all.can_expand);
        assert_eq!(all.groups.len(), 3);
        assert_eq!(all.groups[2].branch.as_deref(), Some("branch-1"));
        assert_eq!(all.groups[2].paths, vec![sibling.join("dev/test.html")]);
        fs::write(project.join("main.html"), "main").unwrap();
        assert!(
            matches!(run("main.html",false), Lookup::Open(path) if path==project.join("main.html"))
        );
        fs::remove_dir_all(base).unwrap();
    }
}
