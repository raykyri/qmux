use super::*;

/// Panes whose attach was requested before their native surface had committed
/// real geometry. Replaying durable scrollback into a surface that still has
/// its zero-frame default grid renders history at the wrong width; the fit
/// that follows the first real layout then reflows those rows and scatters
/// restored lines mid-row (most visibly zsh's PROMPT_SP full-width padding,
/// which turns every restored prompt into a diagonal staircase). Attaches are
/// parked here and finished by `complete_pending_attach` once Swift reports
/// the surface fitted to a real frame. The registry lock is only ever held for
/// an insert/remove — never across FFI or another lock.
type PendingBacklog = std::sync::Weak<Mutex<crate::state::PaneBacklog>>;
static DEFERRED_ATTACHES: LazyLock<Mutex<HashMap<String, PendingBacklog>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

pub(super) fn cancel_pending_attach(id: &str) {
    if let Ok(mut deferred) = DEFERRED_ATTACHES.lock() {
        deferred.remove(id);
    }
}

/// Marks a pane's frontend listener as live and flushes any output buffered
/// before it attached. Called once per pane, after the webview registers its
/// `qmux-event` listener, so the cold-start prompt is never lost to a startup
/// race. The buffered bytes are flushed before `ready` releases the reader to
/// deliver live, preserving output order. For native surfaces the flush also
/// waits for the surface's first real geometry fit (see `DEFERRED_ATTACHES`);
/// a call that arrives earlier returns Ok and is finished later by
/// `complete_pending_attach`.
pub fn attach_pane(state: &AppState, pane_id: String) -> Result<(), String> {
    attach_current(state, pane_id, None)
}

fn attach_current(
    state: &AppState,
    pane_id: String,
    expected: Option<&SharedBacklog>,
) -> Result<(), String> {
    let native_surface = state.pane_is_native(&pane_id)? == Some(true);
    let Some(backlog) = state.pane_backlog(&pane_id)? else {
        return if expected.is_some() {
            Ok(())
        } else {
            Err(format!("pane {pane_id} was not found"))
        };
    };
    if expected.is_some_and(|original| !Arc::ptr_eq(original, &backlog)) {
        return Ok(());
    }
    let pending = Arc::downgrade(&backlog);
    let mut backlog = backlog
        .lock()
        .map_err(|_| format!("pane {pane_id} backlog lock poisoned"))?;
    if !backlog.ready {
        if native_surface {
            // Never replay into a surface that still has its pre-layout
            // default grid: the fit after the first real layout would reflow
            // the replayed rows at a different width and scramble restored
            // history. Park the attach instead; the geometry-commit callback
            // finishes it. Register the deferral before probing readiness so
            // a commit landing between the probe and the return still finds
            // this pane parked.
            if let Ok(mut deferred) = DEFERRED_ATTACHES.lock() {
                deferred.insert(pane_id.clone(), pending);
            }
            if !crate::native_terminal::is_ready_for_replay(&pane_id)? {
                return Ok(());
            }
            if let Ok(mut deferred) = DEFERRED_ATTACHES.lock() {
                deferred.remove(&pane_id);
            }
            replay_history(
                &mut backlog.replay,
                || read_pane_scrollback(&state.config().workspace_root, &pane_id),
                |bytes, replay| crate::native_terminal::receive(&pane_id, bytes, replay),
            )?;
        }
        if !backlog.buffer.is_empty() {
            let pending = std::mem::take(&mut backlog.buffer);
            if native_surface
                && let Err(err) = crate::native_terminal::receive(&pane_id, &pending, false)
            {
                // Keep startup output available for the attach retry. It
                // has not been recorded yet, so a successful retry cannot
                // duplicate these bytes in durable history.
                backlog.buffer = pending;
                return Err(err);
            }
            // Without a native surface (non-macOS) there is no renderer: the
            // webview dropped the old per-chunk pty.data events unread, so the
            // backlog goes straight to durable scrollback.
            record_scrollback(state, &pane_id, &pending);
        }
        // Only release the reader after every startup byte was accepted. A
        // failed native receive leaves this false so the frontend's attach
        // retry cannot turn a transient surface-creation race into a blank pane.
        backlog.ready = true;
    }
    Ok(())
}

// Native receive is all-or-nothing. Advance only after each accepted write,
// including the mode reset which must bypass historical query filtering.
pub(super) fn replay_history(
    stage: &mut crate::state::ReplayStage,
    read: impl FnOnce() -> Result<Vec<u8>, String>,
    mut receive: impl FnMut(&[u8], bool) -> Result<(), String>,
) -> Result<(), String> {
    use crate::state::ReplayStage;
    if *stage == ReplayStage::History {
        let history = read()?;
        if history.is_empty() {
            *stage = ReplayStage::Backlog;
            return Ok(());
        }
        let restored = sanitize_scrollback_replay(&history);
        if !restored.is_empty() {
            receive(&restored, true)?;
        }
        *stage = ReplayStage::Reset;
    }
    if *stage == ReplayStage::Reset {
        receive(RESTORED_SCROLLBACK_TERMINAL_RESET, false)?;
        *stage = ReplayStage::Backlog;
    }
    Ok(())
}

/// Finishes an attach that `attach_pane` parked while the native surface still
/// had its pre-layout default grid. Called from native callbacks (geometry
/// commit, grid resize) that fire on the main thread, so it only touches the
/// deferral set inline; the flush itself runs on a worker because it reads
/// scrollback from disk and hops back to the main thread to hand Ghostty the
/// bytes. If the surface is still not ready, the re-run of `attach_pane`
/// re-parks the pane, so a premature trigger loses nothing.
pub fn complete_pending_attach(state: &AppState, pane_id: &str) {
    let Some(original) = DEFERRED_ATTACHES
        .lock()
        .ok()
        .and_then(|mut deferred| deferred.remove(pane_id))
        .and_then(|pending| pending.upgrade())
    else {
        return;
    };
    let state = state.clone();
    let pane_id = pane_id.to_string();
    std::thread::spawn(move || {
        // The original IPC already succeeded while waiting for geometry,
        // so there is no frontend promise left to retry a failed delivery.
        for delay in [0, 50, 150, 500, 1000] {
            thread::sleep(Duration::from_millis(delay));
            match attach_current(&state, pane_id.clone(), Some(&original)) {
                Ok(()) => return,
                Err(err) if delay == 1000 => {
                    eprintln!("qmux: failed to complete deferred attach for pane {pane_id}: {err}");
                }
                Err(_) => {}
            }
        }
    });
}

#[test]
#[ignore = "manual pane benchmark"]
fn bench_panes_replay() {
    let history = b"\x1b[32mexample output\x1b[0m\r\n".repeat(100_000);
    let size = history.len();
    let start = Instant::now();
    let mut accepted = 0;
    replay_history(
        &mut Default::default(),
        || Ok(history),
        |bytes, _| {
            accepted += bytes.len();
            Ok(())
        },
    )
    .unwrap();
    eprintln!(
        "prepared {size} replay bytes in {:?}, delivered {accepted} to mock",
        start.elapsed()
    );
    let mut backlog = Vec::new();
    let start = Instant::now();
    for _ in 0..4096 {
        append_capped(&mut backlog, &[0; 4096]);
    }
    eprintln!(
        "16 MiB startup burst {:?}, retained {} bytes",
        start.elapsed(),
        backlog.len()
    );
    assert!(backlog.len() <= BACKLOG_CAP);
}
