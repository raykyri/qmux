mod reader;
use reader::*;
mod recovery;
use recovery::*;
mod metadata;
pub(crate) use metadata::*;
mod binding;
pub use binding::*;
mod discovery;
pub use discovery::*;
mod tail;
pub use tail::*;

use crate::adapters::{
    AgentAdapter, TranscriptLifecycleEvent, TranscriptParser, WorkspaceObservation,
    maybe_record_agent_model,
};
use crate::events::QmuxEvent;
use crate::state::{AgentSendSource, AppState};
use crate::turn_queue::{
    IdleResolution, advance_after_idle, advance_after_interruption, is_tui_command_turn,
};
use crate::workspace::{AgentInfo, AgentStatus, record_agent_active_workspace};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{HashSet, VecDeque};
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Seek, SeekFrom, Write};
use std::os::unix::fs::MetadataExt;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicU64, Ordering},
};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Turn {
    pub id: String,
    pub agent_id: String,
    pub session_id: Option<String>,
    pub role: String,
    pub blocks: Vec<TurnBlock>,
    pub source_index: usize,
    /// Milliseconds since the Unix epoch when the native transcript recorded
    /// this turn; None for adapters or records without time data (and for
    /// transcripts persisted before the field existed).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timestamp: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status: Option<TurnStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub status_reason: Option<TurnStatusReason>,
    /// Whether this record is still part of the context Codex will reconstruct
    /// for the next turn. This is deliberately independent from `status`: an
    /// interrupted response can remain visible while a later rollback excludes
    /// its whole user-turn segment from active model context.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_status: Option<TurnContextStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent_native_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub native_message_id: Option<String>,
    /// Directory recorded with this message, independent of later pane changes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub message_cwd: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnStatus {
    Superseded,
    Interrupted,
    Uncertain,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnStatusReason {
    CodexRollback,
    Interrupted,
    ClaudePromptBranch,
    UnknownBranch,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TurnContextStatus {
    RolledBack,
}

/// A block of one turn, as the frontend receives it.
///
/// Both `rename_all` settings are load-bearing and easy to confuse: on an enum,
/// `rename_all` renames the *variants* (so the `type` tag reads `toolResult`),
/// while `rename_all_fields` renames the fields *inside* variants. Without the
/// latter, struct-variant fields keep their Rust spelling — which is what
/// happened here: `toolResult` shipped with `tool_use_id`/`is_error` while
/// `TurnBlock` in `src/types.ts` had always declared `toolUseId`/`isError`. The
/// frontend therefore never paired a tool result with its call and never
/// rendered a tool error as one.
///
/// The `alias` attributes are the migration: `ThreadRecord` embeds these blocks
/// and is persisted, so every session recorded before this fix has the old
/// spelling on disk. Serialization now emits camelCase only; deserialization
/// accepts both, forever, because those files are never rewritten.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    tag = "type"
)]
pub enum TurnBlock {
    Text {
        text: String,
    },
    ToolUse {
        id: Option<String>,
        name: String,
        input: Value,
    },
    ToolResult {
        #[serde(alias = "tool_use_id")]
        tool_use_id: Option<String>,
        content: Value,
        #[serde(alias = "is_error")]
        is_error: bool,
    },
    Raw {
        value: Value,
    },
}

/// Caps one `transcript.append` so a pane cannot flood the tail thread or the
/// agent's transcript file in a single request.
pub const MAX_APPEND_LINES: usize = 512;
pub const MAX_APPEND_LINE_BYTES: usize = 4 * 1024 * 1024;

/// Appends JSONL records produced by an agent running somewhere qmux cannot see
/// the filesystem.
///
/// The local transcript file stays the single durable record and the single
/// thing `start_transcript_tail` watches — a streamed line is written here and
/// then read back by the tailer exactly like a locally-written one, so nothing
/// downstream needs to know where the agent ran.
///
/// `path` is the caller's *own* recorded `transcript_path`, resolved by the
/// control socket rather than accepted in an append request. SSH-forwarded
/// credentials cannot invoke this writer; local bindings retain the adapter's
/// path validation and run with the same filesystem authority as the agent.
pub fn append_transcript_lines(path: &Path, lines: &[String]) -> Result<usize, String> {
    if lines.len() > MAX_APPEND_LINES {
        return Err(format!(
            "too many transcript lines in one request ({} > {MAX_APPEND_LINES})",
            lines.len()
        ));
    }
    // A record is one line. An embedded newline would split into extra records
    // the agent never wrote — a way to forge turns it did not produce.
    for line in lines {
        if line.len() > MAX_APPEND_LINE_BYTES {
            return Err("transcript line is too large".to_string());
        }
        if line.contains('\n') || line.contains('\r') {
            return Err("transcript lines must not contain newlines".to_string());
        }
    }
    let usable: Vec<&String> = lines
        .iter()
        .filter(|line| !line.trim().is_empty())
        .collect();
    if usable.is_empty() {
        return Ok(0);
    }

    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create {}: {err}", parent.display()))?;
    }
    let mut file = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|err| format!("failed to open {}: {err}", path.display()))?;
    let mut buffer = String::new();
    for line in &usable {
        buffer.push_str(line);
        buffer.push('\n');
    }
    // One write so the tailer, which reads whole lines, never observes a
    // partially appended batch.
    file.write_all(buffer.as_bytes())
        .map_err(|err| format!("failed to append to {}: {err}", path.display()))?;
    Ok(usable.len())
}

/// Parses an RFC3339 timestamp ("2026-07-17T09:30:12.345Z", offset forms
/// included) to milliseconds since the Unix epoch. Hand-rolled so transcript
/// parsing stays dependency-free; anything unparseable yields None.
pub(crate) fn rfc3339_to_epoch_ms(text: &str) -> Option<i64> {
    let bytes = text.as_bytes();
    let digits = |range: std::ops::Range<usize>| -> Option<i64> {
        let slice = text.get(range)?;
        if !slice.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        slice.parse::<i64>().ok()
    };
    if bytes.len() < 20
        || bytes.get(4) != Some(&b'-')
        || bytes.get(7) != Some(&b'-')
        || !matches!(bytes.get(10), Some(&b'T' | &b't' | &b' '))
        || bytes.get(13) != Some(&b':')
        || bytes.get(16) != Some(&b':')
    {
        return None;
    }
    let year = digits(0..4)?;
    let month = digits(5..7)?;
    let day = digits(8..10)?;
    let hour = digits(11..13)?;
    let minute = digits(14..16)?;
    let second = digits(17..19)?;
    if !(1..=12).contains(&month) || !(1..=31).contains(&day) || hour > 23 || minute > 59 {
        return None;
    }
    // Leap seconds ("…:60Z") clamp to the following second rather than failing.
    let second = second.min(60);

    let mut index = 19;
    let mut millis = 0i64;
    if bytes.get(index) == Some(&b'.') {
        index += 1;
        let start = index;
        while index < bytes.len() && bytes[index].is_ascii_digit() {
            index += 1;
        }
        if index == start {
            return None;
        }
        // Millisecond precision: pad short fractions, truncate long ones.
        let fraction = &text[start..index.min(start + 3)];
        let mut value = fraction.parse::<i64>().ok()?;
        for _ in fraction.len()..3 {
            value *= 10;
        }
        millis = value;
    }
    let offset_minutes = match bytes.get(index) {
        Some(&b'Z' | &b'z') if index + 1 == bytes.len() => 0,
        Some(sign @ (&b'+' | &b'-')) => {
            if bytes.get(index + 3) != Some(&b':') || index + 6 != bytes.len() {
                return None;
            }
            let hours = digits(index + 1..index + 3)?;
            let minutes = digits(index + 4..index + 6)?;
            if hours > 23 || minutes > 59 {
                return None;
            }
            (if *sign == b'+' { 1 } else { -1 }) * (hours * 60 + minutes)
        }
        _ => return None,
    };

    // Days-from-civil (Howard Hinnant): Gregorian date to days since the epoch.
    let adjusted_year = if month <= 2 { year - 1 } else { year };
    let era = if adjusted_year >= 0 {
        adjusted_year
    } else {
        adjusted_year - 399
    } / 400;
    let year_of_era = adjusted_year - era * 400;
    let month_index = if month > 2 { month - 3 } else { month + 9 };
    let day_of_year = (153 * month_index + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;

    let seconds = days * 86_400 + hour * 3_600 + minute * 60 + second - offset_minutes * 60;
    Some(seconds * 1_000 + millis)
}

#[cfg(test)]
mod timestamp_tests {
    use super::rfc3339_to_epoch_ms;

    #[test]
    fn parses_utc_with_and_without_fraction() {
        assert_eq!(rfc3339_to_epoch_ms("1970-01-01T00:00:00Z"), Some(0));
        assert_eq!(rfc3339_to_epoch_ms("1970-01-01T00:00:00.250Z"), Some(250));
        // 2026-07-17T09:30:12.345Z, cross-checked against `date -d ... +%s`.
        assert_eq!(
            rfc3339_to_epoch_ms("2026-07-17T09:30:12.345Z"),
            Some(1_784_280_612_345)
        );
        // Fractions pad and truncate to millisecond precision.
        assert_eq!(rfc3339_to_epoch_ms("1970-01-01T00:00:00.5Z"), Some(500));
        assert_eq!(
            rfc3339_to_epoch_ms("1970-01-01T00:00:00.123456Z"),
            Some(123)
        );
    }

    #[test]
    fn honors_numeric_offsets() {
        assert_eq!(
            rfc3339_to_epoch_ms("1970-01-01T02:00:00+02:00"),
            Some(0),
            "positive offsets subtract"
        );
        assert_eq!(
            rfc3339_to_epoch_ms("1969-12-31T19:00:00-05:00"),
            Some(0),
            "negative offsets add"
        );
    }

    #[test]
    fn rejects_malformed_inputs() {
        for input in [
            "",
            "not a date",
            "2026-07-17",
            "2026-07-17T09:30",
            "2026-07-17T09:30:12",
            "2026-13-01T00:00:00Z",
            "2026-07-17T09:30:12.Z",
            "2026-07-17T09:30:12+0200",
            "2026-07-17T09:30:12Zextra",
        ] {
            assert_eq!(rfc3339_to_epoch_ms(input), None, "input: {input:?}");
        }
    }
}

#[cfg(test)]
mod append_tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering as AtomicOrdering};

    fn scratch() -> PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "qmux-append-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, AtomicOrdering::Relaxed)
        ));
        fs::create_dir_all(&dir).expect("scratch dir");
        dir.join("session.jsonl")
    }

    fn read(path: &Path) -> Vec<String> {
        fs::read_to_string(path)
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    #[test]
    fn streamed_lines_land_as_records_the_tailer_can_read() {
        let path = scratch();
        let appended = append_transcript_lines(
            &path,
            &[
                r#"{"type":"turn"}"#.to_string(),
                r#"{"type":"x"}"#.to_string(),
            ],
        )
        .expect("appends");
        assert_eq!(appended, 2);
        assert_eq!(read(&path), [r#"{"type":"turn"}"#, r#"{"type":"x"}"#]);

        // A second batch appends rather than replacing; the file is the one
        // durable record for the session.
        append_transcript_lines(&path, &[r#"{"type":"y"}"#.to_string()]).expect("appends");
        assert_eq!(read(&path).len(), 3);
    }

    #[test]
    fn the_parent_directory_is_created_for_a_first_write() {
        let path = scratch()
            .parent()
            .unwrap()
            .join("nested/deep/session.jsonl");
        append_transcript_lines(&path, &[r#"{"type":"turn"}"#.to_string()]).expect("appends");
        assert!(path.is_file());
    }

    #[test]
    fn a_line_containing_a_newline_is_refused() {
        // One record is one line. An embedded newline would split into extra
        // records the agent never wrote — a way to forge turns.
        let path = scratch();
        for forged in [
            "{\"a\":1}\n{\"forged\":true}",
            "{\"a\":1}\r{\"forged\":true}",
        ] {
            let err =
                append_transcript_lines(&path, &[forged.to_string()]).expect_err("should refuse");
            assert!(err.contains("must not contain newlines"), "{err}");
        }
        assert!(read(&path).is_empty(), "nothing should have been written");
    }

    #[test]
    fn oversized_batches_and_lines_are_refused() {
        let path = scratch();
        let many: Vec<String> = (0..MAX_APPEND_LINES + 1)
            .map(|_| "{}".to_string())
            .collect();
        assert!(append_transcript_lines(&path, &many).is_err());

        let huge = vec!["x".repeat(MAX_APPEND_LINE_BYTES + 1)];
        assert!(append_transcript_lines(&path, &huge).is_err());
        assert!(read(&path).is_empty());
    }

    #[test]
    fn blank_lines_are_dropped_rather_than_written() {
        let path = scratch();
        let appended =
            append_transcript_lines(&path, &[String::new(), "   ".to_string()]).expect("ok");
        assert_eq!(appended, 0);
        // An empty batch must not bring the file into existence: a transcript
        // that exists but is empty reads as "the agent said nothing", where
        // absent reads as "nothing has been recorded yet".
        assert!(!path.exists(), "an empty batch should touch nothing");
    }

    #[test]
    fn a_batch_is_written_whole_so_the_tailer_never_sees_half_of_it() {
        let path = scratch();
        let lines: Vec<String> = (0..50).map(|i| format!(r#"{{"n":{i}}}"#)).collect();
        append_transcript_lines(&path, &lines).expect("appends");
        let written = read(&path);
        assert_eq!(written.len(), 50);
        assert_eq!(written[49], r#"{"n":49}"#);
        // Every line is terminated, so a reader splitting on newline gets whole
        // records and never a truncated trailing one.
        assert!(fs::read_to_string(&path).unwrap().ends_with('\n'));
    }
}

#[cfg(test)]
mod tests;
