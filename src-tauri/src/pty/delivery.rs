use super::*;

/// Cap on PTY output buffered before the frontend attaches. Recovered agent TUIs
/// can repaint a large transcript before the webview replays durable scrollback
/// and calls `pane_attach`; keeping the full repaint preserves SGR/background
/// state that later bytes in the same draw rely on.
#[cfg_attr(all(target_os = "macos", not(test)), allow(dead_code))]
pub(super) const BACKLOG_CAP: usize = 8 * 1024 * 1024;

/// Terminal probes buffered before attachment cannot be answered promptly. A
/// late reply can become editor input after tmux has stopped waiting for it
/// (ESC ] even opens an editor in some TUIs). Drop only those probes,
/// preserving rendering and live queries. Keep partial matches across reads,
/// including a probe straddling the attach boundary.
#[derive(Default)]
pub(super) struct StartupTerminalQueries {
    pending: Vec<u8>,
}

impl StartupTerminalQueries {
    pub(super) fn filter<'a>(&mut self, bytes: &'a [u8], buffering: bool) -> Cow<'a, [u8]> {
        const QUERIES: &[&[u8]] = &[
            // tmux asks for these while attaching a client. If the native
            // surface is still waiting for its first layout, Ghostty cannot
            // answer until after tmux's response window has closed. Replaying
            // them then types Ghostty's DA2 and XTVERSION replies into the
            // surviving agent instead (for example `1;10;0c>|ghostty 1.3.1`).
            b"\x1b[>c",
            b"\x1b[>0c",
            b"\x1b[>q",
            b"\x1b[>0q",
            b"\x1b]10;?\x07",
            b"\x1b]10;?\x1b\\",
            b"\x1b]11;?\x07",
            b"\x1b]11;?\x1b\\",
            b"\x1b]12;?\x07",
            b"\x1b]12;?\x1b\\",
        ];
        if !buffering && self.pending.is_empty() {
            return Cow::Borrowed(bytes);
        }
        let mut output = Vec::with_capacity(bytes.len());
        for &byte in bytes {
            if self.pending.is_empty() && !buffering {
                output.push(byte);
                continue;
            }
            self.pending.push(byte);
            loop {
                if QUERIES.contains(&self.pending.as_slice()) {
                    self.pending.clear();
                    break;
                }
                if QUERIES.iter().any(|query| query.starts_with(&self.pending)) {
                    break;
                }
                output.push(self.pending.remove(0));
                if self.pending.is_empty() {
                    break;
                }
            }
        }
        Cow::Owned(output)
    }
}

#[cfg_attr(all(target_os = "macos", not(test)), allow(dead_code))]
pub(super) fn start_reader_thread(
    state: AppState,
    pane_id: String,
    reader: Box<dyn Read + Send>,
    backlog: SharedBacklog,
    native_surface: bool,
    remote: Option<RemoteReaderContext>,
) {
    start_reader_thread_with_resume(
        state,
        pane_id,
        reader,
        backlog,
        native_surface,
        remote,
        None,
    );
}

pub(super) fn start_reader_thread_with_resume(
    state: AppState,
    pane_id: String,
    mut reader: Box<dyn Read + Send>,
    backlog: SharedBacklog,
    native_surface: bool,
    remote: Option<RemoteReaderContext>,
    resume_generation: Option<u64>,
) {
    let lifecycle = state.pane_lifecycle_gate(&pane_id);
    let startup_guard = lifecycle.lock().unwrap_or_else(|e| e.into_inner());
    let child = if remote.is_none() {
        if !state
            .pane_backlog(&pane_id)
            .ok()
            .flatten()
            .is_some_and(|current| Arc::ptr_eq(&backlog, &current))
        {
            return;
        }
        state.pane_child(&pane_id).ok().flatten()
    } else {
        None
    };
    let local_writer = remote
        .is_none()
        .then(|| state.local_reader_writer(&pane_id, &backlog))
        .flatten();
    let ordered_input = local_writer.as_ref().and_then(|writer| {
        NATIVE_INPUT_SENDERS
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&pane_id)
            .filter(|entry| entry.writer.ptr_eq(&Arc::downgrade(writer)))
            .map(|entry| entry.sender.clone())
    });
    drop(startup_guard);
    thread::spawn(move || {
        // 64KB per read: every chunk pays fixed costs beyond the syscall — the
        // durable scrollback append and, for native surfaces, the FFI handoff
        // with its buffer copy — so at the old 8KB a bulk producer (builds,
        // `cat` of a large file) paid that overhead 8x as often. Heap-allocated
        // to keep the reader thread's stack frame small.
        let mut buffer = vec![0_u8; 64 * 1024];
        let mut handshake = RemoteClientHandshake::default();
        let mut startup_terminal_queries = StartupTerminalQueries::default();
        let mut first_output = true;
        let mut framer = program_protocol::Framer::default();
        loop {
            match reader.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => {
                    let filtered;
                    let chunk = if let Some(remote) = remote.as_ref() {
                        if !remote.controller.is_current(remote.generation) {
                            return;
                        }
                        let (output, pid) = handshake.feed(&buffer[..count]);
                        if let Some(pid) = pid {
                            remote.controller.record_client_pid(remote.generation, pid);
                        }
                        filtered = output;
                        filtered.as_slice()
                    } else {
                        &buffer[..count]
                    };
                    // A replacement may already own the surface and its input
                    // queue while the old OS reader still drains buffered data.
                    if local_writer.is_some()
                        && state.local_reader_writer(&pane_id, &backlog).is_none()
                    {
                        continue;
                    }
                    let protocol_output;
                    let chunk = if let Some(writer) = local_writer.as_ref() {
                        let mut status_changed = false;
                        protocol_output = framer.feed(chunk, |event| {
                            use program_protocol::Event;
                            let reply = match event {
                                Event::Probe => Some(program_protocol::STATUS_REPLY.to_vec()),
                                Event::Resume(body) => resume_generation.and_then(|generation| {
                                    state
                                        .program_resume()
                                        .ingest(&state, &pane_id, generation, body)
                                }),
                                Event::Status(action) => {
                                    status_changed |=
                                        state.apply_program_status(&pane_id, writer, action);
                                    None
                                }
                            };
                            if let Some(bytes) = reply
                                && state.local_reader_writer(&pane_id, &backlog).is_some()
                            {
                                if let Some(input) = &ordered_input {
                                    let _ = input.send(NativeInputMessage::Data(bytes));
                                } else if !native_surface && let Ok(mut output) = writer.lock() {
                                    let _ = output.write_all(&bytes).and_then(|()| output.flush());
                                }
                            }
                        });
                        if status_changed {
                            state.emit(QmuxEvent::new(
                                "pane.program_status",
                                Some(pane_id.clone()),
                                None,
                                serde_json::json!({}),
                            ));
                        }
                        protocol_output.as_ref()
                    } else {
                        chunk
                    };
                    if chunk.is_empty() {
                        continue;
                    }
                    // Only live bytes from this process tree: restored history
                    // is replayed elsewhere and cannot trigger startup retries.
                    state.observe_codex_startup_output(&pane_id, chunk);
                    if first_output && remote.is_some() {
                        first_output = false;
                        record_remote_startup_elapsed(&state, &pane_id, "firstOutput");
                    }
                    // Hold the backlog lock only long enough to decide; emitting
                    // live happens after releasing it. `attach_pane` flips `ready`
                    // (and drains the buffer) under the same lock, so no chunk is
                    // ever both buffered and emitted, and order is preserved.
                    let (live, chunk) = match backlog.lock() {
                        Ok(mut backlog) => {
                            let chunk = startup_terminal_queries
                                .filter(chunk, native_surface && !backlog.ready);
                            if backlog.ready {
                                (true, chunk)
                            } else {
                                append_capped(&mut backlog.buffer, &chunk);
                                (false, chunk)
                            }
                        }
                        Err(_) => (true, startup_terminal_queries.filter(chunk, false)),
                    };
                    let chunk = chunk.as_ref();
                    if live {
                        // Hand the surface its bytes before touching disk: the
                        // durable append (and its occasional multi-MB trim) is
                        // recovery bookkeeping, and running it first put disk
                        // latency in front of every rendered chunk — including
                        // keystroke echo. Without a native surface (non-macOS)
                        // there is no renderer — the webview dropped the old
                        // per-chunk pty.data events unread — so output is only
                        // recorded.
                        if native_surface
                            && let Err(err) =
                                crate::native_terminal::receive(&pane_id, chunk, false)
                        {
                            eprintln!(
                                "qmux: failed to render output for native pane {pane_id}: {err}"
                            );
                        }
                        record_scrollback(&state, &pane_id, chunk);
                    }
                }
                Err(err) => {
                    state.emit(QmuxEvent::new(
                        "pty.read_error",
                        Some(pane_id.clone()),
                        None,
                        serde_json::json!({ "error": err.to_string() }),
                    ));
                    break;
                }
            }
        }
        // The PTY hit EOF, so the child has exited (or is about to). Reap it before
        // dropping the handle so it does not linger as a zombie occupying a PID slot
        // for the life of the qmux process, and report its real exit code rather
        // than a blanket `None`. A pane killed via `kill_pane` is already reaped and
        // removed there, so this returns None and emits the exit with no code.
        // Retire a local generation under the same pane-specific gate used by
        // insertion. Reap the captured child before taking the gate: a caller
        // can replace a pane while the old process is finishing.
        let _generation_guard;
        let exit_code = if let Some(remote) = remote {
            // A Ctrl-D typed moments before EOF is a deliberate exit, not a
            // dropped connection: close the pane outright — the same teardown
            // Cmd-W performs, including the remote session kill and undo
            // snapshot — instead of parking it on the reconnect banner. If the
            // local close fails, fall through to the reconnect flow. Remote
            // termination itself is best-effort and cannot block this close.
            if crate::native_terminal::take_recent_remote_ctrl_d(&pane_id) {
                if let Err(err) = kill_pane(&state, pane_id.clone()) {
                    eprintln!(
                        "qmux: failed to close remote pane {pane_id} exited with Ctrl-D: {err}"
                    );
                } else {
                    return;
                }
            }
            let Some(attachment) = remote.controller.clear_if_current(remote.generation) else {
                // A newer attachment owns the pane. This generation's late EOF
                // must not alter its state or remove its surface.
                return;
            };
            schedule_remote_reconnect(
                state.clone(),
                pane_id.clone(),
                remote.controller,
                remote.history,
                remote.commands,
                backlog.clone(),
                native_surface,
                "connectionLost".to_string(),
            );
            retire_remote_attachment(&pane_id, attachment);
            return;
        } else {
            let code = child
                .and_then(|child| child.lock().ok()?.wait().ok())
                .map(|status| status.exit_code() as i32);
            _generation_guard = lifecycle.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(generation) = resume_generation {
                state.program_resume().end(&state, &pane_id, generation);
            }
            if !state
                .pane_backlog(&pane_id)
                .ok()
                .flatten()
                .is_some_and(|current| Arc::ptr_eq(&backlog, &current))
            {
                return;
            }
            code
        };
        let pane_agent_id = state
            .agent_by_pane(&pane_id)
            .ok()
            .flatten()
            .map(|agent| agent.id);
        if let Some(agent_id) = pane_agent_id.as_deref()
            && let Err(err) = abort_fork_barrier_for_child(
                &state,
                agent_id,
                "Forked terminal exited before its initial prompt was accepted",
            )
        {
            eprintln!("qmux: failed to release fork barrier for exited agent {agent_id}: {err}");
        }
        // A shell closed with Ctrl-D or `exit` belongs in the same undo history
        // as an explicit close (and remote Ctrl-D). Also preserve queued work
        // when an agent exit would otherwise prune it. Capture is idempotent
        // because kill_pane may already have recorded this pane before EOF.
        let exited_shell = state
            .list_panes()
            .unwrap_or_default()
            .iter()
            .any(|pane| pane.id == pane_id && matches!(pane.kind, PaneKind::Shell));
        if (exited_shell
            || state
                .closing_pane_would_strand_queued_work(&pane_id)
                .unwrap_or(false))
            && let Err(err) = state.capture_last_closed_pane(&pane_id)
        {
            eprintln!("qmux: failed to capture exited pane {pane_id}: {err}");
        }
        if let Err(err) = state.remove_pane(&pane_id) {
            // A failure here (e.g. a poisoned model lock) leaves a dead pane in
            // state; log it so the stale entry has a trace rather than vanishing.
            eprintln!("qmux: failed to remove exited pane {pane_id}: {err}");
        }
        if native_surface {
            let _ = crate::native_terminal::remove(&pane_id);
            remove_native_input_writer(&pane_id);
        }
        if let Some(agent_id) = pane_agent_id
            && let Err(err) = release_waiters_for_agent(&state, &agent_id)
        {
            eprintln!("qmux: failed to release waiters for exited agent {agent_id}: {err}");
        }
        remove_shell_integration_dir(&pane_id);
        state.emit(QmuxEvent::pty_exit(pane_id, exit_code));
    });
}

/// How far below `BACKLOG_CAP` an over-cap backlog is trimmed. Draining the
/// front of the buffer is an O(len) memmove, and trimming to the cap exactly
/// re-ran it on every subsequent chunk of a saturated backlog — a multi-MB
/// memmove per PTY read. The slack amortizes that to one memmove per
/// `BACKLOG_TRIM_SLACK` bytes of overflow, at the cost of a saturated backlog
/// retaining slightly less than the cap.
#[cfg_attr(all(target_os = "macos", not(test)), allow(dead_code))]
pub(super) const BACKLOG_TRIM_SLACK: usize = BACKLOG_CAP / 8;

/// Appends to the pre-attach backlog, dropping the oldest bytes once it exceeds
/// the cap so a runaway pre-attach burst can't grow unbounded.
#[cfg_attr(all(target_os = "macos", not(test)), allow(dead_code))]
pub(super) fn append_capped(buffer: &mut Vec<u8>, chunk: &[u8]) {
    buffer.extend_from_slice(chunk);
    if buffer.len() > BACKLOG_CAP {
        let overflow = buffer.len() - (BACKLOG_CAP - BACKLOG_TRIM_SLACK);
        buffer.drain(..overflow);
    }
}

pub(super) fn record_scrollback(state: &AppState, pane_id: &str, chunk: &[u8]) {
    if let Err(err) = append_pane_scrollback(&state.config().workspace_root, pane_id, chunk) {
        eprintln!("qmux: failed to record scrollback for pane {pane_id}: {err}");
    }
}
