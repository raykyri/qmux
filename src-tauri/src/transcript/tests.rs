use super::*;
use crate::config::{
    AdapterConfigs, ClaudeAdapterConfig, CodexAdapterConfig, GrokAdapterConfig, MuseAdapterConfig,
    OpencodeAdapterConfig, QmuxConfig,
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
    let prefix = "not json\r\n{\"type\":\"event_msg\",\"payload\":{\"type\":\"task_started\"}}\r\n";
    let data = format!(
        "{prefix}{}\n{}\n",
        json!({"type":"turn_context","payload":{"model":"m1"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"user","content":"hello"}})
    );
    let batch = decode_append(parser, "a", 12, 200, &data, None, None);
    assert!(!batch.replay);
    assert_eq!(batch.line_count, 4);
    assert!(matches!(batch.actions.as_slice(), [
        TailAction::Lifecycle(TranscriptLifecycleEvent::TurnStarted, end),
        TailAction::Model(model),
        TailAction::Append(turn)
    ] if *end == 200 + prefix.len() as u64 && model == "m1" && turn.source_index == 15));
}

#[test]
fn codex_message_directory_follows_turn_context_for_history_and_live_links() {
    let state = test_state();
    let adapter = state.adapters().get("codex").unwrap();
    let records = [
        json!({"type":"turn_context","payload":{"cwd":"file:///tmp/my%20project"}}),
        json!({"type":"event_msg","payload":{"type":"item_completed","item":{"type":"CommandExecution","cwd":"/unrelated"}}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":"first"}}),
        json!({"type":"turn_context","payload":{"cwd":"/other"}}),
        json!({"type":"response_item","payload":{"type":"message","role":"assistant","content":"second"}}),
    ].map(|value| value.to_string());
    let history = adapter.resolve_transcript_turns("a", 0, &records);
    assert_eq!(history[0].message_cwd.as_deref(), Some("/tmp/my project"));
    assert_eq!(history[1].message_cwd.as_deref(), Some("/other"));
    let mut directory = crate::adapters::codex::MessageDirectory::from_snapshot(&records[..2]);
    let mut live = Vec::new();
    for (index, record) in records.iter().enumerate().skip(2) {
        let batch = decode_append(
            adapter.transcript_parser(),
            "a",
            index,
            0,
            record,
            None,
            Some(&mut directory),
        );
        for action in batch.actions {
            if let TailAction::Append(turn) = action {
                live.push(turn);
            }
        }
    }
    assert_eq!(history, live);
}

#[test]
fn claude_foreground_end_requires_a_main_turn_without_newer_work() {
    let state = test_state();
    let parser = state.adapters().get("claude").unwrap().transcript_parser();
    let mut agent = sample_agent(AgentStatus::Running);
    agent.adapter = "claude".into();
    let read =
        |lines: &str| decode_append(parser, "agent-1", 0, 0, lines, Some(&agent), None).claude_end;
    let mut end = json!({"type":"system","subtype":"turn_duration","timestamp":1700000000000_i64,"sessionId":"s"});
    assert_eq!(read(&format!("{end}\n")), Some(("s".into(), 1700000000000)));
    let user = json!({"type":"user","message":{"content":"next"}});
    assert_eq!(read(&format!("{end}\n{user}\n")), None);
    end["isSidechain"] = json!(true);
    assert_eq!(read(&format!("{end}\n")), None);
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
    let batch = decode_append(parser, "a", 0, 0, &data, None, None);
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
        strip_leading_tagged_instruction_blocks("<system-reminder>\ninjected\n</system-reminder>"),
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
    let path =
        Path::new("/Users/raymond/.codex/sessions/2026/06/21/rollout-2026-06-21T20-08-03-id.jsonl");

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
