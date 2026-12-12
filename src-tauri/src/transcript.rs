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

pub fn start_transcript_tail(
    state: AppState,
    agent_id: String,
    transcript_path: String,
    adapter_id: String,
) {
    start_transcript_tail_inner(state, agent_id, transcript_path, adapter_id, true, None);
}

/// Tails a transcript selected for historical viewing without letting its old
/// command cwd replace the live tab's active-workspace indicator.
fn start_historical_transcript_tail(
    state: AppState,
    agent_id: String,
    transcript_path: String,
    adapter_id: String,
) {
    start_transcript_tail_inner(state, agent_id, transcript_path, adapter_id, false, None);
}

/// Remote mirrors arrive in batches. Only records beyond the connection's
/// historical byte boundary may change live status or advance queued prompts.
pub(crate) fn start_remote_transcript_tail(
    state: AppState,
    agent_id: String,
    transcript_path: String,
    adapter_id: String,
    historical_end: Arc<AtomicU64>,
) {
    start_transcript_tail_inner(
        state,
        agent_id,
        transcript_path,
        adapter_id,
        true,
        Some(historical_end),
    );
}

/// Record order matters: lifecycle transitions can advance queued prompts.
/// A replay replaces all append actions, but not model or lifecycle signals.
enum TailAction {
    Append(Turn),
    Model(String),
    Lifecycle(TranscriptLifecycleEvent, u64),
}

#[derive(Default)]
struct AppendBatch {
    actions: Vec<TailAction>,
    replay: bool,
    workspace: Option<WorkspaceObservation>,
    line_count: usize,
}

fn decode_append(
    parser: TranscriptParser,
    agent_id: &str,
    first_index: usize,
    offset: u64,
    data: &str,
    workspace_agent: Option<&AgentInfo>,
) -> AppendBatch {
    let mut batch = AppendBatch::default();
    let mut record_end = offset;
    for raw in data.split_inclusive('\n') {
        let index = first_index + batch.line_count;
        batch.line_count += 1;
        record_end += raw.len() as u64;
        let Ok(value) = serde_json::from_str(raw) else {
            continue;
        };
        if !batch.replay && parser.replay_when.is_some_and(|requires| requires(&value)) {
            batch.replay = true;
            batch
                .actions
                .retain(|action| !matches!(action, TailAction::Append(_)));
        }
        if !batch.replay
            && let Some(turn) = parser.turn.and_then(|parse| parse(agent_id, index, &value))
        {
            batch.actions.push(TailAction::Append(turn));
        }
        if let Some(model) = parser.model.and_then(|extract| extract(&value)) {
            batch.actions.push(TailAction::Model(model));
        }
        if let Some(event) = parser.lifecycle.and_then(|extract| extract(&value)) {
            batch.actions.push(TailAction::Lifecycle(event, record_end));
        }
        if workspace_agent.is_some()
            && let Some(observation) = parser.workspace.and_then(|extract| extract(&value))
            && workspace_observation_belongs_to_agent(&observation, workspace_agent)
        {
            batch.workspace = Some(observation);
        }
    }
    batch
}

struct TranscriptTail<'a> {
    state: &'a AppState,
    agent_id: &'a str,
    path: &'a str,
    adapter: &'a dyn AgentAdapter,
}

impl TranscriptTail<'_> {
    fn replace(
        &self,
        start: usize,
        lines: &[String],
        preserve_if_empty: bool,
    ) -> Result<(), String> {
        let leaf = agent_native_leaf_id(self.state, self.agent_id);
        let turns = self.adapter.resolve_transcript_turns_at_leaf(
            self.agent_id,
            start,
            lines,
            leaf.as_deref(),
        );
        // A whole-file ATIF export may be mid-write when observed.
        if preserve_if_empty && turns.is_empty() {
            return Ok(());
        }
        if self
            .state
            .replace_turns_for_transcript(self.agent_id, self.path, &turns)?
        {
            self.state.emit(QmuxEvent::new(
                "turn.updated",
                None,
                Some(self.agent_id.to_owned()),
                json!({ "reset": true, "turns": turns }),
            ));
        }
        Ok(())
    }

    fn apply(&self, action: TailAction, historical_end: Option<&AtomicU64>) -> Result<(), String> {
        match action {
            TailAction::Append(turn) => {
                if self.state.append_turn_for_transcript(&turn, self.path)? {
                    self.state.emit(QmuxEvent::new(
                        "turn.appended",
                        None,
                        Some(self.agent_id.to_owned()),
                        json!({ "turn": turn }),
                    ));
                }
            }
            TailAction::Model(model) => {
                maybe_record_agent_model(self.state, self.agent_id, &model)?;
            }
            TailAction::Lifecycle(event, end) => {
                if historical_end.is_none_or(|boundary| end > boundary.load(Ordering::SeqCst))
                    && let Some(event) = transcript_lifecycle_agent_event(
                        self.state,
                        self.agent_id,
                        self.path,
                        event,
                    )?
                {
                    self.state.emit(event);
                }
            }
        }
        Ok(())
    }

    fn report(&self, result: Result<(), String>) {
        if let Err(err) = result {
            self.state
                .emit(transcript_persist_error(self.agent_id, self.path, &err));
        }
    }
}

fn start_transcript_tail_inner(
    state: AppState,
    agent_id: String,
    transcript_path: String,
    adapter_id: String,
    observe_snapshot_workspace: bool,
    historical_end: Option<Arc<AtomicU64>>,
) {
    if let Err(err) = state.adapters().get(&adapter_id) {
        state.emit(QmuxEvent::new(
            "transcript.error",
            None,
            Some(agent_id),
            json!({ "error": err, "path": transcript_path, "adapterId": adapter_id }),
        ));
        return;
    }

    let Ok(Some((tail_generation, tail_gate))) =
        state.mark_transcript_tail(&agent_id, &transcript_path, observe_snapshot_workspace)
    else {
        return;
    };

    thread::spawn(move || {
        let path = PathBuf::from(&transcript_path);
        // Incremental tail state: bytes of complete lines already consumed, and the
        // running absolute line index so parsed turns keep stable source indices as
        // the file grows. Reading only the appended tail each tick keeps steady
        // state O(new bytes) instead of re-reading and re-diffing the whole file.
        let mut consumed: u64 = 0;
        let mut line_index: usize = 0;
        let mut read_failures: u32 = 0;
        let mut notice_active = false;
        // The first successful read rebuilds the timeline from the whole file rather
        // than appending. Turn ids are `agent-<line index>`, so they collide across a
        // pane's transcripts; binding a new file (e.g. picking a past session) must
        // replace the agent's turns wholesale, or the dedup-by-id on the frontend
        // would keep the previously loaded transcript's turns.
        let mut first_read = true;
        let mut reader = TranscriptReader::default();
        let mut window = ReplayWindow::default();
        let adapter = state
            .adapters()
            .get(&adapter_id)
            .expect("validated before spawning");

        let parser = adapter.transcript_parser();
        let whole_document = transcript_is_whole_json_document(&path);
        let tail = TranscriptTail {
            state: &state,
            agent_id: &agent_id,
            path: &transcript_path,
            adapter,
        };

        loop {
            if !state.transcript_tail_is_current(&agent_id, &transcript_path, tail_generation) {
                state.clear_transcript_tail(&agent_id, &transcript_path, tail_generation);
                return;
            }
            if let Ok(false) = state.transcript_is_bound(&agent_id, &transcript_path) {
                if notice_active {
                    state.emit(transcript_notice(&agent_id, &transcript_path, None));
                }
                state.clear_transcript_tail(&agent_id, &transcript_path, tail_generation);
                return;
            }

            let snapshot = match reader.poll(&path, consumed) {
                Ok(snapshot) => {
                    read_failures = 0;
                    if notice_active {
                        notice_active = false;
                        state.emit(transcript_notice(&agent_id, &transcript_path, None));
                    }
                    snapshot
                }
                Err(err) => {
                    if should_recover_missing(err.kind(), !first_read)
                        && let Ok(Some(recovered_path)) = recover_missing_transcript(
                            &state,
                            &agent_id,
                            &transcript_path,
                            &path,
                            &adapter_id,
                        )
                    {
                        if notice_active {
                            state.emit(transcript_notice(&agent_id, &transcript_path, None));
                        }
                        state.clear_transcript_tail(&agent_id, &transcript_path, tail_generation);
                        start_transcript_tail_inner(
                            state.clone(),
                            agent_id.clone(),
                            recovered_path,
                            adapter_id.clone(),
                            observe_snapshot_workspace,
                            historical_end.clone(),
                        );
                        return;
                    }
                    // `fx` announces its session id at startup before writing
                    // `sessions/v2/<id>/log.jsonl` on the first turn. Do not flash
                    // "Transcript unavailable" while waiting for that first write.
                    if adapter_id == "fx" && first_read && err.kind() == ErrorKind::NotFound {
                        thread::sleep(Duration::from_millis(500));
                        continue;
                    }
                    // A single miss is normal while Claude is mid-write; a file that
                    // stays unreadable means the timeline has quietly stalled, so
                    // surface that once (cleared above when reads recover).
                    read_failures = read_failures.saturating_add(1);
                    if read_failures == READ_FAILURE_NOTICE_THRESHOLD && !notice_active {
                        notice_active = true;
                        state.emit(transcript_notice(
                            &agent_id,
                            &transcript_path,
                            Some("Transcript unavailable"),
                        ));
                    }
                    thread::sleep(Duration::from_millis(500));
                    continue;
                }
            };

            if !first_read && !snapshot.reset && snapshot.data.is_empty() {
                thread::sleep(Duration::from_millis(350));
                continue;
            }
            let pending_workspace = {
                let Ok(_tail_lease) = tail_gate.lock() else {
                    return;
                };
                if !state.transcript_tail_is_current(&agent_id, &transcript_path, tail_generation) {
                    state.clear_transcript_tail(&agent_id, &transcript_path, tail_generation);
                    return;
                }
                let workspace_agent = if observe_snapshot_workspace && parser.workspace.is_some() {
                    state.agent(&agent_id).ok().flatten()
                } else {
                    None
                };
                if snapshot.reset || first_read || whole_document {
                    // Never replay lifecycle events from a historical snapshot.
                    consumed = snapshot.consumed_bytes;
                    let start = snapshot.start_line_index;
                    let raw_lines = snapshot.into_lines(whole_document);
                    line_index = start + raw_lines.len();
                    tail.report(tail.replace(start, &raw_lines, whole_document && !first_read));
                    let workspace = workspace_agent.as_ref().and_then(|agent| {
                        let observe = parser.workspace?;
                        raw_lines
                            .iter()
                            .rev()
                            .filter_map(|line| observe(&serde_json::from_str(line).ok()?))
                            .find(|observation| {
                                workspace_observation_belongs_to_agent(observation, Some(agent))
                            })
                    });
                    if parser.replay_when.is_some() {
                        window = ReplayWindow::default();
                        window.extend(raw_lines);
                    }
                    workspace
                } else {
                    let batch = decode_append(
                        parser,
                        &agent_id,
                        line_index,
                        consumed,
                        &snapshot.data,
                        workspace_agent.as_ref(),
                    );
                    line_index += batch.line_count;
                    consumed += snapshot.consumed_bytes;
                    if parser.replay_when.is_some() {
                        window.extend(snapshot.data.lines().map(str::to_owned));
                    }
                    if batch.replay {
                        let start = line_index - window.lines.len();
                        tail.report(tail.replace(start, window.lines.make_contiguous(), false));
                    }
                    for action in batch.actions {
                        tail.report(tail.apply(action, historical_end.as_deref()));
                    }
                    batch.workspace
                }
            };
            first_read = false;

            if let Some(observation) = pending_workspace
                && let Err(err) = record_agent_active_workspace(
                    &state,
                    &agent_id,
                    &transcript_path,
                    tail_generation,
                    &observation.cwd,
                    observation.source,
                )
            {
                state.emit(transcript_persist_error(&agent_id, &transcript_path, &err));
            }

            thread::sleep(Duration::from_millis(350));
        }
    });
}

fn workspace_observation_belongs_to_agent(
    observation: &crate::adapters::WorkspaceObservation,
    agent: Option<&AgentInfo>,
) -> bool {
    let Some(agent) = agent else {
        return false;
    };
    let Some(fork_point) = agent.fork_point.as_deref() else {
        return true;
    };
    if observation.source == crate::workspace::ActiveWorkspaceSource::Fx
        && observation.session_id.is_none()
    {
        return observation
            .observed_at_millis
            .is_some_and(|observed_at| observed_at >= agent.created_at);
    }
    let belongs_to_child = agent
        .session_id
        .as_deref()
        .filter(|session_id| *session_id != fork_point)
        .is_some_and(|session_id| observation.session_id.as_deref() == Some(session_id));
    if !belongs_to_child {
        return false;
    }
    // Claude rewrites copied fork history's top-level `sessionId` to the child
    // id, so identity alone cannot distinguish inherited commands. Their record
    // timestamps still predate the Qmux child. Requiring a timestamp at or after
    // child creation retains the first real child command even when it is already
    // present in the initial snapshot, while leaving the launch cwd authoritative
    // until then.
    observation.source != crate::workspace::ActiveWorkspaceSource::Claude
        || observation
            .observed_at_millis
            .is_some_and(|observed_at| observed_at >= agent.created_at)
}

/// Re-resolves the currently bound transcript without waiting for another file
/// append. Tree-shaped agents use this after moving their in-memory active leaf:
/// Pi can navigate to an existing entry without writing a new JSONL record, so
/// the lifecycle notification itself is the only signal that the visible path
/// changed.
pub fn refresh_transcript_turns(
    state: &AppState,
    agent_id: &str,
    transcript_path: &str,
    adapter_id: &str,
) -> Result<(), String> {
    let snapshot = read_transcript_from(Path::new(transcript_path), 0)
        .map_err(|err| format!("failed to read {transcript_path}: {err}"))?;
    let adapter = state.adapters().get(adapter_id)?;
    let whole_document = transcript_is_whole_json_document(Path::new(transcript_path));
    let start = snapshot.start_line_index;
    let lines = snapshot.into_lines(whole_document);
    TranscriptTail {
        state,
        agent_id,
        path: transcript_path,
        adapter,
    }
    .replace(start, &lines, whole_document)
}

/// Parses a transcript file into `Turn`s for read-only inspection without
/// mutating live agent state or starting a background tailer.
pub fn read_transcript_turns_readonly(
    state: &AppState,
    adapter_id: &str,
    transcript_path: &str,
    owner_id: &str,
) -> Result<(Vec<Turn>, bool), String> {
    let snapshot = read_transcript_from(Path::new(transcript_path), 0)
        .map_err(|err| format!("failed to read {transcript_path}: {err}"))?;
    let truncated = snapshot.start_line_index > 0;
    let start = snapshot.start_line_index;
    let lines = snapshot.into_lines(transcript_is_whole_json_document(Path::new(
        transcript_path,
    )));
    let adapter = state.adapters().get(adapter_id)?;
    Ok((
        adapter.resolve_transcript_turns_at_leaf(owner_id, start, &lines, None),
        truncated,
    ))
}

fn agent_native_leaf_id(state: &AppState, agent_id: &str) -> Option<String> {
    state
        .agent(agent_id)
        .ok()
        .flatten()
        .and_then(|agent| agent.native_leaf_id)
}

/// Consecutive failed reads (at 500ms each, ~3s) before the bound transcript file
/// being unreadable is surfaced as an unexpected state rather than a write race.
const READ_FAILURE_NOTICE_THRESHOLD: u32 = 6;
// The UI/state retain at most 200 parsed turns. Keep substantially more raw records
// for branch/rollback resolution, but never retain or read an unbounded transcript.
const TRANSCRIPT_TAIL_LINE_LIMIT: usize = 20_000;
const TRANSCRIPT_TAIL_BYTE_LIMIT: u64 = 16 * 1024 * 1024;
const BOUNDARY_BYTES: usize = 128;

/// Devin `--export` (and Devin's native transcripts) are pretty-printed ATIF
/// JSON objects rewritten as a whole file after each turn, not JSONL. The tailer
/// must reread from byte 0 and the parser must see the opening `{`.
fn transcript_is_whole_json_document(path: &Path) -> bool {
    path.extension().and_then(|ext| ext.to_str()) == Some("json")
}

/// Evict from the front without moving thousands of strings on every append.
/// Only a replay needs a contiguous slice for the provider's resolver.
#[derive(Default)]
struct ReplayWindow {
    lines: VecDeque<String>,
    bytes: usize,
}

impl ReplayWindow {
    fn extend(&mut self, records: impl IntoIterator<Item = String>) {
        for record in records {
            self.bytes += record.len() + 1;
            self.lines.push_back(record);
            while self.lines.len() > TRANSCRIPT_TAIL_LINE_LIMIT
                || self.bytes > TRANSCRIPT_TAIL_BYTE_LIMIT as usize
            {
                self.bytes -= self.lines.pop_front().unwrap().len() + 1;
            }
        }
    }
}

fn transcript_lifecycle_agent_event(
    state: &AppState,
    agent_id: &str,
    transcript_path: &str,
    lifecycle_event: TranscriptLifecycleEvent,
) -> Result<Option<QmuxEvent>, String> {
    let Some(agent) = state.agent(agent_id)? else {
        return Ok(None);
    };
    if lifecycle_event == TranscriptLifecycleEvent::TurnStarted {
        // Codex can append the replacement turn immediately after an abort while its
        // UserPromptSubmit hook races the 350ms transcript poll. Only revive the
        // interruption state we set ourselves: a delayed task_started from a turn
        // whose idle signal already reached Done must not resurrect completed work.
        if !matches!(agent.status, AgentStatus::AwaitingInput) {
            return Ok(None);
        }
        state.set_agent_status(agent_id, AgentStatus::Running)?;
        return transcript_lifecycle_updated_agent_event(
            state,
            agent_id,
            transcript_path,
            lifecycle_event,
            "agent.running",
        );
    }
    // Denying or dismissing a permission prompt can end the turn without a
    // resolving hook. Its live transcript marker must settle that working
    // status too, using the same queue and outstanding-send guards below.
    if !matches!(
        agent.status,
        AgentStatus::Starting | AgentStatus::Running | AgentStatus::AwaitingPermission
    ) {
        return Ok(None);
    }
    // Parent completion must honor the same live-child guard as adapter Stop
    // hooks. Do this before touching send tracking or advancing queues/waiters.
    // A child stop alone is not a parent completion: adapters may still need a
    // synthesis turn. Do not recover this marker by scanning historical records;
    // safe deferral needs current-turn identity shared by the hook and tail paths.
    if lifecycle_event == TranscriptLifecycleEvent::TurnCompleted
        && state.agent_has_active_subagents(agent_id)?
    {
        return Ok(None);
    }
    // If a normal Stop/idle hook already drained a queued turn, a late transcript
    // abort or completion marker belongs to the previous turn. Do not drain again
    // while that queued send is still waiting for its prompt-submit echo.
    //
    // TUI command turns run hooklessly, so their queued send record can only be
    // stale by the time a transcript lifecycle event arrives.
    let _ = state.clear_agent_outstanding_sends_by(agent_id, |send| {
        send.source == AgentSendSource::QueuedTurn && is_tui_command_turn(&send.text)
    });
    if state.agent_has_outstanding_send_source(agent_id, AgentSendSource::QueuedTurn)? {
        return Ok(None);
    }

    if lifecycle_event == TranscriptLifecycleEvent::TurnCompleted {
        return match advance_after_idle(state, agent_id) {
            Ok(IdleResolution::Drained) => transcript_lifecycle_updated_agent_event(
                state,
                agent_id,
                transcript_path,
                lifecycle_event,
                "agent.running",
            ),
            Ok(IdleResolution::Paused | IdleResolution::Idle) => {
                transcript_lifecycle_updated_agent_event(
                    state,
                    agent_id,
                    transcript_path,
                    lifecycle_event,
                    "agent.done",
                )
            }
            Err(err) => Ok(Some(QmuxEvent::new(
                "agent.queue_error",
                agent.pane_id,
                Some(agent_id.to_string()),
                json!({
                    "error": err,
                    "transcriptLifecycleEvent": lifecycle_event.as_str(),
                    "transcriptPath": transcript_path,
                }),
            ))),
        };
    }

    match advance_after_interruption(state, agent_id) {
        Ok(IdleResolution::Drained) => transcript_lifecycle_updated_agent_event(
            state,
            agent_id,
            transcript_path,
            lifecycle_event,
            "agent.running",
        ),
        Ok(IdleResolution::Paused | IdleResolution::Idle) => {
            transcript_lifecycle_updated_agent_event(
                state,
                agent_id,
                transcript_path,
                lifecycle_event,
                "agent.interrupted",
            )
        }
        Err(err) => Ok(Some(QmuxEvent::new(
            "agent.queue_error",
            agent.pane_id,
            Some(agent_id.to_string()),
            json!({
                "error": err,
                "transcriptLifecycleEvent": lifecycle_event.as_str(),
                "transcriptPath": transcript_path,
            }),
        ))),
    }
}

fn transcript_lifecycle_updated_agent_event(
    state: &AppState,
    agent_id: &str,
    transcript_path: &str,
    lifecycle_event: TranscriptLifecycleEvent,
    event_type: &str,
) -> Result<Option<QmuxEvent>, String> {
    let Some(agent) = state.agent(agent_id)? else {
        return Ok(None);
    };
    Ok(Some(QmuxEvent::new(
        event_type,
        agent.pane_id.clone(),
        Some(agent.id.clone()),
        json!({
            "agent": agent,
            "transcriptLifecycleEvent": lifecycle_event.as_str(),
            "transcriptPath": transcript_path,
        }),
    )))
}

fn recover_missing_transcript(
    state: &AppState,
    agent_id: &str,
    bound_path: &str,
    missing_path: &Path,
    adapter_id: &str,
) -> Result<Option<String>, String> {
    if adapter_id != "claude"
        || missing_path.starts_with(state.config().workspace_root.join("remote-transcripts"))
    {
        return Ok(None);
    }

    let Some(dir) = missing_path.parent() else {
        return Ok(None);
    };
    let candidates = gather_transcript_candidates(dir)?;
    // Never recover onto a file another agent is already tailing — in a shared
    // project directory the newest JSONL by mtime is frequently a sibling agent's
    // live session, which would silently bind this agent to the wrong transcript.
    let excluded = other_agent_transcript_paths(state, agent_id);
    let Some(candidate) = select_newest_transcript_candidate(&candidates, &excluded, bound_path)
    else {
        return Ok(None);
    };
    let recovered_path = candidate.path.display().to_string();
    if recovered_path == bound_path {
        return Ok(None);
    }

    // Apply the rebind as a field-scoped mutation under the model lock rather than
    // a whole-struct `update_agent` from a snapshot read outside it. Between such a
    // read and the write, another thread can set this agent's status or session_id
    // (an idle Stop hook, or a SessionStart on the control-socket thread) — and
    // writing the stale snapshot back would revert those fields, losing the real
    // session id (breaking fork/resume) or leaving the agent stuck Running with its
    // queue undrained. Re-check the binding inside the closure so recovery only
    // fires while the agent is still pointing at the now-missing path.
    let applied = std::cell::Cell::new(false);
    let Some(agent) = state.mutate_agent(agent_id, |agent| {
        if agent.transcript_path.as_deref() == Some(bound_path) {
            agent.session_id = candidate.session_id.clone();
            agent.transcript_path = Some(recovered_path.clone());
            applied.set(true);
        }
    })?
    else {
        return Ok(None);
    };
    if !applied.get() {
        // The binding changed under us between deciding to recover and taking the
        // lock; leave whoever rebound it in charge.
        return Ok(None);
    }
    state.emit(QmuxEvent::new(
        "agent.transcript_recovered",
        agent.pane_id.clone(),
        Some(agent.id.clone()),
        json!({
            "agent": agent,
            "missingPath": bound_path,
            "transcriptPath": recovered_path,
        }),
    ));

    Ok(Some(recovered_path))
}

#[derive(Clone, Debug)]
pub(crate) struct TranscriptCandidate {
    pub(crate) path: PathBuf,
    pub(crate) modified: SystemTime,
    pub(crate) session_id: Option<String>,
}

/// All `*.jsonl` transcript files in `dir`, each paired with its mtime and the
/// session id read from its filename. Shared by auto-recovery and the manual
/// session picker so both reason over the same candidate set.
fn gather_transcript_candidates(dir: &Path) -> Result<Vec<TranscriptCandidate>, String> {
    gather_transcript_candidates_in(dir, false)
}

pub(crate) fn gather_transcript_candidates_recursive(
    dir: &Path,
) -> Result<Vec<TranscriptCandidate>, String> {
    gather_transcript_candidates_in(dir, true)
}

fn gather_transcript_candidates_in(
    dir: &Path,
    recursive: bool,
) -> Result<Vec<TranscriptCandidate>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => {
            return Err(format!(
                "failed to inspect transcript directory {}: {err}",
                dir.display()
            ));
        }
    };

    let mut candidates = Vec::new();
    for entry in entries {
        let Ok(entry) = entry else {
            continue;
        };
        let path = entry.path();
        // DirectoryEntry::metadata follows symlinks. Recursing on that result lets a
        // link cycle overflow the stack and lets a link under the global Codex session
        // root pull unrelated filesystem trees into the picker scan. Classify with
        // lstat-style file_type instead and ignore links entirely.
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        if file_type.is_dir() {
            if recursive {
                candidates.extend(gather_transcript_candidates_in(&path, true)?);
            }
            continue;
        }
        if !file_type.is_file()
            || path.extension().and_then(|extension| extension.to_str()) != Some("jsonl")
        {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        let Ok(modified) = metadata.modified() else {
            continue;
        };
        candidates.push(TranscriptCandidate {
            session_id: session_id_from_transcript_path(&path),
            path,
            modified,
        });
    }

    Ok(candidates)
}

/// Transcript paths bound to agents other than `agent_id`, so recovery can avoid
/// stealing a sibling agent's live session.
fn other_agent_transcript_paths(state: &AppState, agent_id: &str) -> HashSet<String> {
    state
        .list_agents()
        .unwrap_or_default()
        .into_iter()
        .filter(|agent| agent.id != agent_id)
        .filter_map(|agent| agent.transcript_path)
        .collect()
}

/// Newest candidate by mtime, ignoring the now-missing bound path and any file
/// another agent is tailing. Path is a stable tiebreaker for equal mtimes.
fn select_newest_transcript_candidate(
    candidates: &[TranscriptCandidate],
    excluded: &HashSet<String>,
    bound_path: &str,
) -> Option<TranscriptCandidate> {
    candidates
        .iter()
        .filter(|candidate| {
            let path = candidate.path.display().to_string();
            path != bound_path && !excluded.contains(&path)
        })
        .max_by(|left, right| {
            left.modified
                .cmp(&right.modified)
                .then(left.path.cmp(&right.path))
        })
        .cloned()
}

/// Cap on how many sessions the picker offers, newest first — old projects can
/// accumulate hundreds of JSONL files and the user only ever wants a recent one.
const MAX_TRANSCRIPT_OPTIONS: usize = 30;

/// Characters of the first usable user message shown as a session preview.
const PREVIEW_MAX_CHARS: usize = 90;
const PREVIEW_USER_MESSAGE_LOOKAHEAD_LIMIT: usize = 5;
// Session previews never need to parse an enormous tool-result record. Keep the
// picker memory bounded even when a transcript contains a single pathological line.
const TRANSCRIPT_META_LINE_LIMIT: u64 = 1024 * 1024;

/// One selectable session for the right pane's transcript picker.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptOption {
    pub path: String,
    pub session_id: Option<String>,
    pub modified_ms: u128,
    pub preview: Option<String>,
    pub line_count: usize,
    /// This is the transcript the agent is currently bound to.
    pub is_active: bool,
    /// Another agent is tailing this file; selecting it would collide.
    pub bound_to_other_agent: bool,
}

fn transcript_listing_root(agent: &AgentInfo, current_path: &Path) -> Option<PathBuf> {
    if agent.adapter == "codex" {
        codex_sessions_root(current_path)
    } else if agent.adapter == "grok" && is_grok_native_transcript(current_path) {
        grok_session_group_root(current_path)
    } else if agent.adapter == "fx" && is_fx_native_transcript(current_path) {
        fx_sessions_root(current_path)
    } else {
        current_path.parent().map(Path::to_path_buf)
    }
}

fn is_fx_native_transcript(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()) == Some("log.jsonl")
}

fn fx_sessions_root(path: &Path) -> Option<PathBuf> {
    path.parent()?.parent().map(Path::to_path_buf)
}

fn fx_transcript_header(path: &Path) -> Option<(String, bool)> {
    use std::os::unix::fs::OpenOptionsExt;
    let file = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .ok()?;
    if !file.metadata().ok()?.is_file() {
        return None;
    }
    let mut reader = BufReader::new(file);
    let mut first = Vec::new();
    let read = reader
        .by_ref()
        .take(TRANSCRIPT_META_LINE_LIMIT + 1)
        .read_until(b'\n', &mut first)
        .ok()?;
    if read == 0 || first.len() as u64 > TRANSCRIPT_META_LINE_LIMIT {
        return None;
    }
    let line = std::str::from_utf8(&first).ok()?;
    let value = serde_json::from_str::<Value>(line.trim_end_matches(['\n', '\r'])).ok()?;
    if value.get("kind").and_then(Value::as_str) != Some("session_created") {
        return None;
    }
    let cwd = string_field(&value, "workspace")?;
    let is_root = value.get("role").and_then(Value::as_str) == Some("root");
    Some((cwd, is_root))
}

fn gather_fx_transcript_candidates(dir: &Path) -> Result<Vec<TranscriptCandidate>, String> {
    let entries = match fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(err) if err.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(err) => {
            return Err(format!(
                "failed to read fx sessions directory {}: {err}",
                dir.display()
            ));
        }
    };
    let mut candidates = Vec::new();
    for entry in entries.flatten() {
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if !file_type.is_dir() {
            continue;
        }
        let dir_name = entry.file_name();
        let Some(session_id) = dir_name
            .to_str()
            .and_then(crate::adapters::fx::valid_fx_session_id)
            .map(ToString::to_string)
        else {
            continue;
        };
        let log_path = entry.path().join("log.jsonl");
        let Ok(meta) = fs::symlink_metadata(&log_path) else {
            continue;
        };
        if !meta.file_type().is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(UNIX_EPOCH);
        candidates.push(TranscriptCandidate {
            path: log_path,
            modified,
            session_id: Some(session_id),
        });
    }
    Ok(candidates)
}

fn is_grok_native_transcript(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()) == Some("chat_history.jsonl")
}

fn grok_session_group_root(path: &Path) -> Option<PathBuf> {
    path.parent()?.parent().map(Path::to_path_buf)
}

fn codex_sessions_root(path: &Path) -> Option<PathBuf> {
    path.ancestors()
        .find(|ancestor| ancestor.file_name().and_then(|name| name.to_str()) == Some("sessions"))
        .map(Path::to_path_buf)
}

fn transcript_session_id(
    agent: &AgentInfo,
    path: &Path,
    fallback: Option<String>,
) -> Option<String> {
    if agent.adapter == "codex" {
        return codex_transcript_session_id(path).or(fallback);
    }
    if agent.adapter == "grok" && is_grok_native_transcript(path) {
        return path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .map(ToString::to_string)
            .or(fallback);
    }
    if agent.adapter == "fx" && is_fx_native_transcript(path) {
        return path
            .parent()
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            .and_then(crate::adapters::fx::valid_fx_session_id)
            .map(ToString::to_string)
            .or(fallback);
    }
    fallback
}

pub(crate) fn codex_transcript_session_id(path: &Path) -> Option<String> {
    read_codex_transcript_session_id(path).ok().flatten()
}

pub(crate) fn read_codex_transcript_session_id(path: &Path) -> Result<Option<String>, String> {
    let file = fs::File::open(path)
        .map_err(|err| format!("failed to open Codex transcript {}: {err}", path.display()))?;
    let mut reader = BufReader::new(file);
    let mut first = String::new();
    let bytes = reader
        .read_line(&mut first)
        .map_err(|err| format!("failed to read Codex transcript {}: {err}", path.display()))?;
    if bytes == 0 {
        return Ok(None);
    }

    let terminated = first.ends_with('\n');
    let first = first.trim_end_matches(['\n', '\r']);
    let value = match serde_json::from_str::<Value>(first) {
        Ok(value) => value,
        Err(_) if !terminated => return Ok(None),
        Err(err) => {
            return Err(format!(
                "Codex transcript {} does not start with valid JSON: {err}",
                path.display()
            ));
        }
    };
    if value.get("type").and_then(Value::as_str) != Some("session_meta") {
        return Err(format!(
            "Codex transcript {} does not start with session_meta",
            path.display()
        ));
    }
    Ok(value
        .get("payload")
        .and_then(|payload| string_field(payload, "id")))
}

/// The working directory recorded in a Codex rollout's leading `session_meta`
/// line. Codex stores every project's sessions in one global tree (unlike Claude's
/// per-project session directories), so this is how the picker scopes its listing
/// to the current session's project. Best-effort: an unreadable file, an empty
/// file, or a first line that isn't a `session_meta` with a `cwd` yields `None`.
pub(crate) fn codex_transcript_cwd(path: &Path) -> Option<String> {
    let file = fs::File::open(path).ok()?;
    let mut reader = BufReader::new(file);
    let mut first = String::new();
    if reader.read_line(&mut first).ok()? == 0 {
        return None;
    }
    let first = first.trim_end_matches(['\n', '\r']);
    let value = serde_json::from_str::<Value>(first).ok()?;
    if value.get("type").and_then(Value::as_str) != Some("session_meta") {
        return None;
    }
    value
        .get("payload")
        .and_then(|payload| string_field(payload, "cwd"))
}

pub(crate) fn string_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .map(ToOwned::to_owned)
}

/// Sessions in the agent's transcript directory, newest first, for the manual
/// picker. Empty when the agent has no transcript path yet (nothing to scan).
pub fn list_agent_transcripts(
    state: &AppState,
    agent_id: &str,
) -> Result<Vec<TranscriptOption>, String> {
    let Some(agent) = state.agent(agent_id)? else {
        return Ok(Vec::new());
    };
    // Legacy OpenCode integration used one combined `<agent>.jsonl` file. It has
    // no safe session boundaries, so keep the picker hidden until SessionStart
    // rotates the binding into `<agent>/<session>.jsonl`.
    if agent.adapter == "opencode"
        && agent
            .transcript_path
            .as_deref()
            .and_then(|path| Path::new(path).parent())
            .and_then(Path::file_name)
            .and_then(|name| name.to_str())
            != Some(agent.id.as_str())
    {
        return Ok(Vec::new());
    }
    let Some(current_path) = agent.transcript_path.clone() else {
        return Ok(Vec::new());
    };
    let current = Path::new(&current_path);
    let Some(dir) = transcript_listing_root(&agent, current) else {
        return Ok(Vec::new());
    };

    let mut candidates = if agent.adapter == "codex" {
        let mut candidates = gather_transcript_candidates_recursive(&dir)?;
        // Codex keeps every project's rollouts in one global `sessions` tree, so the
        // recursive scan above sees sessions from unrelated directories. Scope the
        // picker to the project the current session ran in — its `session_meta` cwd —
        // so it lists only same-project sessions, matching Claude's naturally
        // per-project listing. If the active rollout's cwd can't be read, fall back to
        // the unfiltered list rather than hiding everything.
        if let Some(project_cwd) = codex_transcript_cwd(current) {
            candidates.retain(|candidate| {
                candidate.path.as_path() == current
                    || codex_transcript_cwd(&candidate.path).as_deref()
                        == Some(project_cwd.as_str())
            });
        }
        candidates
    } else if agent.adapter == "grok" && is_grok_native_transcript(current) {
        let mut candidates = gather_transcript_candidates_recursive(&dir)?;
        candidates.retain(|candidate| is_grok_native_transcript(&candidate.path));
        candidates
    } else if agent.adapter == "fx" && is_fx_native_transcript(current) {
        let mut candidates = gather_fx_transcript_candidates(&dir)?;
        let project_cwd = fx_transcript_header(current)
            .map(|(cwd, _)| cwd)
            .or_else(|| {
                (!agent.worktree_dir.trim().is_empty()).then(|| agent.worktree_dir.clone())
            });
        let expected_canonical = project_cwd.as_deref().map(canonical_dir_string);
        candidates.retain(|candidate| {
            if candidate.path.as_path() == current {
                return true;
            }
            let Some((cwd, is_root)) = fx_transcript_header(&candidate.path) else {
                return false;
            };
            is_root
                && expected_canonical
                    .as_deref()
                    .is_none_or(|expected| expected == canonical_dir_string(&cwd))
        });
        candidates
    } else {
        gather_transcript_candidates(&dir)?
    };
    candidates.sort_by(|left, right| {
        right
            .modified
            .cmp(&left.modified)
            .then(left.path.cmp(&right.path))
    });

    let other = other_agent_transcript_paths(state, agent_id);
    let options = candidates
        .into_iter()
        .take(MAX_TRANSCRIPT_OPTIONS)
        .map(|candidate| {
            let path = candidate.path.display().to_string();
            let (preview, line_count) = read_transcript_meta(&candidate.path);
            TranscriptOption {
                is_active: path == current_path,
                bound_to_other_agent: other.contains(&path),
                modified_ms: candidate
                    .modified
                    .duration_since(UNIX_EPOCH)
                    .map(|since| since.as_millis())
                    .unwrap_or(0),
                session_id: transcript_session_id(&agent, &candidate.path, candidate.session_id),
                preview,
                line_count,
                path,
            }
        })
        .collect();

    Ok(options)
}

/// Writes only the binding fields, through `mutate_agent`: validation reads
/// files, and a whole-struct `update_agent` of the snapshot taken before it
/// would revert any status / pane / paused change a hook or the queue made in
/// the meantime (e.g. a Stop that settled Done reverted to Running).
fn apply_transcript_rebind(
    state: &AppState,
    agent_id: &str,
    validated_against: Option<&str>,
    session_id: Option<String>,
    transcript_path: Option<String>,
) -> Result<AgentInfo, String> {
    let mut raced = false;
    let updated = state.mutate_agent(agent_id, |live| {
        // A concurrent rebind (SessionStart, recovery, another picker click)
        // owns the binding now; a choice validated against the previous
        // binding's directory must not overwrite it.
        if live.transcript_path.as_deref() != validated_against {
            raced = true;
            return;
        }
        live.session_id = session_id;
        live.transcript_path = transcript_path;
    })?;
    match updated {
        Some(_) if raced => {
            Err("transcript binding changed; reopen the session picker".to_string())
        }
        Some(updated) => Ok(updated),
        None => Err(format!("agent {agent_id} not found")),
    }
}

/// Repoints an agent at `path` and restarts its tail there, or clears the current
/// binding when `path` is `None`. The old tail stops itself once it sees the agent
/// no longer pointing at its file.
pub fn set_agent_transcript(
    state: &AppState,
    agent_id: &str,
    path: Option<&str>,
) -> Result<AgentInfo, String> {
    let Some(agent) = state.agent(agent_id)? else {
        return Err(format!("agent {agent_id} not found"));
    };
    let rebind = |session_id: Option<String>, transcript_path: Option<String>| {
        apply_transcript_rebind(
            state,
            agent_id,
            agent.transcript_path.as_deref(),
            session_id,
            transcript_path,
        )
    };
    let Some(path) = path else {
        return rebind(None, None);
    };

    let candidate = Path::new(path);
    let is_devin_json = agent.adapter == "devin"
        && candidate
            .extension()
            .and_then(|extension| extension.to_str())
            == Some("json");
    if candidate
        .extension()
        .and_then(|extension| extension.to_str())
        != Some("jsonl")
        && !is_devin_json
    {
        return Err("transcript must be a .jsonl file".to_string());
    }
    if !candidate.is_file() {
        return Err(format!("transcript {path} does not exist"));
    }
    // Confinement needs a reference directory. A repoint is only ever offered by
    // the session picker, which scans the directory of the agent's *current*
    // transcript (`transcript_listing_root`) — so with no current transcript
    // there is no legitimate source directory. Refuse instead of binding an
    // arbitrary `.jsonl`: otherwise a caller (e.g. a compromised webview) could
    // `set_agent_transcript(id, null)` to clear the binding and then bind any
    // `.jsonl` on disk, turning this into an unconfined transcript-read
    // primitive over sessions from unrelated projects. qmux discovers the
    // initial transcript itself via the adapter's SessionStart hook.
    let Some(current) = agent.transcript_path.as_deref() else {
        return Err("cannot repoint a transcript before this agent has an active one".to_string());
    };
    let current = Path::new(current);
    if agent.adapter == "codex" {
        let Some(root) = codex_sessions_root(current) else {
            return Err("transcript is outside the agent's session directory".to_string());
        };
        let root = root.canonicalize().map_err(|err| {
            format!(
                "failed to resolve transcript session directory {}: {err}",
                root.display()
            )
        })?;
        let candidate_root = candidate
            .canonicalize()
            .map_err(|err| format!("failed to resolve transcript {path}: {err}"))?;
        if !candidate_root.starts_with(root) {
            return Err("transcript is outside the agent's session directory".to_string());
        }
        // Mirror the picker's project scoping: a Codex rollout from a different
        // project (a different `session_meta` cwd) must not be bound here, even
        // though it shares the global sessions root. Lenient when either cwd can't
        // be read, so an unparseable rollout still binds rather than hard-failing.
        if let Some(project_cwd) = codex_transcript_cwd(current)
            && let Some(candidate_cwd) = codex_transcript_cwd(candidate)
            && project_cwd != candidate_cwd
        {
            return Err("transcript belongs to a different project".to_string());
        }
    } else if agent.adapter == "grok" && is_grok_native_transcript(current) {
        validate_grok_transcript_candidate(current, candidate)?;
    } else if agent.adapter == "fx" && is_fx_native_transcript(current) {
        validate_fx_transcript_candidate(&agent, current, candidate)?;
    } else if current.parent() != candidate.parent() {
        return Err("transcript is outside the agent's session directory".to_string());
    }

    let already_bound = agent.transcript_path.as_deref() == Some(path);
    let session_id = transcript_session_id(
        &agent,
        candidate,
        session_id_from_transcript_path(candidate),
    );
    let agent = rebind(session_id, Some(path.to_string()))?;
    // Clear any recovery/ambiguity notice tied to the previous binding.
    state.emit(transcript_notice(agent_id, path, None));
    if !already_bound {
        start_historical_transcript_tail(
            state.clone(),
            agent_id.to_string(),
            path.to_string(),
            agent.adapter.clone(),
        );
    }

    Ok(agent)
}

fn validate_grok_transcript_candidate(current: &Path, candidate: &Path) -> Result<(), String> {
    if !is_grok_native_transcript(candidate) {
        return Err("Grok transcript must be a chat_history.jsonl file".to_string());
    }
    let root = grok_session_group_root(current)
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?
        .canonicalize()
        .map_err(|err| format!("failed to resolve Grok session directory: {err}"))?;
    let candidate = candidate
        .canonicalize()
        .map_err(|err| format!("failed to resolve Grok transcript: {err}"))?;
    let candidate_group = candidate
        .parent()
        .and_then(Path::parent)
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?;
    if candidate_group != root {
        return Err("transcript is outside the agent's session directory".to_string());
    }
    Ok(())
}

fn canonical_dir_string(path: &str) -> String {
    fs::canonicalize(path)
        .map(|resolved| resolved.display().to_string())
        .unwrap_or_else(|_| path.to_string())
}

fn validate_fx_transcript_candidate(
    agent: &AgentInfo,
    current: &Path,
    candidate: &Path,
) -> Result<(), String> {
    if !is_fx_native_transcript(candidate) {
        return Err("fx transcript must be a log.jsonl file".to_string());
    }
    if candidate
        .components()
        .any(|c| c == std::path::Component::ParentDir)
    {
        return Err("transcript path must not contain parent traversal".to_string());
    }
    let raw_meta = fs::symlink_metadata(candidate)
        .map_err(|err| format!("failed to inspect fx transcript: {err}"))?;
    if !raw_meta.file_type().is_file() {
        return Err("fx transcript must be a regular file".to_string());
    }
    let raw_parent = candidate
        .parent()
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?;
    let parent_meta = fs::symlink_metadata(raw_parent)
        .map_err(|err| format!("failed to inspect fx session directory: {err}"))?;
    if !parent_meta.file_type().is_dir() {
        return Err("fx session directory must not be a symlink".to_string());
    }
    let root = fx_sessions_root(current)
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?
        .canonicalize()
        .map_err(|err| format!("failed to resolve fx session directory: {err}"))?;
    let canonical_candidate = candidate
        .canonicalize()
        .map_err(|err| format!("failed to resolve fx transcript: {err}"))?;
    let session_dir = canonical_candidate
        .parent()
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?;
    let valid_session_dir = session_dir
        .file_name()
        .and_then(|name| name.to_str())
        .and_then(crate::adapters::fx::valid_fx_session_id)
        .is_some();
    if !valid_session_dir {
        return Err("transcript is not in a valid fx session directory".to_string());
    }
    let candidate_root = session_dir
        .parent()
        .ok_or_else(|| "transcript is outside the agent's session directory".to_string())?;
    if candidate_root != root {
        return Err("transcript is outside the agent's session directory".to_string());
    }
    let (candidate_cwd, is_root) = fx_transcript_header(&canonical_candidate)
        .ok_or_else(|| "failed to read fx session header from transcript".to_string())?;
    if !is_root {
        return Err("cannot bind a subagent fx transcript directly".to_string());
    }
    let project_cwd = fx_transcript_header(current)
        .map(|(cwd, _)| cwd)
        .or_else(|| (!agent.worktree_dir.trim().is_empty()).then(|| agent.worktree_dir.clone()));
    if let Some(project_cwd) = project_cwd
        && canonical_dir_string(&project_cwd) != canonical_dir_string(&candidate_cwd)
    {
        return Err("transcript belongs to a different project".to_string());
    }
    Ok(())
}

/// Reads a transcript's first usable user-message preview and total line count with
/// bounded memory — best-effort, so an unreadable file yields `(None, 0)`. Oversized
/// records still count as lines but are not parsed for previews.
pub(crate) fn read_transcript_meta(path: &Path) -> (Option<String>, usize) {
    let Ok(file) = fs::File::open(path) else {
        return (None, 0);
    };
    let mut reader = BufReader::new(file);
    let mut line = Vec::new();
    let mut line_count = 0;
    let mut preview = None;
    let mut user_messages_seen = 0;
    loop {
        line.clear();
        let read = match reader
            .by_ref()
            .take(TRANSCRIPT_META_LINE_LIMIT + 1)
            .read_until(b'\n', &mut line)
        {
            Ok(read) => read,
            Err(_) => break,
        };
        if read == 0 {
            break;
        }
        let complete = line.last() == Some(&b'\n');
        let oversized = !complete && line.len() as u64 > TRANSCRIPT_META_LINE_LIMIT;
        if oversized && discard_through_newline(&mut reader).is_err() {
            break;
        }
        line_count += 1;
        if oversized
            || preview.is_some()
            || user_messages_seen >= PREVIEW_USER_MESSAGE_LOOKAHEAD_LIMIT
        {
            continue;
        }
        let Ok(line) = std::str::from_utf8(&line) else {
            continue;
        };
        let Ok(value) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if value.get("synthetic_reason").is_some() {
            continue;
        }
        let message = transcript_message_value(&value);
        let is_user = value.get("type").and_then(Value::as_str) == Some("user")
            || value.get("role").and_then(Value::as_str) == Some("user")
            || message
                .and_then(|message| message.get("role"))
                .and_then(Value::as_str)
                == Some("user");
        if !is_user {
            continue;
        }
        let fx_user_text = (value.get("kind").and_then(Value::as_str) == Some("item")
            && value.get("type").and_then(Value::as_str) == Some("user"))
        .then(|| value.get("data").and_then(|data| data.get("text")))
        .flatten();
        if let Some(text) = preview_text_content(
            fx_user_text.or_else(|| message.and_then(|message| message.get("content"))),
        ) {
            let unwrapped = unwrap_user_query_envelope(&text);
            let trimmed = unwrapped.trim();
            if !trimmed.is_empty() {
                user_messages_seen += 1;
                if let Some(clean) = session_preview_text(&unwrapped) {
                    preview = Some(truncate_preview(&clean));
                }
            }
        }
    }
    (preview, line_count)
}

fn discard_through_newline(reader: &mut impl BufRead) -> std::io::Result<()> {
    loop {
        let buffer = reader.fill_buf()?;
        if buffer.is_empty() {
            return Ok(());
        }
        if let Some(index) = buffer.iter().position(|byte| *byte == b'\n') {
            reader.consume(index + 1);
            return Ok(());
        }
        let consumed = buffer.len();
        reader.consume(consumed);
    }
}

fn transcript_message_value(value: &Value) -> Option<&Value> {
    if value.get("type").and_then(Value::as_str) == Some("response_item") {
        return value
            .get("payload")
            .filter(|payload| payload.get("type").and_then(Value::as_str) == Some("message"));
    }
    Some(value.get("message").unwrap_or(value))
}

/// Textual content for previews, including prompts after attachment metadata.
/// Ignores tool results and non-text blocks.
fn preview_text_content(content: Option<&Value>) -> Option<String> {
    match content? {
        Value::String(text) => Some(text.clone()),
        Value::Array(blocks) => {
            let text = blocks
                .iter()
                .filter_map(|block| match block.get("type").and_then(Value::as_str) {
                    Some("text" | "input_text" | "output_text") => {
                        block.get("text").and_then(Value::as_str)
                    }
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n");
            (!text.is_empty()).then_some(text)
        }
        _ => None,
    }
}

/// Display-only cleanup before shortening session titles. Keep the original
/// transcript intact and preserve malformed markup and fenced code verbatim.
pub(crate) fn session_preview_text(text: &str) -> Option<String> {
    let unwrapped = unwrap_user_query_envelope(text);
    let mut rest = unwrapped.trim();
    loop {
        let Some((name, end, closing, empty)) = preview_tag(rest) else {
            break;
        };
        if closing {
            break;
        }
        if empty {
            rest = rest[end..].trim_start();
            continue;
        }
        let mut stack = vec![name];
        let mut cursor = end;
        let mut matched = None;
        while let Some(offset) = rest[cursor..].find('<') {
            cursor += offset;
            let Some((tag, size, close, single)) = preview_tag(&rest[cursor..]) else {
                cursor += 1;
                continue;
            };
            cursor += size;
            if close {
                if stack.pop() != Some(tag) {
                    break;
                }
                if stack.is_empty() {
                    matched = Some(cursor);
                    break;
                }
            } else if !single {
                stack.push(tag);
            }
        }
        let Some(end) = matched else { break };
        rest = rest[end..].trim_start();
    }
    let rest = strip_leading_tagged_instruction_blocks(rest)?.trim();
    (!rest.is_empty()).then(|| rest.to_string())
}

fn preview_tag(text: &str) -> Option<(&str, usize, bool, bool)> {
    let inner = text.strip_prefix('<')?;
    let closing = inner.starts_with('/');
    let inner = inner.strip_prefix('/').unwrap_or(inner);
    let name_end = inner
        .find(|c: char| !c.is_ascii_alphanumeric() && c != '_' && c != '-')
        .unwrap_or(inner.len());
    let name = &inner[..name_end];
    if name.is_empty() || !name.as_bytes()[0].is_ascii_alphabetic() {
        return None;
    }
    let mut quote = None;
    for (i, c) in text.char_indices().skip(1) {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
        } else if c == '>' {
            return Some((name, i + 1, closing, text[..i].trim_end().ends_with('/')));
        }
    }
    None
}

fn truncate_preview(text: &str) -> String {
    let collapsed = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if collapsed.chars().count() <= PREVIEW_MAX_CHARS {
        return collapsed;
    }
    let head: String = collapsed.chars().take(PREVIEW_MAX_CHARS).collect();
    format!("{head}…")
}

/// Strips qmux-injected tagged instruction blocks from the front of a user
/// message, mirroring `stripLeadingTaggedInstructionBlocks` in
/// src/lib/taggedInstructions.ts: repeated `# `-labelled prefix lines and
/// line-structured `<tag>…</tag>` blocks (depth-matched) are removed until
/// real content is reached. Returns `None` when nothing but instruction
/// blocks remain. Narrower than the frontend on purpose — only whole-line
/// tags are recognized, so a message merely *containing* markup is kept
/// rather than over-stripped.
pub(crate) fn strip_leading_tagged_instruction_blocks(text: &str) -> Option<&str> {
    let mut current = text;
    let mut removed = false;
    loop {
        let Some(content_start) = tagged_instruction_content_start(current) else {
            // Only `# ` label lines or blank lines remain. If blocks were
            // stripped, those labels belonged to them; otherwise the message
            // was headings all along and stays as it is.
            return if removed { None } else { Some(current) };
        };
        let content = &current[content_start..];
        let first_line_end = content.find('\n').unwrap_or(content.len());
        let first_line =
            trim_horizontal_whitespace(strip_trailing_carriage_return(&content[..first_line_end]));
        if parse_inline_tag(first_line).is_some() {
            let cut = content_start + first_line_end;
            current = current.get(cut + 1..).unwrap_or("");
            removed = true;
            continue;
        }
        let Some(opening_tag) = parse_opening_tag(first_line) else {
            // Real content: keep the remainder as-is, including any `# ` lines
            // before it — headings are content when no block follows them.
            return Some(current);
        };
        let mut depth = 1usize;
        let mut cursor = content_start + first_line_end;
        let mut block_end = None;
        while cursor < current.len() {
            let line_start = cursor + 1;
            let line_end = current[line_start..]
                .find('\n')
                .map(|index| line_start + index)
                .unwrap_or(current.len());
            let line = trim_horizontal_whitespace(strip_trailing_carriage_return(
                &current[line_start..line_end],
            ));
            if parse_opening_tag(line) == Some(opening_tag) {
                depth += 1;
            } else if parse_closing_tag(line) == Some(opening_tag) {
                depth -= 1;
                if depth == 0 {
                    block_end = Some(line_end);
                    break;
                }
            }
            cursor = line_end;
        }
        // An unterminated block is content, not an instruction wrapper.
        let Some(block_end) = block_end else {
            return Some(current);
        };
        current = current.get(block_end + 1..).unwrap_or("");
        removed = true;
    }
}

/// Cursor Agent (and Grok) wrap the user's words in a `<user_query>` envelope
/// and may prefix a `<timestamp>` metadata chip. Those tags are not injected
/// instructions — leaving them in place makes the tagged-instruction detector
/// collapse the whole turn into a `<timestamp> <user_query>` chip.
pub(crate) fn unwrap_user_query_envelope(text: &str) -> String {
    if !text.contains("<user_query>") && !text.contains("<timestamp>") {
        return text.to_string();
    }
    let without_timestamps = strip_named_tagged_blocks(text, "<timestamp>", "</timestamp>");
    unwrap_named_tagged_block(&without_timestamps, "<user_query>", "</user_query>")
        .trim()
        .to_string()
}

fn strip_named_tagged_blocks(text: &str, open: &str, close: &str) -> String {
    let mut result = String::new();
    let mut rest = text;
    loop {
        let Some(start) = rest.find(open) else {
            result.push_str(rest);
            break;
        };
        let content_start = start + open.len();
        let Some(close_rel) = rest[content_start..].find(close) else {
            result.push_str(rest);
            break;
        };
        result.push_str(&rest[..start]);
        rest = &rest[content_start + close_rel + close.len()..];
    }
    result
}

fn unwrap_named_tagged_block(text: &str, open: &str, close: &str) -> String {
    let Some(start) = text.find(open) else {
        return text.to_string();
    };
    let content_start = start + open.len();
    let Some(close_rel) = text[content_start..].find(close) else {
        return text.to_string();
    };
    let inner = text[content_start..content_start + close_rel].trim_matches(['\r', '\n']);
    let mut result = String::with_capacity(text.len() - open.len() - close.len());
    result.push_str(&text[..start]);
    result.push_str(inner);
    result.push_str(&text[content_start + close_rel + close.len()..]);
    result
}

fn tagged_instruction_content_start(text: &str) -> Option<usize> {
    let mut start = 0;
    while start < text.len() {
        let line_end = text[start..]
            .find('\n')
            .map(|index| start + index)
            .unwrap_or(text.len());
        let line = strip_trailing_carriage_return(&text[start..line_end]);
        if !is_tagged_instruction_prefix_line(line) {
            return Some(start);
        }
        if line_end == text.len() {
            return None;
        }
        start = line_end + 1;
    }
    None
}

fn is_tagged_instruction_prefix_line(line: &str) -> bool {
    line.starts_with("# ") || trim_horizontal_whitespace(line).is_empty()
}

fn strip_trailing_carriage_return(value: &str) -> &str {
    value.strip_suffix('\r').unwrap_or(value)
}

fn trim_horizontal_whitespace(value: &str) -> &str {
    value.trim_matches(|char: char| char != '\n' && char != '\r' && char.is_whitespace())
}

fn parse_inline_tag(line: &str) -> Option<&str> {
    if line.len() < 7 || !line.starts_with('<') {
        return None;
    }
    let opening_end = line.find('>')?;
    if opening_end < 2 {
        return None;
    }
    let tag = &line[1..opening_end];
    if !is_instruction_tag_name(tag) {
        return None;
    }
    let closing = format!("</{tag}>");
    line.ends_with(&closing).then_some(tag)
}

fn parse_opening_tag(line: &str) -> Option<&str> {
    if line.len() < 3 || !line.starts_with('<') || !line.ends_with('>') {
        return None;
    }
    let tag = &line[1..line.len() - 1];
    if tag == r#"qmux_instruction source="agent_driver""# {
        return Some("qmux_instruction");
    }
    is_instruction_tag_name(tag).then_some(tag)
}

fn parse_closing_tag(line: &str) -> Option<&str> {
    if line.len() < 4 || !line.starts_with("</") || !line.ends_with('>') {
        return None;
    }
    let tag = &line[2..line.len() - 1];
    is_instruction_tag_name(tag).then_some(tag)
}

fn is_instruction_tag_name(tag: &str) -> bool {
    !tag.is_empty()
        && tag
            .chars()
            .all(|char| char.is_ascii_alphanumeric() || char == '_' || char == '-')
}

/// The session id a Claude/Grok transcript path encodes: transcripts are stored as
/// `<project dir>/<session-id>.jsonl`. Shared by the session picker and the Claude
/// adapter's fork stale-payload guard so the naming convention has one owner.
pub(crate) fn session_id_from_transcript_path(path: &Path) -> Option<String> {
    path.file_stem()
        .and_then(|stem| stem.to_str())
        .filter(|stem| !stem.is_empty() && !stem.starts_with('.'))
        .map(ToString::to_string)
}

/// Builds a `transcript.notice` event carrying a short, user-facing message about
/// the tail's health. A `None` message clears any notice the UI is showing.
fn transcript_notice(agent_id: &str, path: &str, message: Option<&str>) -> QmuxEvent {
    QmuxEvent::new(
        "transcript.notice",
        None,
        Some(agent_id.to_string()),
        json!({ "message": message, "path": path }),
    )
}

/// Reports a failure to persist parsed turns (a poisoned state lock or full
/// disk) so the UI can show the timeline is no longer authoritative instead of
/// silently diverging from recovered state.
fn transcript_persist_error(agent_id: &str, path: &str, error: &str) -> QmuxEvent {
    QmuxEvent::new(
        "transcript.error",
        None,
        Some(agent_id.to_string()),
        json!({ "error": error, "path": path }),
    )
}

/// Returns the newline-terminated lines of a transcript snapshot, holding back
/// any trailing bytes after the final '\n'. A transcript record is one JSON
/// object per line ending in '\n', so content past the last newline is a record
/// still being written: parsing it would either be dropped as invalid JSON or,
/// once it completes, differ from the stored partial line and churn a full
/// timeline reset. Deferring it until its newline lands keeps the tail purely
/// append-driven.
fn complete_lines(raw: &str) -> Vec<String> {
    let complete = raw.rfind('\n').map_or("", |idx| &raw[..=idx]);
    complete.lines().map(ToString::to_string).collect()
}

/// The entire JSON document as a single record. Pretty-printed ATIF files from
/// Devin do not end in a newline, so JSONL `complete_lines` would drop the
/// closing brace.
fn whole_json_document_lines(data: String) -> Vec<String> {
    if data.is_empty() {
        Vec::new()
    } else {
        vec![data]
    }
}

/// Result of an incremental transcript read.
#[derive(Default)]
struct TranscriptRead {
    /// File content from the read offset, or the whole file when `reset` is set.
    data: String,
    /// Raw file bytes covered by `data`: the byte length of the newline-terminated
    /// prefix that was read. The tail offset must advance by this, not by
    /// `data.len()` — `from_utf8_lossy` can make `data` *longer* than the bytes read
    /// when a complete line contains an invalid byte (each becomes a 3-byte U+FFFD),
    /// and measuring the decoded string would overshoot the real file position and
    /// wedge the tail into a perpetual reset.
    consumed_bytes: u64,
    /// Absolute line index of the first returned record. Nonzero when an initial
    /// read/reset keeps only the bounded tail of a large file.
    start_line_index: usize,
    /// The file is now shorter than the requested offset (truncated or rewritten),
    /// so `data` holds the whole file and the caller must rebuild rather than append.
    reset: bool,
}

impl TranscriptRead {
    fn into_lines(self, whole_document: bool) -> Vec<String> {
        if whole_document {
            whole_json_document_lines(self.data)
        } else {
            complete_lines(&self.data)
        }
    }
}

fn read_transcript_from(path: &Path, offset: u64) -> std::io::Result<TranscriptRead> {
    TranscriptReader::default().poll(path, offset)
}

/// Keep the last successful version, including any unfinished record. An idle
/// poll need not read that record again, even if it spans megabytes.
#[derive(Default)]
struct TranscriptReader {
    previous: Option<fs::Metadata>,
    boundary: Vec<u8>,
}

impl TranscriptReader {
    fn poll(&mut self, path: &Path, offset: u64) -> std::io::Result<TranscriptRead> {
        let mut file = fs::File::open(path)?;
        let current = file.metadata()?;
        let len = current.len();
        let mut replaced = false;
        if let Some(previous) = &self.previous {
            replaced = (previous.dev(), previous.ino()) != (current.dev(), current.ino());
            if !replaced && previous.len() == len {
                if previous.modified()? == current.modified()? {
                    return Ok(TranscriptRead::default());
                }
                // A change to a partial record can still be an ordinary append.
                replaced = len == offset;
            }
        }

        let whole = transcript_is_whole_json_document(path);
        let start = if replaced { 0 } else { offset };
        let mut snapshot = if whole {
            read_whole_json_document(file, len, start)?
        } else {
            read_jsonl(&mut file, len, start, &self.boundary)?
        };
        snapshot.reset |= replaced;
        if !whole && (snapshot.reset || snapshot.consumed_bytes > 0) {
            // Compare a small overlap on growth: a truncate-and-refill can
            // preserve the old newline position while changing its contents.
            self.boundary.clear();
            let data = &snapshot.data;
            let start = data.ceil_char_boundary(data.len().saturating_sub(BOUNDARY_BYTES));
            let suffix = &data[start..];
            // Lossy decoding changes the byte representation; fall back to
            // checking just the newline when this overlap may be lossy.
            if suffix.len() as u64 <= snapshot.consumed_bytes && !suffix.contains('\u{fffd}') {
                self.boundary.extend_from_slice(suffix.as_bytes());
            }
        }
        self.previous = Some(current);
        Ok(snapshot)
    }
}

fn read_jsonl(
    file: &mut fs::File,
    len: u64,
    offset: u64,
    boundary: &[u8],
) -> std::io::Result<TranscriptRead> {
    if offset == 0
        || len < offset
        || len.saturating_sub(offset) > TRANSCRIPT_TAIL_BYTE_LIMIT
        || !matches_boundary(file, offset, boundary)?
    {
        let (data, consumed_bytes, start_line_index) = read_complete_tail_utf8(file)?;
        return Ok(TranscriptRead {
            data,
            consumed_bytes,
            start_line_index,
            reset: offset > 0,
        });
    }
    // matches_boundary leaves the file positioned at the first new byte.
    let (data, consumed_bytes) = read_complete_lines_utf8(file.take(len - offset))?;
    if data.bytes().filter(|byte| *byte == b'\n').count() > TRANSCRIPT_TAIL_LINE_LIMIT {
        let (data, consumed_bytes, start_line_index) = read_complete_tail_utf8(file)?;
        return Ok(TranscriptRead {
            data,
            consumed_bytes,
            start_line_index,
            reset: true,
        });
    }
    Ok(TranscriptRead {
        data,
        consumed_bytes,
        start_line_index: 0,
        reset: false,
    })
}

/// Reads a pretty-printed JSON transcript from the start. JSONL tail windows
/// would drop the opening `{` and make the document unparseable.
fn read_whole_json_document(
    file: fs::File,
    len: u64,
    offset: u64,
) -> std::io::Result<TranscriptRead> {
    if offset > 0 && len == offset {
        return Ok(TranscriptRead::default());
    }
    let mut bytes = Vec::with_capacity(len.min(TRANSCRIPT_TAIL_BYTE_LIMIT) as usize);
    file.take(len.min(TRANSCRIPT_TAIL_BYTE_LIMIT))
        .read_to_end(&mut bytes)?;
    Ok(TranscriptRead {
        data: decode_utf8(bytes),
        consumed_bytes: len,
        start_line_index: 0,
        reset: offset > 0,
    })
}

/// Scans with a fixed buffer, then reads only the newest complete records that fit
/// both tail limits. The scan is O(file size) on first bind/reset but its memory is
/// fixed; normal polling remains incremental through `read_complete_lines_utf8`.
fn read_complete_tail_utf8(file: &mut fs::File) -> std::io::Result<(String, u64, usize)> {
    file.seek(SeekFrom::Start(0))?;
    let mut newline_ends = VecDeque::with_capacity(TRANSCRIPT_TAIL_LINE_LIMIT + 1);
    let mut total_lines = 0usize;
    let mut complete_end = 0u64;
    let mut absolute = 0u64;
    let mut buffer = [0u8; 64 * 1024];

    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        for (index, byte) in buffer[..read].iter().enumerate() {
            if *byte != b'\n' {
                continue;
            }
            let end = absolute + index as u64 + 1;
            complete_end = end;
            total_lines += 1;
            newline_ends.push_back(end);
            if newline_ends.len() > TRANSCRIPT_TAIL_LINE_LIMIT + 1 {
                newline_ends.pop_front();
            }
        }
        absolute += read as u64;
    }

    if complete_end == 0 {
        return Ok((String::new(), 0, 0));
    }

    let line_limited_start = if total_lines > TRANSCRIPT_TAIL_LINE_LIMIT {
        newline_ends.front().copied().unwrap_or(complete_end)
    } else {
        0
    };
    let minimum_byte_start = complete_end.saturating_sub(TRANSCRIPT_TAIL_BYTE_LIMIT);
    let byte_limited_start = if minimum_byte_start == 0 {
        0
    } else {
        newline_ends
            .iter()
            .copied()
            .find(|end| *end >= minimum_byte_start)
            .unwrap_or(complete_end)
    };
    let start = line_limited_start.max(byte_limited_start);
    let retained_lines = newline_ends.iter().filter(|end| **end > start).count();
    let start_line_index = total_lines.saturating_sub(retained_lines);

    file.seek(SeekFrom::Start(start))?;
    let mut bytes = vec![0; (complete_end - start) as usize];
    file.read_exact(&mut bytes)?;
    Ok((decode_utf8(bytes), complete_end, start_line_index))
}

fn matches_boundary(file: &mut fs::File, offset: u64, boundary: &[u8]) -> std::io::Result<bool> {
    let expected = if boundary.is_empty() { b"\n" } else { boundary };
    let mut buffer = [0; BOUNDARY_BYTES];
    let actual = &mut buffer[..expected.len()];
    file.seek(SeekFrom::Start(offset - expected.len() as u64))?;
    file.read_exact(actual)?;
    Ok(actual == expected)
}

fn decode_utf8(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes)
        .unwrap_or_else(|err| String::from_utf8_lossy(err.as_bytes()).into_owned())
}

/// Reads from the file's current position to EOF and returns the longest prefix that
/// ends on a newline, decoded as UTF-8. A transcript is appended one JSON line at a
/// time, so the bytes after the final '\n' are an in-progress record that may end in
/// the middle of a multi-byte UTF-8 character. `read_to_string` would reject the whole
/// read as invalid UTF-8 — surfacing a spurious "Transcript unavailable" until the
/// character completes — so instead we cut at the last newline (the unterminated tail
/// is what `complete_lines` discards anyway). Returns the decoded prefix together with
/// its raw byte length (`cut`): a complete line can still hold an invalid byte mid-way,
/// which `from_utf8_lossy` expands to a 3-byte U+FFFD, so the decoded string's length is
/// not a reliable file offset — the caller must advance by the raw byte count.
fn read_complete_lines_utf8(mut file: impl Read) -> std::io::Result<(String, u64)> {
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let cut = bytes
        .iter()
        .rposition(|&byte| byte == b'\n')
        .map_or(0, |idx| idx + 1);
    bytes.truncate(cut);
    Ok((decode_utf8(bytes), cut as u64))
}

/// Whether a failed read should recover onto a sibling transcript. Only a file we
/// have already followed and that has now vanished counts as a rotation worth
/// recovering. A never-seen file is a freshly launched session (e.g. typing
/// `claude` in the terminal) whose transcript hasn't hit disk yet — recovering
/// then would bind us to an unrelated existing session, so we keep waiting for the
/// real file the new session's SessionStart pointed us at.
fn should_recover_missing(err_kind: ErrorKind, have_read_bound_file: bool) -> bool {
    err_kind == ErrorKind::NotFound && have_read_bound_file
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
mod tests {
    use super::*;
    use crate::config::{
        AdapterConfigs, ClaudeAdapterConfig, CodexAdapterConfig, GrokAdapterConfig,
        MuseAdapterConfig, OpencodeAdapterConfig, QmuxConfig,
    };
    use std::sync::Arc;
    use std::time::UNIX_EPOCH;

    fn tool_result() -> TurnBlock {
        TurnBlock::ToolResult {
            tool_use_id: Some("call_1".to_string()),
            content: json!("ok"),
            is_error: true,
        }
    }

    /// The frontend's `TurnBlock` union in `src/types.ts` is the contract this
    /// has to satisfy. It went unmet for a long time because enum `rename_all`
    /// does not reach struct-variant fields, and nothing asserted the shape.
    #[test]
    fn blocks_serialize_with_the_field_names_the_frontend_declares() {
        assert_eq!(
            serde_json::to_value(tool_result()).unwrap(),
            json!({
                "type": "toolResult",
                "toolUseId": "call_1",
                "content": "ok",
                "isError": true,
            })
        );
        assert_eq!(
            serde_json::to_value(TurnBlock::ToolUse {
                id: Some("call_1".to_string()),
                name: "Read".to_string(),
                input: json!({ "path": "/tmp/x" }),
            })
            .unwrap(),
            json!({ "type": "toolUse", "id": "call_1", "name": "Read", "input": { "path": "/tmp/x" } })
        );
        assert_eq!(
            serde_json::to_value(TurnBlock::Text {
                text: "hi".to_string()
            })
            .unwrap(),
            json!({ "type": "text", "text": "hi" })
        );
    }

    /// Thread records embed these blocks and are persisted, so sessions written
    /// before the rename still hold the old spelling. Those files are never
    /// rewritten; the aliases have to stay.
    #[test]
    fn blocks_recorded_before_the_rename_still_deserialize() {
        let legacy = json!({
            "type": "toolResult",
            "tool_use_id": "call_1",
            "content": "ok",
            "is_error": true,
        });
        assert_eq!(
            serde_json::from_value::<TurnBlock>(legacy).unwrap(),
            tool_result()
        );
    }

    #[test]
    fn blocks_round_trip_through_their_own_serialization() {
        for block in [
            tool_result(),
            TurnBlock::Text {
                text: "hi".to_string(),
            },
            TurnBlock::ToolUse {
                id: None,
                name: "Read".to_string(),
                input: Value::Null,
            },
            TurnBlock::Raw {
                value: json!({ "any": "thing" }),
            },
        ] {
            let encoded = serde_json::to_value(&block).unwrap();
            assert_eq!(
                serde_json::from_value::<TurnBlock>(encoded.clone()).unwrap(),
                block,
                "failed to round-trip {encoded}"
            );
        }
    }

    #[test]
    fn tail_continues_only_while_bound_to_the_same_path() {
        let state = test_state();
        let mut agent = sample_agent(AgentStatus::Running);
        let bound = |path| state.transcript_is_bound("agent-1", path).unwrap();
        assert!(!bound("/tmp/session.jsonl"));
        state.insert_agent(agent.clone()).unwrap();
        assert!(bound("/tmp/session.jsonl"));
        assert!(!bound("/tmp/other.jsonl"));
        agent.orphaned_queue_pane_id = agent.pane_id.take();
        state.insert_agent(agent.clone()).unwrap();
        assert!(!bound("/tmp/session.jsonl"));
        agent.orphaned_queue_pane_id = None;
        agent.transcript_path = None;
        state.insert_agent(agent).unwrap();
        assert!(!bound("/tmp/session.jsonl"));
    }

    #[test]
    fn complete_lines_holds_back_an_unterminated_trailing_record() {
        // Fully terminated snapshot: every record is stable.
        assert_eq!(
            complete_lines("{\"a\":1}\n{\"b\":2}\n"),
            vec!["{\"a\":1}".to_string(), "{\"b\":2}".to_string()]
        );
        // A record still being written (no trailing newline) is withheld until
        // its newline lands, so it is never parsed as a partial line.
        assert_eq!(
            complete_lines("{\"a\":1}\n{\"b\":2"),
            vec!["{\"a\":1}".to_string()]
        );
        // Once the newline arrives the previously-partial record becomes stable,
        // appended after the line already seen (no reset churn).
        assert_eq!(
            complete_lines("{\"a\":1}\n{\"b\":2}\n"),
            vec!["{\"a\":1}".to_string(), "{\"b\":2}".to_string()]
        );
        // A snapshot with no complete line yet yields nothing.
        assert!(complete_lines("{\"partial").is_empty());
        assert!(complete_lines("").is_empty());
    }

    #[test]
    fn whole_json_document_keeps_the_final_unterminated_brace() {
        let data = "{\n  \"steps\": []\n}";
        assert!(
            !complete_lines(data).join("\n").ends_with('}'),
            "JSONL complete_lines must hold back the unterminated closing brace"
        );
        assert_eq!(whole_json_document_lines(data.into()).join("\n"), data);
        assert!(whole_json_document_lines(String::new()).is_empty());
    }

    #[test]
    fn append_decodes_sparse_records_in_order_and_preserves_byte_boundaries() {
        let state = test_state();
        let parser = state.adapters().get("codex").unwrap().transcript_parser();
        let prefix =
            "not json\r\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\r\n";
        let data = format!(
            "{prefix}{}\n{}\n",
            json!({"type":"turn_context","payload":{"model":"m1"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":"hello"}})
        );
        let batch = decode_append(parser, "a", 12, 200, &data, None);
        assert!(!batch.replay);
        assert_eq!(batch.line_count, 4);
        assert!(matches!(batch.actions.as_slice(), [
            TailAction::Lifecycle(TranscriptLifecycleEvent::TurnStarted, end),
            TailAction::Model(model),
            TailAction::Append(turn)
        ] if *end == 200 + prefix.len() as u64 && model == "m1" && turn.source_index == 15));
    }

    #[test]
    fn rollback_in_a_batch_replaces_appends_but_keeps_live_signals() {
        let state = test_state();
        let parser = state.adapters().get("codex").unwrap().transcript_parser();
        let data = [
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":"before"}}),
            json!({"type":"event_msg","payload":{"type":"turn_aborted"}}),
            json!({"type":"turn_context","payload":{"model":"m2"}}),
            json!({"type":"response_item","payload":{"type":"message","role":"user","content":"after"}}),
        ].map(|record| format!("{record}\n")).concat();
        let batch = decode_append(parser, "a", 0, 0, &data, None);
        assert!(batch.replay);
        assert!(matches!(batch.actions.as_slice(), [
            TailAction::Lifecycle(TranscriptLifecycleEvent::Interrupted, _),
            TailAction::Model(model)
        ] if model == "m2"));
    }

    #[test]
    fn recovery_waits_for_a_fresh_session_file_to_appear() {
        // A file we followed that then vanished is a rotation: recover to a sibling.
        assert!(should_recover_missing(ErrorKind::NotFound, true));
        // A never-seen file is a fresh session warming up: keep waiting, don't bind
        // to a pre-existing session in the same folder.
        assert!(!should_recover_missing(ErrorKind::NotFound, false));
        // Other read errors (permissions, mid-write races) never trigger recovery.
        assert!(!should_recover_missing(ErrorKind::PermissionDenied, true));
    }

    #[test]
    fn read_reports_only_the_newline_terminated_prefix_as_consumed() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-consumed-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");

        // Two complete records plus an unterminated third: only the newline-terminated
        // prefix counts as consumed, so the partial tail is picked up on a later read.
        fs::write(&path, "{\"a\":1}\n{\"b\":2}\n{\"c\":3").unwrap();
        let read = read_transcript_from(&path, 0).unwrap();
        assert_eq!(read.data, "{\"a\":1}\n{\"b\":2}\n");
        assert_eq!(read.consumed_bytes, 16);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    #[ignore = "manual pane benchmark"]
    fn bench_panes_reader() {
        use std::time::Instant;
        let dir = temp_dir();
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let line = "{\"message\":\"example\"}\n";
        fs::write(&path, line.repeat(10000)).unwrap();
        let mut reader = TranscriptReader::default();
        let start = Instant::now();
        let first = reader.poll(&path, 0).unwrap();
        assert_eq!(complete_lines(&first.data).len(), 10000);
        let initial = start.elapsed();
        append_transcript_lines(&path, &[line.trim().into()]).unwrap();
        let start = Instant::now();
        let delta = reader.poll(&path, first.consumed_bytes).unwrap();
        assert_eq!(complete_lines(&delta.data).len(), 1);
        eprintln!("initial read {initial:?}, delta {:?}", start.elapsed());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn live_reader_detects_equal_length_rewrites_and_rotations() {
        let dir = temp_dir();
        fs::create_dir_all(&dir).unwrap();
        for name in ["session.json", "session.jsonl"] {
            let path = dir.join(name);
            let mut reader = TranscriptReader::default();
            fs::write(&path, "{\"i\":1}\n").unwrap();
            let offset = reader.poll(&path, 0).unwrap().consumed_bytes;
            assert!(reader.poll(&path, offset).unwrap().data.is_empty());
            fs::write(&path, "{\"i\":2}\n").unwrap();
            // Avoid depending on filesystem timestamp resolution.
            let file = fs::File::options().write(true).open(&path).unwrap();
            file.set_modified(UNIX_EPOCH + Duration::from_secs(1234))
                .unwrap();
            let rewritten = reader.poll(&path, offset).unwrap();
            assert!(rewritten.reset);
            assert_eq!(rewritten.data, "{\"i\":2}\n");
            let replacement = dir.join("new");
            fs::write(&replacement, "{\"i\":3}\n").unwrap();
            fs::rename(replacement, &path).unwrap();
            let rotated = reader.poll(&path, offset).unwrap();
            assert!(rotated.reset);
            assert_eq!(rotated.data, "{\"i\":3}\n");
        }
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn live_reader_distinguishes_partial_appends_from_aligned_rewrites() {
        let dir = temp_dir();
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let mut reader = TranscriptReader::default();
        fs::write(&path, "aa\nb").unwrap();
        let first = reader.poll(&path, 0).unwrap();
        assert_eq!(first.data, "aa\n");
        assert!(reader.poll(&path, 3).unwrap().data.is_empty());
        fs::write(&path, "aa\nbb\n").unwrap();
        let appended = reader.poll(&path, 3).unwrap();
        assert!(!appended.reset);
        assert_eq!(appended.data, "bb\n");
        fs::write(&path, "xx\nyy\nzz\n").unwrap();
        let replaced = reader.poll(&path, 6).unwrap();
        assert!(replaced.reset);
        assert_eq!(replaced.data, "xx\nyy\nzz\n");
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn replay_window_evicts_by_record_count_and_bytes() {
        let mut window = ReplayWindow::default();
        window.extend((0..=TRANSCRIPT_TAIL_LINE_LIMIT).map(|i| i.to_string()));
        assert_eq!(window.lines.len(), TRANSCRIPT_TAIL_LINE_LIMIT);
        assert_eq!(window.lines.front().unwrap(), "1");
        window.extend(["a".repeat(TRANSCRIPT_TAIL_BYTE_LIMIT as usize - 1)]);
        assert_eq!(window.lines.len(), 1);
        window.extend(["newest".to_string()]);
        assert_eq!(window.lines.front().unwrap(), "newest");
        assert_eq!(window.bytes, 7);
    }

    #[test]
    fn json_document_rereads_from_the_start_when_rewritten() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-json-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.json");
        fs::write(&path, "{\n  \"steps\": []\n}").unwrap();
        let first = read_transcript_from(&path, 0).unwrap();
        assert!(!first.reset);
        assert!(first.data.contains("\"steps\""));
        assert_eq!(first.consumed_bytes, fs::metadata(&path).unwrap().len());

        let unchanged = read_transcript_from(&path, first.consumed_bytes).unwrap();
        assert!(!unchanged.reset);
        assert!(unchanged.data.is_empty());

        fs::write(
            &path,
            "{\n  \"steps\": [{\"source\": \"user\", \"message\": \"hi\"}]\n}",
        )
        .unwrap();
        let rewritten = read_transcript_from(&path, first.consumed_bytes).unwrap();
        assert!(rewritten.reset);
        assert!(rewritten.data.ends_with('}'));
        assert!(rewritten.data.contains("hi"));

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn transcript_lifecycle_interruption_marks_running_agent_awaiting_input() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::Running))
            .unwrap();

        let event = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::Interrupted,
        )
        .unwrap()
        .expect("interruption should emit an agent event");

        assert_eq!(event.event_type, "agent.interrupted");
        assert_eq!(event.payload["transcriptLifecycleEvent"], "interrupted");
        let agent = state.agent("agent-1").unwrap().expect("agent exists");
        assert!(matches!(agent.status, AgentStatus::AwaitingInput));
        assert!(!agent.paused);
    }

    #[test]
    fn transcript_lifecycle_interruption_holds_queued_turns() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::Running))
            .unwrap();
        state
            .enqueue_agent_turn("agent-1", "follow up".to_string())
            .unwrap();

        let event = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::Interrupted,
        )
        .unwrap()
        .expect("interruption should emit an agent event");

        assert_eq!(event.event_type, "agent.interrupted");
        let agent = state.agent("agent-1").unwrap().expect("agent exists");
        assert!(matches!(agent.status, AgentStatus::AwaitingInput));
        assert!(agent.paused);
        assert_eq!(
            state.list_agent_turn_queue("agent-1").unwrap(),
            vec!["follow up".to_string()]
        );
    }

    #[test]
    fn transcript_turn_start_restores_running_after_interruption() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::AwaitingInput))
            .unwrap();

        let event = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::TurnStarted,
        )
        .unwrap()
        .expect("turn start should emit an agent event");

        assert_eq!(event.event_type, "agent.running");
        assert_eq!(event.payload["transcriptLifecycleEvent"], "turnStarted");
        let agent = state.agent("agent-1").unwrap().expect("agent exists");
        assert!(matches!(agent.status, AgentStatus::Running));
    }

    #[test]
    fn delayed_transcript_turn_start_does_not_revive_done_agent() {
        let state = test_state();
        state.insert_agent(sample_agent(AgentStatus::Done)).unwrap();

        let event = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::TurnStarted,
        )
        .unwrap();

        assert!(event.is_none());
        let agent = state.agent("agent-1").unwrap().expect("agent exists");
        assert!(matches!(agent.status, AgentStatus::Done));
    }

    #[test]
    fn transcript_lifecycle_interruption_ignores_non_working_agent() {
        let state = test_state();
        state.insert_agent(sample_agent(AgentStatus::Done)).unwrap();

        let event = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::Interrupted,
        )
        .unwrap();

        assert!(event.is_none());
    }

    #[test]
    fn transcript_lifecycle_turn_completed_marks_running_agent_done() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::Running))
            .unwrap();

        let event = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::TurnCompleted,
        )
        .unwrap()
        .expect("turn completion should emit an agent event");

        assert_eq!(event.event_type, "agent.done");
        assert_eq!(event.payload["transcriptLifecycleEvent"], "turnCompleted");
        let agent = state.agent("agent-1").unwrap().expect("agent exists");
        assert!(matches!(agent.status, AgentStatus::Done));
    }

    #[test]
    fn transcript_lifecycle_turn_completed_ignores_non_working_agent() {
        let state = test_state();
        state.insert_agent(sample_agent(AgentStatus::Done)).unwrap();

        let event = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::TurnCompleted,
        )
        .unwrap();

        assert!(event.is_none());
        let agent = state.agent("agent-1").unwrap().expect("agent exists");
        assert!(matches!(agent.status, AgentStatus::Done));
    }

    /// a hook that lands while the picker validates must survive the rebind.
    #[test]
    fn transcript_rebind_preserves_concurrent_status_and_pause_writes() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::Running))
            .unwrap();
        // Simulates a Stop + pause-after landing between the picker's snapshot
        // and its write (the old code wrote the stale Running snapshot back).
        state
            .set_agent_status("agent-1", AgentStatus::Done)
            .unwrap();
        state.set_agent_paused("agent-1", true).unwrap();

        let rebound = apply_transcript_rebind(
            &state,
            "agent-1",
            Some("/tmp/session.jsonl"),
            Some("other".to_string()),
            Some("/tmp/other.jsonl".to_string()),
        )
        .unwrap();
        assert_eq!(rebound.transcript_path.as_deref(), Some("/tmp/other.jsonl"));
        assert_eq!(rebound.session_id.as_deref(), Some("other"));
        assert_eq!(rebound.status, AgentStatus::Done);
        assert!(rebound.paused);
    }

    #[test]
    fn transcript_rebind_refuses_to_overwrite_a_concurrent_rebind() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::Running))
            .unwrap();
        state
            .mutate_agent("agent-1", |agent| {
                agent.transcript_path = Some("/tmp/rotated.jsonl".to_string());
            })
            .unwrap();
        assert!(
            apply_transcript_rebind(
                &state,
                "agent-1",
                Some("/tmp/session.jsonl"),
                None,
                Some("/tmp/other.jsonl".to_string()),
            )
            .is_err()
        );
        assert_eq!(
            state
                .agent("agent-1")
                .unwrap()
                .unwrap()
                .transcript_path
                .as_deref(),
            Some("/tmp/rotated.jsonl")
        );
    }

    #[test]
    fn transcript_lifecycle_settles_an_agent_stuck_awaiting_permission() {
        for (event, expected) in [
            (
                TranscriptLifecycleEvent::Interrupted,
                AgentStatus::AwaitingInput,
            ),
            (TranscriptLifecycleEvent::TurnCompleted, AgentStatus::Done),
        ] {
            let state = test_state();
            state
                .insert_agent(sample_agent(AgentStatus::AwaitingPermission))
                .unwrap();
            let emitted =
                transcript_lifecycle_agent_event(&state, "agent-1", "/tmp/session.jsonl", event)
                    .unwrap()
                    .expect("permission wait should settle");
            assert_eq!(state.agent("agent-1").unwrap().unwrap().status, expected);
            assert_eq!(
                emitted.payload["agent"]["status"],
                serde_json::to_value(expected).unwrap()
            );
        }
    }

    #[test]
    fn permission_interruption_keeps_queued_work_held() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::AwaitingPermission))
            .unwrap();
        state
            .enqueue_agent_turn("agent-1", "follow-up".to_string())
            .unwrap();
        let emitted = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::Interrupted,
        )
        .unwrap()
        .unwrap();
        let agent = state.agent("agent-1").unwrap().unwrap();
        assert_eq!(emitted.event_type, "agent.interrupted");
        assert_eq!(agent.status, AgentStatus::AwaitingInput);
        assert!(agent.paused);
        assert_eq!(state.agent_queued_turns("agent-1").unwrap().len(), 1);
    }

    #[test]
    fn permission_completion_does_not_resettle_an_outstanding_queued_send() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::AwaitingPermission))
            .unwrap();
        state
            .record_agent_send(
                "agent-1",
                "already drained".to_string(),
                AgentSendSource::QueuedTurn,
            )
            .unwrap();
        let emitted = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::TurnCompleted,
        )
        .unwrap();
        assert!(emitted.is_none());
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::AwaitingPermission
        );
    }

    #[test]
    fn transcript_lifecycle_interruption_does_not_double_drain_queued_send() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::Running))
            .unwrap();
        state
            .record_agent_send(
                "agent-1",
                "already drained".to_string(),
                AgentSendSource::QueuedTurn,
            )
            .unwrap();

        let event = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::Interrupted,
        )
        .unwrap();

        assert!(event.is_none());
        let agent = state.agent("agent-1").unwrap().expect("agent exists");
        assert!(matches!(agent.status, AgentStatus::Running));
    }

    #[test]
    fn incremental_read_returns_only_appended_bytes_then_resets_on_shrink() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-read-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");

        fs::write(&path, "a\nb\n").unwrap();
        let first = read_transcript_from(&path, 0).unwrap();
        assert!(!first.reset);
        assert_eq!(first.data, "a\nb\n");
        let consumed = first.consumed_bytes;
        assert_eq!(consumed, 4);

        // An append is read back as just the new bytes, not the whole file.
        fs::write(&path, "a\nb\nc\n").unwrap();
        let second = read_transcript_from(&path, consumed).unwrap();
        assert!(!second.reset);
        assert_eq!(second.data, "c\n");

        // A file shorter than what we've consumed signals a rebuild from scratch.
        fs::write(&path, "x\n").unwrap();
        let third = read_transcript_from(&path, consumed).unwrap();
        assert!(third.reset);
        assert_eq!(third.data, "x\n");

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn initial_read_keeps_a_bounded_tail_with_absolute_line_index() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-tail-window-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let total_lines = TRANSCRIPT_TAIL_LINE_LIMIT + 5;
        let contents = (0..total_lines)
            .map(|index| format!("{index}\n"))
            .collect::<String>();
        fs::write(&path, &contents).unwrap();

        let read = read_transcript_from(&path, 0).unwrap();
        assert!(!read.reset);
        assert_eq!(read.start_line_index, 5);
        assert_eq!(read.data.lines().count(), TRANSCRIPT_TAIL_LINE_LIMIT);
        assert!(read.data.starts_with("5\n"));
        assert_eq!(read.consumed_bytes, contents.len() as u64);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn incremental_read_holds_back_a_partial_multibyte_tail_without_erroring() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-utf8-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");

        // A complete record, then the first byte of '€' (E2 82 AC) with no terminating
        // newline: the next record is mid-write and the read ends mid-character.
        let mut bytes = b"{\"a\":1}\n".to_vec();
        bytes.push(0xE2);
        fs::write(&path, &bytes).unwrap();

        // read_to_string would fail with InvalidData here (a spurious read failure);
        // instead the read succeeds and defers the unterminated partial record.
        let read = read_transcript_from(&path, 0).unwrap();
        assert!(!read.reset);
        assert_eq!(read.data, "{\"a\":1}\n");
        assert_eq!(read.consumed_bytes, 8);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn incremental_read_advances_by_raw_bytes_over_an_invalid_utf8_line() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-badutf8-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");

        // A COMPLETE (newline-terminated) line with a lone invalid byte mid-way.
        // from_utf8_lossy expands 0xFF to a 3-byte U+FFFD, so the decoded string is
        // longer than the file; measuring it would overshoot and wedge the tail into
        // a perpetual reset (len < offset every tick). The offset must track raw bytes.
        let mut bytes = b"caf".to_vec();
        bytes.push(0xFF);
        bytes.push(b'\n');
        let raw_len = bytes.len() as u64;
        fs::write(&path, &bytes).unwrap();

        let read = read_transcript_from(&path, 0).unwrap();
        assert!(!read.reset);
        // Decoded string is longer than the bytes on disk...
        assert!(read.data.len() as u64 > raw_len);
        // ...but the consumed offset is the raw byte count, so a follow-up read from it
        // sees EOF (len == offset), not a spurious reset (len < offset).
        assert_eq!(read.consumed_bytes, raw_len);
        let next = read_transcript_from(&path, read.consumed_bytes).unwrap();
        assert!(!next.reset);
        assert_eq!(next.data, "");

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn read_resets_when_an_in_place_rewrite_moves_the_last_newline() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-rewrite-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");

        fs::write(&path, "aa\nbb\n").unwrap(); // 6 bytes, trailing newline at offset 5
        let first = read_transcript_from(&path, 0).unwrap();
        assert!(!first.reset);
        assert_eq!(first.consumed_bytes, 6);

        // Rewritten in place to the same length, but the byte before offset 6 is no
        // longer '\n' — the content up to the offset changed. Appending would splice new
        // bytes onto a stale timeline, so this must be detected as a reset and rebuilt.
        fs::write(&path, "wxyz\nQ").unwrap(); // 6 bytes, newline now at offset 4
        let second = read_transcript_from(&path, first.consumed_bytes).unwrap();
        assert!(second.reset);
        assert_eq!(second.data, "wxyz\n");

        fs::remove_dir_all(&dir).ok();
    }

    fn candidate(path: &str, secs: u64, session: &str) -> TranscriptCandidate {
        TranscriptCandidate {
            path: PathBuf::from(path),
            modified: UNIX_EPOCH + Duration::from_secs(secs),
            session_id: Some(session.to_string()),
        }
    }

    #[test]
    fn newest_transcript_candidate_prefers_latest_modified_file() {
        let candidates = vec![
            candidate("/tmp/a.jsonl", 10, "a"),
            candidate("/tmp/b.jsonl", 20, "b"),
        ];

        let selected = select_newest_transcript_candidate(&candidates, &HashSet::new(), "")
            .expect("newest candidate is selected");

        assert_eq!(selected.path, PathBuf::from("/tmp/b.jsonl"));
        assert_eq!(selected.session_id.as_deref(), Some("b"));
    }

    #[test]
    fn selection_skips_the_bound_path_and_other_agents_files() {
        let candidates = vec![
            candidate("/tmp/a.jsonl", 10, "a"),
            candidate("/tmp/b.jsonl", 20, "b"),
            candidate("/tmp/c.jsonl", 30, "c"),
        ];
        // c is newest but owned by another agent; b is the bound (missing) file —
        // so recovery must fall back to a, the newest unclaimed candidate.
        let excluded = HashSet::from(["/tmp/c.jsonl".to_string()]);

        let selected = select_newest_transcript_candidate(&candidates, &excluded, "/tmp/b.jsonl")
            .expect("an unclaimed candidate remains");

        assert_eq!(selected.path, PathBuf::from("/tmp/a.jsonl"));
    }

    #[cfg(unix)]
    #[test]
    fn recursive_transcript_scan_ignores_symlink_cycles_and_files() {
        use std::os::unix::fs::symlink;

        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-symlinks-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        let nested = dir.join("nested");
        fs::create_dir_all(&nested).unwrap();
        let transcript = nested.join("session.jsonl");
        fs::write(&transcript, "{}\n").unwrap();
        symlink(&dir, nested.join("cycle")).unwrap();
        symlink(&transcript, dir.join("linked.jsonl")).unwrap();

        let candidates = gather_transcript_candidates_recursive(&dir).unwrap();
        assert_eq!(candidates.len(), 1);
        assert_eq!(candidates[0].path, transcript);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn session_preview_keeps_prompt_after_attachment_text_blocks() {
        let content = serde_json::json!([
            {"type":"input_text", "text":"<image path=\"/tmp/photo\">"},
            {"type":"input_image", "image_url":"data:image/png;base64,ignored"},
            {"type":"input_text", "text":"</image> explain this screenshot"}
        ]);
        let text = preview_text_content(Some(&content)).unwrap();
        assert_eq!(
            session_preview_text(&text).as_deref(),
            Some("explain this screenshot")
        );
    }

    #[test]
    fn session_preview_omits_leading_tags_before_truncation() {
        for (raw, expected) in [
            (
                "<image name=\"[Image #1]\" path=\"/tmp/a>b.png\"></image> fix this",
                Some("fix this"),
            ),
            (
                "<user_info>OS: macOS</user_info><user_query>Explain this</user_query>",
                Some("Explain this"),
            ),
            (
                "<meta><meta>nested</meta></meta>\nActual prompt",
                Some("Actual prompt"),
            ),
            (
                "<image path=\"/tmp/a\"/>\n<image path=\"/tmp/b\"></image> Prompt",
                Some("Prompt"),
            ),
            ("<user_info>Only metadata</user_info>", None),
            ("<note>unterminated", Some("<note>unterminated")),
            (
                "```xml\n<note>sample</note>\n```",
                Some("```xml\n<note>sample</note>\n```"),
            ),
            (
                "Discuss <tag>markup</tag>",
                Some("Discuss <tag>markup</tag>"),
            ),
        ] {
            assert_eq!(session_preview_text(raw).as_deref(), expected, "{raw}");
        }
    }

    #[test]
    fn truncate_preview_collapses_whitespace_and_caps_length() {
        assert_eq!(truncate_preview("  hello   world \n"), "hello world");
        let long = "x ".repeat(120);
        let preview = truncate_preview(&long);
        assert!(preview.ends_with('…'));
        assert_eq!(preview.chars().count(), PREVIEW_MAX_CHARS + 1);
    }

    #[test]
    fn read_transcript_meta_extracts_first_user_message_and_line_count() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-meta-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        fs::write(
            &path,
            concat!(
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"first prompt\"}}\n",
                "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":\"reply\"}}\n",
            ),
        )
        .unwrap();

        let (preview, line_count) = read_transcript_meta(&path);
        assert_eq!(preview.as_deref(), Some("first prompt"));
        assert_eq!(line_count, 2);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn read_transcript_meta_extracts_codex_user_message() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-codex-meta-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("rollout-2026-06-21T20-08-03-019eeca7.jsonl");
        fs::write(
            &path,
            concat!(
                "{\"type\":\"session_meta\",\"payload\":{\"id\":\"019eeca7\"}}\n",
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"codex prompt\"}]}}\n",
                "{\"type\":\"event_msg\",\"payload\":{\"type\":\"user_message\",\"message\":\"duplicate\"}}\n",
            ),
        )
        .unwrap();

        let (preview, line_count) = read_transcript_meta(&path);
        assert_eq!(preview.as_deref(), Some("codex prompt"));
        assert_eq!(line_count, 3);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn strip_leading_tagged_instruction_blocks_mirrors_the_frontend_semantics() {
        // Whole-message block: nothing left.
        assert_eq!(
            strip_leading_tagged_instruction_blocks(
                "<system-reminder>\ninjected\n</system-reminder>"
            ),
            None
        );
        // Leading block followed by real content: the block goes, the
        // content stays.
        assert_eq!(
            strip_leading_tagged_instruction_blocks(
                "<system-reminder>\ninjected\n</system-reminder>\n\nReal question"
            ),
            Some("\nReal question")
        );
        // Repeated blocks with `# ` labels between them all strip together.
        assert_eq!(
            strip_leading_tagged_instruction_blocks(
                "# label\n<a-tag>\none\n</a-tag>\n# other\n<b-tag>\ntwo\n</b-tag>\nkept"
            ),
            Some("kept")
        );
        // Inline single-line tag blocks strip too.
        assert_eq!(
            strip_leading_tagged_instruction_blocks("<note>inline</note>\nkept"),
            Some("kept")
        );
        // Headings without a following block are content, kept intact.
        assert_eq!(
            strip_leading_tagged_instruction_blocks("# My heading\ncontent"),
            Some("# My heading\ncontent")
        );
        // An unterminated block is content, not an instruction wrapper.
        assert_eq!(
            strip_leading_tagged_instruction_blocks("<config>\nkey = value"),
            Some("<config>\nkey = value")
        );
        // The exact attributed qmux driver block is trusted and stripped.
        assert_eq!(
            strip_leading_tagged_instruction_blocks(
                "<qmux_instruction source=\"agent_driver\">\nsafety\n</qmux_instruction>\nkept"
            ),
            Some("kept")
        );
        // Other tag lines with attributes are not instruction tags.
        assert_eq!(
            strip_leading_tagged_instruction_blocks("<ide_context file=\"a.rs\">\nbody"),
            Some("<ide_context file=\"a.rs\">\nbody")
        );
        // Nested same-name blocks are depth-matched like the frontend.
        assert_eq!(
            strip_leading_tagged_instruction_blocks("<t>\n<t>\ninner\n</t>\n</t>\nkept"),
            Some("kept")
        );
    }

    #[test]
    fn read_transcript_meta_skips_tagged_instruction_previews() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-tagged-meta-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        fs::write(
            &path,
            concat!(
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"<context>ignore</context>\"}}\n",
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"# comment\\n<instructions>ignore</instructions>\"}}\n",
                "{\"type\":\"assistant\",\"message\":{\"role\":\"assistant\",\"content\":\"reply\"}}\n",
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"real prompt\"}}\n",
            ),
        )
        .unwrap();

        let (preview, line_count) = read_transcript_meta(&path);
        assert_eq!(preview.as_deref(), Some("real prompt"));
        assert_eq!(line_count, 4);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn unwrap_user_query_envelope_extracts_cursor_prompt() {
        assert_eq!(
            unwrap_user_query_envelope(
                "<timestamp>Wednesday, Aug 19, 2026, 3:52 PM (UTC-4)</timestamp>\n<user_query>\ncan you cherry pick those 7 commits onto HEAD, except 3b22fc07\n</user_query>"
            ),
            "can you cherry pick those 7 commits onto HEAD, except 3b22fc07"
        );
        assert_eq!(
            unwrap_user_query_envelope(
                "<timestamp>Wednesday, Aug 19, 2026, 3:52 PM (UTC-4)</timestamp>\n<user_query>\ninspect the repo\n</user_query>"
            ),
            "inspect the repo"
        );
    }

    #[test]
    fn read_transcript_meta_unwraps_cursor_user_query_preview() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-cursor-meta-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        fs::write(
            &path,
            concat!(
                "{\"role\":\"user\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"<timestamp>Wednesday, Aug 19, 2026, 3:52 PM (UTC-4)</timestamp>\\n<user_query>\\ninspect the repo\\n</user_query>\"}]}}\n",
                "{\"role\":\"assistant\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"ok\"}]}}\n",
            ),
        )
        .unwrap();

        let (preview, line_count) = read_transcript_meta(&path);
        assert_eq!(preview.as_deref(), Some("inspect the repo"));
        assert_eq!(line_count, 2);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn read_transcript_meta_stops_preview_scan_after_five_user_messages() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-preview-limit-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        fs::write(
            &path,
            concat!(
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"<one>ignore</one>\"}}\n",
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"<two>ignore</two>\"}}\n",
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"<three>ignore</three>\"}}\n",
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"<four>ignore</four>\"}}\n",
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"<five>ignore</five>\"}}\n",
                "{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"sixth prompt\"}}\n",
            ),
        )
        .unwrap();

        let (preview, line_count) = read_transcript_meta(&path);
        assert_eq!(preview, None);
        assert_eq!(line_count, 6);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn read_transcript_meta_skips_oversized_records_with_bounded_buffering() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-bounded-meta-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("session.jsonl");
        let mut contents = vec![b'x'; TRANSCRIPT_META_LINE_LIMIT as usize + 1];
        contents.extend_from_slice(
            b"\n{\"type\":\"user\",\"message\":{\"role\":\"user\",\"content\":\"bounded prompt\"}}\n",
        );
        fs::write(&path, contents).unwrap();

        let (preview, line_count) = read_transcript_meta(&path);
        assert_eq!(preview.as_deref(), Some("bounded prompt"));
        assert_eq!(line_count, 2);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn codex_transcript_cwd_reads_session_meta_cwd() {
        let dir = std::env::temp_dir().join(format!(
            "qmux-transcript-codex-cwd-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ));
        fs::create_dir_all(&dir).unwrap();

        // A well-formed rollout exposes its project directory from session_meta.
        let with_cwd = dir.join("rollout-with-cwd.jsonl");
        fs::write(
            &with_cwd,
            concat!(
                "{\"type\":\"session_meta\",\"payload\":{\"id\":\"abc\",\"cwd\":\"/work/project\"}}\n",
                "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"hi\"}]}}\n",
            ),
        )
        .unwrap();
        assert_eq!(
            codex_transcript_cwd(&with_cwd).as_deref(),
            Some("/work/project")
        );

        // A first line that isn't a session_meta, or one without a cwd, yields None
        // (so the picker falls back to listing rather than hiding everything).
        let without_meta = dir.join("rollout-no-meta.jsonl");
        fs::write(&without_meta, "{\"type\":\"response_item\"}\n").unwrap();
        assert_eq!(codex_transcript_cwd(&without_meta), None);

        let empty = dir.join("rollout-empty.jsonl");
        fs::write(&empty, "").unwrap();
        assert_eq!(codex_transcript_cwd(&empty), None);

        assert_eq!(codex_transcript_cwd(&dir.join("missing.jsonl")), None);

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn codex_sessions_root_finds_date_sharded_parent() {
        let path = Path::new(
            "/Users/raymond/.codex/sessions/2026/06/21/rollout-2026-06-21T20-08-03-id.jsonl",
        );

        assert_eq!(
            codex_sessions_root(path).as_deref(),
            Some(Path::new("/Users/raymond/.codex/sessions"))
        );
    }

    #[test]
    fn session_id_comes_from_transcript_filename() {
        assert_eq!(
            session_id_from_transcript_path(Path::new(
                "/Users/raymond/.claude/projects/project/5e675dea.jsonl"
            ))
            .as_deref(),
            Some("5e675dea")
        );
        assert_eq!(
            session_id_from_transcript_path(Path::new("/tmp/.jsonl")),
            None
        );
    }

    #[test]
    fn grok_picker_lists_chat_histories_from_sibling_sessions() {
        let dir = temp_dir();
        let group = dir.join("sessions").join("%2Fwork%2Fproject");
        let first = group.join("session-1").join("chat_history.jsonl");
        let second = group.join("session-2").join("chat_history.jsonl");
        fs::create_dir_all(first.parent().unwrap()).unwrap();
        fs::create_dir_all(second.parent().unwrap()).unwrap();
        fs::write(
            &first,
            concat!(
                "{\"type\":\"user\",\"synthetic_reason\":\"system_reminder\",\"content\":[{\"type\":\"text\",\"text\":\"private\"}]}\n",
                "{\"type\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"first prompt\"}]}\n",
            ),
        )
        .unwrap();
        fs::write(
            &second,
            "{\"type\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"second prompt\"}]}\n",
        )
        .unwrap();
        fs::write(group.join("session-2").join("updates.jsonl"), "{}\n").unwrap();

        let state = test_state();
        let mut agent = sample_agent(AgentStatus::Idle);
        agent.adapter = "grok".to_string();
        agent.session_id = Some("session-1".to_string());
        agent.transcript_path = Some(first.display().to_string());
        state.insert_agent(agent).unwrap();

        let options = list_agent_transcripts(&state, "agent-1").unwrap();
        assert_eq!(options.len(), 2);
        assert!(
            options
                .iter()
                .all(|option| option.path.ends_with("chat_history.jsonl"))
        );
        assert!(options.iter().any(|option| {
            option.session_id.as_deref() == Some("session-1")
                && option.preview.as_deref() == Some("first prompt")
        }));
        assert!(options.iter().any(|option| {
            option.session_id.as_deref() == Some("session-2")
                && option.preview.as_deref() == Some("second prompt")
        }));

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn grok_picker_repoint_is_confined_to_native_sibling_sessions() {
        let dir = temp_dir();
        let group = dir.join("sessions").join("%2Fwork%2Fproject");
        let current = group.join("session-1").join("chat_history.jsonl");
        let sibling = group.join("session-2").join("chat_history.jsonl");
        let wrong_name = group.join("session-2").join("updates.jsonl");
        let outside = dir
            .join("other")
            .join("session-3")
            .join("chat_history.jsonl");
        for path in [&current, &sibling, &wrong_name, &outside] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, "{}\n").unwrap();
        }

        assert!(validate_grok_transcript_candidate(&current, &sibling).is_ok());
        assert!(validate_grok_transcript_candidate(&current, &wrong_name).is_err());
        assert!(validate_grok_transcript_candidate(&current, &outside).is_err());

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn opencode_picker_lists_rotated_agent_sessions_only() {
        let dir = temp_dir();
        let agent_dir = dir.join(".qmux").join("opencode").join("agent-1");
        fs::create_dir_all(&agent_dir).unwrap();
        let first = agent_dir.join("session-1.jsonl");
        let second = agent_dir.join("session-2.jsonl");
        fs::write(
            &first,
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"first prompt\"}]}}\n",
        )
        .unwrap();
        fs::write(
            &second,
            "{\"type\":\"response_item\",\"payload\":{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"text\",\"text\":\"second prompt\"}]}}\n",
        )
        .unwrap();

        let state = test_state();
        let mut agent = sample_agent(AgentStatus::Idle);
        agent.adapter = "opencode".to_string();
        agent.session_id = Some("session-1".to_string());
        agent.transcript_path = Some(first.display().to_string());
        state.insert_agent(agent).unwrap();

        let options = list_agent_transcripts(&state, "agent-1").unwrap();
        assert_eq!(options.len(), 2);
        assert!(options.iter().any(|option| {
            option.session_id.as_deref() == Some("session-1")
                && option.preview.as_deref() == Some("first prompt")
        }));
        assert!(options.iter().any(|option| {
            option.session_id.as_deref() == Some("session-2")
                && option.preview.as_deref() == Some("second prompt")
        }));

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn opencode_picker_stays_hidden_for_legacy_combined_transcript() {
        let dir = temp_dir();
        fs::create_dir_all(&dir).unwrap();
        let legacy = dir.join("agent-1.jsonl");
        fs::write(&legacy, "{}\n").unwrap();

        let state = test_state();
        let mut agent = sample_agent(AgentStatus::Idle);
        agent.adapter = "opencode".to_string();
        agent.transcript_path = Some(legacy.display().to_string());
        state.insert_agent(agent).unwrap();

        assert!(
            list_agent_transcripts(&state, "agent-1")
                .unwrap()
                .is_empty()
        );

        fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn fork_snapshot_only_uses_observations_from_the_child_session() {
        let mut forked = sample_agent(AgentStatus::Starting);
        forked.fork_point = Some("source-session".to_string());
        forked.session_id = Some("child-session".to_string());
        let inherited = crate::adapters::WorkspaceObservation {
            cwd: "/source".to_string(),
            source: crate::workspace::ActiveWorkspaceSource::Claude,
            // Camel-case sessionId is rewritten, but the parser prefers the
            // preserved snake-case source id.
            session_id: Some("source-session".to_string()),
            observed_at_millis: Some(forked.created_at),
        };
        let child = crate::adapters::WorkspaceObservation {
            cwd: "/child".to_string(),
            source: crate::workspace::ActiveWorkspaceSource::Claude,
            session_id: Some("child-session".to_string()),
            observed_at_millis: Some(forked.created_at),
        };

        assert!(!workspace_observation_belongs_to_agent(
            &inherited,
            Some(&forked)
        ));
        assert!(workspace_observation_belongs_to_agent(
            &child,
            Some(&forked)
        ));
    }

    #[test]
    fn newer_tail_generation_supersedes_without_being_cleared_by_older_tail() {
        let state = test_state();
        let (first, gate) = state
            .mark_transcript_tail("agent-1", "/tmp/session.jsonl", false)
            .unwrap()
            .unwrap();
        let duplicate = state
            .mark_transcript_tail("agent-1", "/tmp/session.jsonl", false)
            .unwrap();
        let (second, replacement_gate) = state
            .mark_transcript_tail("agent-1", "/tmp/session.jsonl", true)
            .unwrap()
            .unwrap();

        assert!(duplicate.is_none());
        assert!(Arc::ptr_eq(&gate, &replacement_gate));
        assert!(!state.transcript_tail_is_current("agent-1", "/tmp/session.jsonl", first));
        assert!(state.transcript_tail_is_current("agent-1", "/tmp/session.jsonl", second));

        let (third, rotated_gate) = state
            .mark_transcript_tail("agent-1", "/tmp/rotated.jsonl", true)
            .unwrap()
            .unwrap();
        assert!(Arc::ptr_eq(&gate, &rotated_gate));
        assert!(!state.transcript_tail_is_current("agent-1", "/tmp/session.jsonl", second));
        assert!(state.transcript_tail_is_current("agent-1", "/tmp/rotated.jsonl", third));

        state.clear_transcript_tail("agent-1", "/tmp/session.jsonl", first);
        assert!(state.transcript_tail_is_current("agent-1", "/tmp/rotated.jsonl", third));
        state.clear_transcript_tail("agent-1", "/tmp/rotated.jsonl", third);
        assert!(!state.transcript_tail_is_current("agent-1", "/tmp/rotated.jsonl", third));
    }

    #[test]
    fn issue10_completion_preserves_working_status_while_children_live() {
        for status in [
            AgentStatus::Starting,
            AgentStatus::Running,
            AgentStatus::AwaitingPermission,
        ] {
            let state = test_state();
            state.insert_agent(sample_agent(status)).unwrap();
            state
                .agent_subagent_started("agent-1", Some("child"))
                .unwrap();
            let event = transcript_lifecycle_agent_event(
                &state,
                "agent-1",
                "/tmp/session.jsonl",
                TranscriptLifecycleEvent::TurnCompleted,
            )
            .unwrap();
            assert!(
                event.is_none(),
                "completion with a live child must not settle {status:?}"
            );
            assert_eq!(state.agent("agent-1").unwrap().unwrap().status, status);
        }
    }

    #[test]
    fn issue10_interruption_still_holds_queue_with_live_children() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::AwaitingPermission))
            .unwrap();
        state
            .agent_subagent_started("agent-1", Some("child"))
            .unwrap();
        state
            .enqueue_agent_turn("agent-1", "follow-up".into())
            .unwrap();
        let event = transcript_lifecycle_agent_event(
            &state,
            "agent-1",
            "/tmp/session.jsonl",
            TranscriptLifecycleEvent::Interrupted,
        )
        .unwrap()
        .unwrap();
        assert_eq!(event.event_type, "agent.interrupted");
        let agent = state.agent("agent-1").unwrap().unwrap();
        assert_eq!(agent.status, AgentStatus::AwaitingInput);
        assert!(agent.paused);
        assert_eq!(
            state.list_agent_turn_queue("agent-1").unwrap(),
            vec!["follow-up"]
        );
    }

    #[test]
    fn issue10_child_guard_does_not_discard_hookless_send_tracking() {
        let state = test_state();
        state
            .insert_agent(sample_agent(AgentStatus::Running))
            .unwrap();
        state.agent_subagent_started("agent-1", None).unwrap();
        state
            .record_agent_send("agent-1", "/compact".into(), AgentSendSource::QueuedTurn)
            .unwrap();
        assert!(
            transcript_lifecycle_agent_event(
                &state,
                "agent-1",
                "/tmp/session.jsonl",
                TranscriptLifecycleEvent::TurnCompleted
            )
            .unwrap()
            .is_none()
        );
        assert_eq!(state.outstanding_agent_sends("agent-1").unwrap().len(), 1);
    }

    fn test_state() -> AppState {
        AppState::new(QmuxConfig {
            remotes: Default::default(),
            workspace_root: temp_dir(),
            socket_path: PathBuf::from("/tmp/qmux-transcript-test.sock"),
            adapters: AdapterConfigs {
                program_resume: Default::default(),
                pi: Default::default(),
                claude: ClaudeAdapterConfig {
                    binary: Some("claude".to_string()),
                },
                codex: CodexAdapterConfig {
                    binary: Some("codex".to_string()),
                },
                opencode: OpencodeAdapterConfig {
                    binary: Some("opencode".to_string()),
                },
                grok: GrokAdapterConfig {
                    binary: Some("grok".to_string()),
                },
                muse: MuseAdapterConfig {
                    binary: Some("muse".to_string()),
                },
                cursor: Default::default(),
                devin: Default::default(),
                antigravity: Default::default(),
                fx: Default::default(),
            },
            legacy_claude_binary: None,
            claude_plugin_dir: PathBuf::new(),
            opencode_plugin_dir: PathBuf::new(),
            pi_extension_dir: PathBuf::new(),
            cursor_plugin_dir: PathBuf::new(),
        })
    }

    fn sample_agent(status: AgentStatus) -> AgentInfo {
        AgentInfo {
            id: "agent-1".to_string(),
            group_id: "group-1".to_string(),
            adapter: "claude".to_string(),
            worktree_dir: "/tmp/qmux-transcript-test".to_string(),
            branch: None,
            active_workspace: None,
            pane_id: Some("pane-1".to_string()),
            orphaned_queue_pane_id: None,
            session_id: None,
            transcript_path: Some("/tmp/session.jsonl".to_string()),
            status,
            model: None,
            effort: None,
            approval_mode: None,
            parent_id: None,
            fork_point: None,
            root_session_id: None,
            thread_id: None,
            branch_id: None,
            native_leaf_id: None,
            paused: false,
            created_at: 1,
        }
    }

    fn temp_dir() -> PathBuf {
        std::env::temp_dir().join(format!(
            "qmux-transcript-test-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or_default()
        ))
    }

    #[test]
    fn fx_transcript_validation_enforces_project_and_root_role_even_before_current_exists() {
        let root = temp_dir();
        let v2 = root.join("sessions").join("v2");
        let project_a = root.join("proj-a");
        let project_b = root.join("proj-b");
        let current_dir = v2.join("NewSess_0001");
        let same_proj = v2.join("SameProj_001");
        let other_proj = v2.join("OtherPrj_002");
        let child_sess = v2.join("ChildSub_003");
        let invalid_dir = v2.join(".tmp");
        for dir in [
            &project_a,
            &project_b,
            &same_proj,
            &other_proj,
            &child_sess,
            &invalid_dir,
        ] {
            fs::create_dir_all(dir).unwrap();
        }
        // `current` does not exist yet on disk (new fx session before first turn).
        let current = current_dir.join("log.jsonl");
        let write_log = |dir: &Path, id: &str, cwd: &Path, role: &str| {
            let p = dir.join("log.jsonl");
            fs::write(
                &p,
                format!(
                    r#"{{"v":1,"seq":1,"ts":100,"kind":"session_created","id":"{id}","workspace":"{}","role":"{role}","host":"app","crc":"00000000"}}"#,
                    cwd.display()
                ),
            )
            .unwrap();
            p
        };
        let same_log = write_log(&same_proj, "SameProj_001", &project_a, "root");
        let other_log = write_log(&other_proj, "OtherPrj_002", &project_b, "root");
        let child_log = write_log(&child_sess, "ChildSub_003", &project_a, "child");
        let tmp_log = write_log(&invalid_dir, "BadTmp_004", &project_a, "root");

        let mut agent = sample_agent(AgentStatus::Idle);
        agent.adapter = "fx".to_string();
        agent.worktree_dir = project_a.display().to_string();
        agent.transcript_path = Some(current.display().to_string());

        assert!(validate_fx_transcript_candidate(&agent, &current, &same_log).is_ok());
        assert!(validate_fx_transcript_candidate(&agent, &current, &other_log).is_err());
        assert!(validate_fx_transcript_candidate(&agent, &current, &child_log).is_err());
        assert!(validate_fx_transcript_candidate(&agent, &current, &tmp_log).is_err());

        // Symlinked log.jsonl inside a valid session dir must be rejected.
        let alias_dir = v2.join("AliasSes_005");
        fs::create_dir_all(&alias_dir).unwrap();
        let alias_log = alias_dir.join("log.jsonl");
        std::os::unix::fs::symlink(&same_log, &alias_log).unwrap();
        assert!(validate_fx_transcript_candidate(&agent, &current, &alias_log).is_err());

        // `workspace_observation_belongs_to_agent` accepts post-fork fx `set/workspace`
        // (session_id: None) when observed at/after child creation, and rejects pre-fork.
        agent.fork_point = Some("Parent_0001".to_string());
        agent.session_id = Some("NewSess_0001".to_string());
        agent.created_at = 500;
        let pre_fork_obs = crate::adapters::WorkspaceObservation {
            cwd: project_b.display().to_string(),
            source: crate::workspace::ActiveWorkspaceSource::Fx,
            session_id: None,
            observed_at_millis: Some(400),
        };
        let post_fork_obs = crate::adapters::WorkspaceObservation {
            cwd: project_b.display().to_string(),
            source: crate::workspace::ActiveWorkspaceSource::Fx,
            session_id: None,
            observed_at_millis: Some(600),
        };
        assert!(!workspace_observation_belongs_to_agent(
            &pre_fork_obs,
            Some(&agent)
        ));
        assert!(workspace_observation_belongs_to_agent(
            &post_fork_obs,
            Some(&agent)
        ));

        let _ = fs::remove_dir_all(root);
    }
}
