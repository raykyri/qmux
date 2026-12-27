use super::*;
use crate::adapters::codex::MessageDirectory;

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
pub(super) fn start_historical_transcript_tail(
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
pub(super) enum TailAction {
    Append(Turn),
    Model(String),
    Lifecycle(TranscriptLifecycleEvent, u64),
}

#[derive(Default)]
pub(super) struct AppendBatch {
    pub(super) actions: Vec<TailAction>,
    pub(super) replay: bool,
    pub(super) workspace: Option<WorkspaceObservation>,
    pub(super) line_count: usize,
    pub(super) claude_end: Option<(String, u128)>,
}

pub(super) fn decode_append(
    parser: TranscriptParser,
    agent_id: &str,
    first_index: usize,
    offset: u64,
    data: &str,
    workspace_agent: Option<&AgentInfo>,
    mut codex_directory: Option<&mut MessageDirectory>,
) -> AppendBatch {
    let mut batch = AppendBatch::default();
    let mut record_end = offset;
    for raw in data.split_inclusive('\n') {
        let index = first_index + batch.line_count;
        batch.line_count += 1;
        record_end += raw.len() as u64;
        let Ok(value) = serde_json::from_str::<Value>(raw) else {
            continue;
        };
        if workspace_agent.is_some_and(|a| a.adapter == "claude")
            && value.get("isSidechain") != Some(&Value::Bool(true))
        {
            match value.get("type").and_then(Value::as_str) {
                Some("assistant" | "user" | "api-request") => batch.claude_end = None,
                Some("system")
                    if value.get("subtype").and_then(Value::as_str) == Some("turn_duration") =>
                {
                    if let Some(session) = value
                        .get("session_id")
                        .or_else(|| value.get("sessionId"))
                        .and_then(Value::as_str)
                        && let Some(at) = crate::adapters::native_timestamp_ms(&value)
                            .and_then(|ms| u128::try_from(ms).ok())
                    {
                        batch.claude_end = Some((session.to_owned(), at));
                    }
                }
                _ => {}
            }
        }
        if let Some(directory) = codex_directory.as_deref_mut() {
            directory.observe(&value);
        }
        if !batch.replay && parser.replay_when.is_some_and(|requires| requires(&value)) {
            batch.replay = true;
            batch
                .actions
                .retain(|action| !matches!(action, TailAction::Append(_)));
        }
        if !batch.replay
            && let Some(mut turn) = parser.turn.and_then(|parse| parse(agent_id, index, &value))
        {
            if let Some(directory) = codex_directory.as_deref() {
                directory.attach(&mut turn);
            }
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
        let mut codex_directory = (adapter_id == "codex").then(MessageDirectory::default);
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
                    if let Some(directory) = &mut codex_directory {
                        *directory = MessageDirectory::from_snapshot(&raw_lines);
                    }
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
                        codex_directory.as_mut(),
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
                    // A live end-of-turn record can repair a missed hook's
                    // indicator, never drive dispatch or research completion.
                    // Remote timestamps cannot be compared to local hook arrival.
                    if historical_end.is_none()
                        && let Some((session, at)) = batch.claude_end
                        && let Some(event) =
                            state.claude_transcript_end(&agent_id, &transcript_path, &session, at)
                    {
                        state.emit(event);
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

pub(super) fn workspace_observation_belongs_to_agent(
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
/// Evict from the front without moving thousands of strings on every append.
/// Only a replay needs a contiguous slice for the provider's resolver.
#[derive(Default)]
pub(super) struct ReplayWindow {
    pub(super) lines: VecDeque<String>,
    pub(super) bytes: usize,
}

impl ReplayWindow {
    pub(super) fn extend(&mut self, records: impl IntoIterator<Item = String>) {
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

pub(super) fn transcript_lifecycle_agent_event(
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

/// Builds a `transcript.notice` event carrying a short, user-facing message about
/// the tail's health. A `None` message clears any notice the UI is showing.
pub(super) fn transcript_notice(agent_id: &str, path: &str, message: Option<&str>) -> QmuxEvent {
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
