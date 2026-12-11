use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, Read};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

const MAX_READ_BYTES: usize = 32 * 1024;
const MAX_READ_LINES: usize = 300;
const MAX_SEARCH_BYTES: usize = 24 * 1024;
const MAX_SEARCH_FILE_BYTES: u64 = 512 * 1024;
const MAX_DIFF_BYTES: usize = 32 * 1024;
const MAX_PIPE_CAPTURE_BYTES: usize = 64 * 1024;
const MAX_LIST_ENTRIES: usize = 200;
const MAX_LIST_DEPTH: usize = 3;
const MAX_PREVIEW_CHARS: usize = 1_200;
const SUBPROCESS_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Debug)]
pub struct ToolExecutionResult {
    pub summary: String,
    pub output: String,
    pub output_preview: String,
    pub duration_ms: u64,
    pub is_error: bool,
}

/// Deterministic Gemini `tools` JSON array for strictly read-only workspace tools.
pub fn gemini_tool_declarations() -> Value {
    json!([
        {
            "functionDeclarations": [
                {
                    "name": "read_file",
                    "description": "Read a UTF-8 text file inside the workspace (read-only, max 300 lines).",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {
                            "path": { "type": "STRING", "description": "Workspace-relative file path." },
                            "start_line": { "type": "INTEGER", "description": "Optional 1-based start line." },
                            "end_line": { "type": "INTEGER", "description": "Optional 1-based inclusive end line." }
                        },
                        "required": ["path"]
                    }
                },
                {
                    "name": "rg_search",
                    "description": "Search text or regex matches across files inside the workspace (read-only).",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {
                            "pattern": { "type": "STRING", "description": "Regex or literal search pattern." },
                            "path": { "type": "STRING", "description": "Optional workspace-relative directory or file." },
                            "glob": { "type": "STRING", "description": "Optional glob filter such as '*.ts' or '*.rs'." }
                        },
                        "required": ["pattern"]
                    }
                },
                {
                    "name": "list_dir",
                    "description": "List files and directories inside the workspace (read-only).",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {
                            "path": { "type": "STRING", "description": "Optional workspace-relative directory path (default '.')." },
                            "max_depth": { "type": "INTEGER", "description": "Optional depth limit 1..=3 (default 2)." }
                        }
                    }
                },
                {
                    "name": "git_status",
                    "description": "Show concise git branch and working-tree status (read-only).",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {}
                    }
                },
                {
                    "name": "git_diff",
                    "description": "Show read-only git diff for the workspace or a specific relative path.",
                    "parameters": {
                        "type": "OBJECT",
                        "properties": {
                            "path": { "type": "STRING", "description": "Optional workspace-relative path." },
                            "staged": { "type": "BOOLEAN", "description": "Show staged diff when true." }
                        }
                    }
                }
            ]
        }
    ])
}

/// Resolves an existing path inside `root`, rejecting null bytes, traversal
/// outside `root`, and symlink escapes.
pub fn resolve_confined_path(root: &Path, requested: &str) -> Result<PathBuf, String> {
    if requested.contains('\0') {
        return Err("invalid path containing null byte".to_string());
    }
    let canonical_root =
        fs::canonicalize(root).map_err(|err| format!("workspace root unavailable: {err}"))?;

    let trimmed = requested.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(canonical_root);
    }

    let req_path = Path::new(trimmed);
    let candidate = if req_path.is_absolute() {
        req_path.to_path_buf()
    } else {
        for comp in req_path.components() {
            if matches!(comp, Component::ParentDir) {
                return Err(format!("path escapes workspace root: {trimmed}"));
            }
        }
        canonical_root.join(req_path)
    };

    let canonical_target =
        fs::canonicalize(&candidate).map_err(|err| format!("cannot access '{trimmed}': {err}"))?;
    if !canonical_target.starts_with(&canonical_root) {
        return Err(format!("path escapes workspace root: {trimmed}"));
    }
    Ok(canonical_target)
}

/// Resolves a path inside `root` even if the leaf file was deleted (for `git_diff`),
/// validating that the nearest existing ancestor is confined inside `root`.
fn resolve_confined_relative_allow_missing(
    root: &Path,
    requested: &str,
) -> Result<PathBuf, String> {
    if requested.contains('\0') {
        return Err("invalid path containing null byte".to_string());
    }
    let canonical_root =
        fs::canonicalize(root).map_err(|err| format!("workspace root unavailable: {err}"))?;
    let trimmed = requested.trim();
    if trimmed.is_empty() || trimmed == "." {
        return Ok(PathBuf::from("."));
    }

    if let Ok(existing) = resolve_confined_path(root, trimmed) {
        return Ok(existing
            .strip_prefix(&canonical_root)
            .unwrap_or(&existing)
            .to_path_buf());
    }

    let req_path = Path::new(trimmed);
    let mut normalized = PathBuf::new();
    for comp in req_path.components() {
        match comp {
            Component::Normal(part) => normalized.push(part),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("path escapes workspace root: {trimmed}"));
            }
        }
    }
    if normalized.as_os_str().is_empty() {
        return Ok(PathBuf::from("."));
    }

    // Walk ancestors until one exists and ensure it canonicalizes inside root.
    let mut probe = canonical_root.join(&normalized);
    while !probe.exists() {
        let Some(parent) = probe.parent() else {
            return Err(format!("path escapes workspace root: {trimmed}"));
        };
        probe = parent.to_path_buf();
    }
    let canonical_ancestor =
        fs::canonicalize(&probe).map_err(|err| format!("cannot access '{trimmed}': {err}"))?;
    if !canonical_ancestor.starts_with(&canonical_root) {
        return Err(format!("path escapes workspace root: {trimmed}"));
    }
    Ok(normalized)
}

pub fn execute_read_only_tool(
    root: Option<&Path>,
    name: &str,
    args: &Value,
) -> ToolExecutionResult {
    let started = Instant::now();
    let Some(root_dir) = root.filter(|p| p.is_dir()) else {
        return ToolExecutionResult {
            summary: format!("{name} (no workspace)"),
            output: "No local workspace directory is attached to this pane.".to_string(),
            output_preview: "No local workspace directory is attached to this pane.".to_string(),
            duration_ms: started.elapsed().as_millis() as u64,
            is_error: true,
        };
    };

    let (summary, outcome) = match name {
        "read_file" => {
            let path = args.get("path").and_then(Value::as_str).unwrap_or("");
            let start = args
                .get("start_line")
                .and_then(Value::as_u64)
                .map(|v| v as usize);
            let end = args
                .get("end_line")
                .and_then(Value::as_u64)
                .map(|v| v as usize);
            let range = match (start, end) {
                (Some(s), Some(e)) => format!("{path}:{s}-{e}"),
                (Some(s), None) => format!("{path}:{s}-"),
                _ => path.to_string(),
            };
            (
                format!("read_file {range}"),
                tool_read_file(root_dir, path, start, end),
            )
        }
        "rg_search" => {
            let pattern = args.get("pattern").and_then(Value::as_str).unwrap_or("");
            let path = args.get("path").and_then(Value::as_str);
            let glob = args.get("glob").and_then(Value::as_str);
            let target = path.unwrap_or(".");
            (
                format!("rg_search {} {}", truncate_chars(pattern, 40), target),
                tool_rg_search(root_dir, pattern, path, glob),
            )
        }
        "list_dir" => {
            let path = args.get("path").and_then(Value::as_str).unwrap_or(".");
            let depth = args
                .get("max_depth")
                .and_then(Value::as_u64)
                .map(|v| (v as usize).clamp(1, MAX_LIST_DEPTH))
                .unwrap_or(2);
            (
                format!("list_dir {path}"),
                tool_list_dir(root_dir, path, depth),
            )
        }
        "git_status" => ("git_status".to_string(), tool_git_status(root_dir)),
        "git_diff" => {
            let path = args.get("path").and_then(Value::as_str);
            let staged = args.get("staged").and_then(Value::as_bool).unwrap_or(false);
            let label = match (staged, path) {
                (true, Some(p)) => format!("git_diff --staged {p}"),
                (true, None) => "git_diff --staged".to_string(),
                (false, Some(p)) => format!("git_diff {p}"),
                (false, None) => "git_diff".to_string(),
            };
            (label, tool_git_diff(root_dir, path, staged))
        }
        _ => (
            name.to_string(),
            Err(format!("unsupported read-only tool: {name}")),
        ),
    };

    let duration_ms = started.elapsed().as_millis() as u64;
    match outcome {
        Ok(output) => {
            let preview = truncate_chars(&output, MAX_PREVIEW_CHARS);
            ToolExecutionResult {
                summary,
                output,
                output_preview: preview,
                duration_ms,
                is_error: false,
            }
        }
        Err(err) => ToolExecutionResult {
            summary,
            output: err.clone(),
            output_preview: truncate_chars(&err, MAX_PREVIEW_CHARS),
            duration_ms,
            is_error: true,
        },
    }
}

fn tool_read_file(
    root: &Path,
    path: &str,
    start_line: Option<usize>,
    end_line: Option<usize>,
) -> Result<String, String> {
    if path.trim().is_empty() {
        return Err("missing required parameter 'path'".to_string());
    }
    let resolved = resolve_confined_path(root, path)?;
    if !resolved.is_file() {
        return Err(format!("'{path}' is not a regular file"));
    }

    let mut file =
        fs::File::open(&resolved).map_err(|err| format!("failed to open '{path}': {err}"))?;
    let mut probe = [0u8; 4096];
    let n = file.read(&mut probe).unwrap_or(0);
    if probe[..n].contains(&0) {
        return Err(format!("'{path}' appears to be a binary file"));
    }

    let file =
        fs::File::open(&resolved).map_err(|err| format!("failed to open '{path}': {err}"))?;
    let reader = BufReader::new(file);

    let start = start_line.unwrap_or(1).max(1);
    let max_end = start.saturating_add(MAX_READ_LINES - 1);
    let capped_end = end_line.unwrap_or(max_end).min(max_end);

    let mut out = String::new();
    let mut line_no = 0usize;
    let mut truncated_bytes = false;
    let mut has_more_lines = false;

    for line_res in reader.lines() {
        line_no += 1;
        let line = line_res.map_err(|err| format!("failed to read '{path}' as UTF-8: {err}"))?;
        if line_no < start {
            continue;
        }
        if line_no > capped_end {
            has_more_lines = true;
            break;
        }
        let entry = format!("{line_no}: {line}\n");
        if out.len() + entry.len() > MAX_READ_BYTES {
            out.push_str(&format!("… [truncated at {MAX_READ_BYTES} bytes]\n"));
            truncated_bytes = true;
            break;
        }
        out.push_str(&entry);
    }

    if start > line_no && line_no > 0 {
        return Ok(format!(
            "File has {line_no} lines; start_line {start} is past EOF."
        ));
    }
    if has_more_lines && !truncated_bytes {
        out.push_str(&format!("… [showing lines {start}-{capped_end}]"));
    }
    Ok(out)
}

fn tool_rg_search(
    root: &Path,
    pattern: &str,
    path: Option<&str>,
    glob: Option<&str>,
) -> Result<String, String> {
    if pattern.trim().is_empty() {
        return Err("missing required parameter 'pattern'".to_string());
    }
    let target = resolve_confined_path(root, path.unwrap_or("."))?;
    let mut cmd = Command::new("rg");
    cmd.arg("--no-config")
        .arg("--no-heading")
        .arg("--line-number")
        .arg("--color=never")
        .arg("--max-count=40")
        .arg("--max-filesize=512K");
    if let Some(g) = glob.filter(|s| !s.trim().is_empty()) {
        cmd.arg("--glob").arg(g);
    }
    cmd.arg("--").arg(pattern).arg(&target).current_dir(root);

    match run_with_timeout(cmd, SUBPROCESS_TIMEOUT) {
        Ok((code, stdout, stderr)) => {
            if code == 0 {
                Ok(cap_bytes(&stdout, MAX_SEARCH_BYTES))
            } else if code == 1 {
                Ok("No matches found.".to_string())
            } else {
                Err(format!("rg_search failed (exit {code}): {}", stderr.trim()))
            }
        }
        Err(err) if err.contains("No such file") => fallback_literal_search(root, &target, pattern),
        Err(err) => Err(err),
    }
}

fn fallback_literal_search(root: &Path, target: &Path, pattern: &str) -> Result<String, String> {
    let canonical_root =
        fs::canonicalize(root).map_err(|err| format!("workspace root unavailable: {err}"))?;
    let mut matches = Vec::new();
    let mut visited = 0usize;
    let mut stack = vec![target.to_path_buf()];

    while let Some(path) = stack.pop() {
        if visited > 400 || matches.len() >= 60 {
            break;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if meta.file_type().is_symlink() {
            continue;
        }
        let Ok(canonical) = fs::canonicalize(&path) else {
            continue;
        };
        if !canonical.starts_with(&canonical_root) {
            continue;
        }

        if meta.is_dir() {
            if let Ok(rd) = fs::read_dir(&canonical) {
                for entry in rd.flatten() {
                    let Ok(ft) = entry.file_type() else {
                        continue;
                    };
                    if ft.is_symlink() {
                        continue;
                    }
                    let name = entry.file_name().to_string_lossy().to_string();
                    if matches!(name.as_str(), ".git" | "node_modules" | "target" | "dist") {
                        continue;
                    }
                    stack.push(entry.path());
                }
            }
        } else if meta.is_file() {
            visited += 1;
            if meta.len() > MAX_SEARCH_FILE_BYTES {
                continue;
            }
            let Ok(mut file) = fs::File::open(&canonical) else {
                continue;
            };
            let mut buf = Vec::new();
            if file.read_to_end(&mut buf).is_err() {
                continue;
            }
            if buf.iter().take(4096).any(|&b| b == 0) {
                continue;
            }
            let Ok(content) = String::from_utf8(buf) else {
                continue;
            };
            let rel = canonical
                .strip_prefix(&canonical_root)
                .unwrap_or(&canonical)
                .display()
                .to_string();
            for (idx, line) in content.lines().enumerate() {
                if line.contains(pattern) {
                    matches.push(format!("{rel}:{}: {line}", idx + 1));
                    if matches.len() >= 60 {
                        break;
                    }
                }
            }
        }
    }
    if matches.is_empty() {
        Ok("No matches found.".to_string())
    } else {
        Ok(cap_bytes(&matches.join("\n"), MAX_SEARCH_BYTES))
    }
}

fn tool_list_dir(root: &Path, path: &str, max_depth: usize) -> Result<String, String> {
    let target = resolve_confined_path(root, path)?;
    if !target.is_dir() {
        return Err(format!("'{path}' is not a directory"));
    }
    let mut out = Vec::new();
    walk_dir(&target, &target, 1, max_depth, &mut out);
    if out.is_empty() {
        Ok("(empty directory)".to_string())
    } else {
        Ok(out.join("\n"))
    }
}

fn walk_dir(base: &Path, current: &Path, depth: usize, max_depth: usize, out: &mut Vec<String>) {
    if depth > max_depth || out.len() >= MAX_LIST_ENTRIES {
        return;
    }
    let Ok(rd) = fs::read_dir(current) else {
        return;
    };
    let mut entries: Vec<_> = rd.flatten().collect();
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if out.len() >= MAX_LIST_ENTRIES {
            break;
        }
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        let name = entry.file_name().to_string_lossy().to_string();
        if matches!(
            name.as_str(),
            ".git" | "node_modules" | "target" | "dist" | ".DS_Store"
        ) {
            continue;
        }
        let path = entry.path();
        let is_dir = ft.is_dir();
        let rel = path
            .strip_prefix(base)
            .unwrap_or(&path)
            .display()
            .to_string();
        out.push(if is_dir { format!("{rel}/") } else { rel });
        if is_dir && !ft.is_symlink() && depth < max_depth {
            walk_dir(base, &path, depth + 1, max_depth, out);
        }
    }
}

fn tool_git_status(root: &Path) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(root)
        .args(["status", "--short", "--branch", "--", "."]);
    let (code, stdout, stderr) = run_with_timeout(cmd, Duration::from_secs(3))?;
    if code == 0 {
        let trimmed = stdout.trim();
        Ok(if trimmed.is_empty() {
            "Working tree clean.".to_string()
        } else {
            cap_bytes(trimmed, MAX_SEARCH_BYTES)
        })
    } else {
        Err(format!("git_status failed: {}", stderr.trim()))
    }
}

fn tool_git_diff(root: &Path, path: Option<&str>, staged: bool) -> Result<String, String> {
    let mut cmd = Command::new("git");
    cmd.arg("-C").arg(root).arg("diff").arg("--no-color");
    if staged {
        cmd.arg("--staged");
    }
    if let Some(p) = path.filter(|s| !s.trim().is_empty()) {
        let rel = resolve_confined_relative_allow_missing(root, p)?;
        cmd.arg("--").arg(rel);
    } else {
        cmd.arg("--").arg(".");
    }
    let (code, stdout, stderr) = run_with_timeout(cmd, SUBPROCESS_TIMEOUT)?;
    if code == 0 {
        let trimmed = stdout.trim();
        Ok(if trimmed.is_empty() {
            "No diff.".to_string()
        } else {
            cap_bytes(trimmed, MAX_DIFF_BYTES)
        })
    } else {
        Err(format!("git_diff failed: {}", stderr.trim()))
    }
}

fn read_bounded_pipe(mut pipe: impl Read, max_bytes: usize) -> Vec<u8> {
    let mut captured = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if captured.len() < max_bytes {
                    let keep = n.min(max_bytes - captured.len());
                    captured.extend_from_slice(&chunk[..keep]);
                }
                // Continue draining remaining bytes so the child never blocks on a full pipe.
            }
        }
    }
    captured
}

/// Runs a subprocess with a wall-clock timeout while concurrently draining
/// stdout and stderr so large outputs never deadlock on OS pipe buffers.
pub fn run_with_timeout(
    mut cmd: Command,
    timeout: Duration,
) -> Result<(i32, String, String), String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd
        .spawn()
        .map_err(|err| format!("failed to spawn tool: {err}"))?;

    let stdout_handle = child
        .stdout
        .take()
        .map(|s| thread::spawn(move || read_bounded_pipe(s, MAX_PIPE_CAPTURE_BYTES)));
    let stderr_handle = child
        .stderr
        .take()
        .map(|s| thread::spawn(move || read_bounded_pipe(s, MAX_PIPE_CAPTURE_BYTES)));

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if start.elapsed() >= timeout {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(h) = stdout_handle {
                        let _ = h.join();
                    }
                    if let Some(h) = stderr_handle {
                        let _ = h.join();
                    }
                    return Err("tool timed out".to_string());
                }
                thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("failed waiting on tool: {err}"));
            }
        }
    };

    let out_bytes = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let err_bytes = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    Ok((
        status.code().unwrap_or(-1),
        String::from_utf8_lossy(&out_bytes).to_string(),
        String::from_utf8_lossy(&err_bytes).to_string(),
    ))
}

fn cap_bytes(input: &str, max_bytes: usize) -> String {
    if input.len() <= max_bytes {
        return input.to_string();
    }
    let mut end = max_bytes;
    while end > 0 && !input.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}\n… [truncated]", &input[..end])
}

fn truncate_chars(input: &str, max_chars: usize) -> String {
    if input.chars().count() <= max_chars {
        return input.to_string();
    }
    let mut s: String = input.chars().take(max_chars).collect();
    s.push('…');
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::symlink;

    #[test]
    fn rejects_parent_traversal_and_symlink_escapes() {
        let base = std::env::temp_dir().join(format!(
            "qmux-sb-tools-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let root = base.join("workspace");
        let outside = base.join("secret.txt");
        fs::create_dir_all(&root).unwrap();
        fs::write(&outside, "top-secret-token").unwrap();
        fs::write(root.join("hello.txt"), "line1\nline2\nline3\n").unwrap();
        let _ = symlink(&outside, root.join("escape_link"));

        assert!(resolve_confined_path(&root, "../secret.txt").is_err());
        assert!(resolve_confined_path(&root, "escape_link").is_err());
        assert!(resolve_confined_path(&root, outside.to_str().unwrap()).is_err());
        assert!(resolve_confined_path(&root, "hello.txt").is_ok());

        // Fallback search must not follow symlinks outside workspace.
        let search_res = fallback_literal_search(&root, &root, "top-secret-token").unwrap();
        assert_eq!(search_res, "No matches found.");

        let read_res = execute_read_only_tool(
            Some(&root),
            "read_file",
            &json!({ "path": "hello.txt", "start_line": 2, "end_line": 3 }),
        );
        assert!(!read_res.is_error);
        assert!(read_res.output.contains("2: line2"));
        assert!(read_res.output.contains("3: line3"));

        let list_res = execute_read_only_tool(Some(&root), "list_dir", &json!({}));
        assert!(!list_res.is_error);
        assert!(list_res.output.contains("hello.txt"));

        let _ = fs::remove_dir_all(&base);
    }
}
