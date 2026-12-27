use crate::adapters::{
    AdapterNotification, PrepareShellAgentLaunchRequest, PrepareShellClaudeLaunchRequest,
    agent_fork, agent_prepare_shell_launch, ingest_adapter_notification, notification_adapter_hint,
};
use crate::connection_limit::ConnectionLimiter;
use crate::events::QmuxEvent;
use crate::pty::{PaneWriteOptions, write_pane};
use crate::state::{AppState, PaneKind, canonical_loopback_artifact_url};
use crate::workspace::{
    LaunchOrigin, recover_shell_agent_from_session_start, validate_launch_workspace,
};
use qmux_proto::{
    BrowserOpenFileHeader, ControlRequest, ControlResponse, PublicControlRequest,
    WorkspaceObservation, WorkspaceObservationKind,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::fs;
use std::io::{BufRead, BufReader, ErrorKind, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

const CONTROL_SOCKET_READ_TIMEOUT: Duration = Duration::from_secs(5);
const REMOTE_FILE_READ_TIMEOUT: Duration = Duration::from_secs(60);
/// The streamed upload body is not part of this line. Keep request metadata
/// bounded before authentication so a peer cannot grow a handler without limit.
const MAX_CONTROL_HEADER_BYTES: u64 = 16 * 1024 * 1024;
/// Cap on concurrent client-handler threads. Connections are mostly one-shot
/// (hook notifies, CLI invocations); remote file uploads may remain active for
/// up to 60 seconds. This covers simultaneous in-flight requests, not panes,
/// while keeping a connection-spamming process from exhausting threads/FDs. At
/// the cap the supervisor leaves excess connections in the kernel listen backlog
/// and keeps polling so health checks still run.
const MAX_CONCURRENT_CLIENTS: usize = 64;
/// Backoff after a failed accept. Persistent accept errors (e.g. EMFILE under
/// FD exhaustion) would otherwise spin this loop hot.
const ACCEPT_ERROR_BACKOFF: Duration = Duration::from_millis(100);
#[cfg(not(test))]
const HEALTH_POLL_TIMEOUT: Duration = Duration::from_millis(500);
#[cfg(test)]
const HEALTH_POLL_TIMEOUT: Duration = Duration::from_millis(50);
#[cfg(not(test))]
const RECOVERY_BACKOFF: Duration = Duration::from_millis(100);
#[cfg(test)]
const RECOVERY_BACKOFF: Duration = Duration::from_millis(20);
const RECOVERY_BACKOFF_MAX: Duration = Duration::from_secs(2);
const REPEATED_RECOVERY_FAILURES_BEFORE_WARN: u32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SocketWatchState {
    Healthy,
    Missing,
    Recovering,
    Conflict,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum PathCheck {
    Healthy,
    Missing,
    Conflict,
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ControlCredential {
    LocalPane,
    RemotePane,
    InteractiveUser,
}

enum GenerationEnd {
    Stopped,
    Missing,
    Conflict,
}

struct SupervisorShared {
    stop: AtomicBool,
    generation: AtomicU64,
    #[cfg(test)]
    panic_next: AtomicBool,
    #[cfg(test)]
    transitions: Mutex<Vec<String>>,
}

/// Owns the control-socket supervisor thread. Shutdown must stop and join this
/// before removing the socket file; otherwise the watchdog can recreate the
/// path while the process is exiting.
pub struct ControlSocketRuntime {
    shared: Arc<SupervisorShared>,
    wakeup: Mutex<Option<UnixStream>>,
    thread: Mutex<Option<JoinHandle<()>>>,
    state: AppState,
}

impl ControlSocketRuntime {
    /// Stop the supervisor, join it, then remove the pathname only if this
    /// process still owns the inode currently at the configured path.
    pub fn shutdown(&self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        if let Ok(guard) = self.wakeup.lock()
            && let Some(wakeup) = guard.as_ref()
        {
            let _ = (&*wakeup).write_all(&[1]);
        }
        if let Ok(mut slot) = self.thread.lock()
            && let Some(handle) = slot.take()
            && handle.thread().id() != thread::current().id()
        {
            let _ = handle.join();
        }
        if self.state.owns_control_socket() {
            let _ = fs::remove_file(&self.state.config().socket_path);
        }
        self.state.clear_control_socket_identity();
    }

    #[cfg(test)]
    fn inject_panic(&self) {
        self.shared.panic_next.store(true, Ordering::SeqCst);
        if let Ok(guard) = self.wakeup.lock()
            && let Some(wakeup) = guard.as_ref()
        {
            let _ = (&*wakeup).write_all(&[1]);
        }
    }

    #[cfg(test)]
    fn transitions(&self) -> Vec<String> {
        self.shared
            .transitions
            .lock()
            .map(|events| events.clone())
            .unwrap_or_default()
    }
}

impl Drop for ControlSocketRuntime {
    fn drop(&mut self) {
        self.shutdown();
    }
}

pub fn start_control_socket(state: AppState) -> Result<ControlSocketRuntime, String> {
    crate::shell_jobs::start_shell_job_monitor(state.clone());
    start_control_socket_runtime(state, MAX_CONCURRENT_CLIENTS)
}

fn start_control_socket_runtime(
    state: AppState,
    max_clients: usize,
) -> Result<ControlSocketRuntime, String> {
    let socket_path = state.config().socket_path.clone();
    remove_stale_socket(&socket_path)?;
    let (listener, identity) = bind_control_socket(&socket_path)?;
    state.set_control_socket_identity(identity.0, identity.1);

    let (wakeup_reader, wakeup_writer) = UnixStream::pair()
        .map_err(|err| format!("failed to create control socket wakeup pipe: {err}"))?;
    wakeup_reader
        .set_nonblocking(true)
        .map_err(|err| format!("failed to configure control socket wakeup pipe: {err}"))?;
    wakeup_writer
        .set_nonblocking(true)
        .map_err(|err| format!("failed to configure control socket wakeup pipe: {err}"))?;

    let shared = Arc::new(SupervisorShared {
        stop: AtomicBool::new(false),
        generation: AtomicU64::new(1),
        #[cfg(test)]
        panic_next: AtomicBool::new(false),
        #[cfg(test)]
        transitions: Mutex::new(Vec::new()),
    });
    let thread_shared = Arc::clone(&shared);
    let thread_state = state.clone();
    let thread_path = socket_path.clone();
    let handle = thread::Builder::new()
        .name("qmux-control-socket".to_string())
        .spawn(move || {
            supervise_control_socket(
                thread_state,
                thread_path,
                listener,
                identity,
                wakeup_reader,
                thread_shared,
                max_clients,
            );
        })
        .map_err(|err| {
            if state.owns_control_socket() {
                let _ = fs::remove_file(&socket_path);
            }
            state.clear_control_socket_identity();
            format!("failed to start control socket supervisor: {err}")
        })?;

    Ok(ControlSocketRuntime {
        shared,
        wakeup: Mutex::new(Some(wakeup_writer)),
        thread: Mutex::new(Some(handle)),
        state,
    })
}

fn remove_stale_socket(socket_path: &Path) -> Result<(), String> {
    // Remove any stale socket unconditionally; a missing path is not an error.
    // Probing with exists() first would open a time-of-check/time-of-use window.
    match fs::remove_file(socket_path) {
        Ok(()) => Ok(()),
        Err(err) if err.kind() == ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!(
            "failed to remove stale socket {}: {err}",
            socket_path.display()
        )),
    }
}

fn bind_control_socket(socket_path: &Path) -> Result<(UnixListener, (u64, u64)), String> {
    // Restrict the socket's parent directory to the owning user *before* binding.
    // With the directory untraversable by other accounts, the socket is never
    // reachable by them even during the brief window between bind() and the
    // explicit chmod below, and no other user can pre-create the socket path.
    // Config sets this best-effort at startup; enforce it strictly here so we
    // fail loudly rather than expose the control plane on a world-traversable dir.
    if let Some(parent) = socket_path.parent() {
        fs::create_dir_all(parent)
            .map_err(|err| format!("failed to create socket dir {}: {err}", parent.display()))?;
        fs::set_permissions(parent, fs::Permissions::from_mode(0o700))
            .map_err(|err| format!("failed to restrict socket dir {}: {err}", parent.display()))?;
    }

    let listener = UnixListener::bind(socket_path)
        .map_err(|err| format!("failed to bind socket {}: {err}", socket_path.display()))?;

    // Restrict the socket to the owning user so the per-pane token is not the only thing
    // standing between other local accounts and the control plane.
    if let Err(err) = fs::set_permissions(socket_path, fs::Permissions::from_mode(0o600)) {
        drop(listener);
        let _ = fs::remove_file(socket_path);
        return Err(format!(
            "failed to restrict socket permissions {}: {err}",
            socket_path.display()
        ));
    }

    if let Err(err) = listener.set_nonblocking(true) {
        drop(listener);
        let _ = fs::remove_file(socket_path);
        return Err(format!(
            "failed to configure socket {} as nonblocking: {err}",
            socket_path.display()
        ));
    }

    let meta = match fs::symlink_metadata(socket_path) {
        Ok(meta) => meta,
        Err(err) => {
            drop(listener);
            let _ = fs::remove_file(socket_path);
            return Err(format!(
                "failed to stat bound socket {}: {err}",
                socket_path.display()
            ));
        }
    };
    Ok((listener, (meta.dev(), meta.ino())))
}

fn supervise_control_socket(
    state: AppState,
    socket_path: PathBuf,
    listener: UnixListener,
    mut identity: (u64, u64),
    wakeup: UnixStream,
    shared: Arc<SupervisorShared>,
    max_clients: usize,
) {
    let limiter = ConnectionLimiter::new(max_clients);
    let mut watch_state = SocketWatchState::Healthy;
    let mut recovery_failures = 0;
    let mut listener = Some(listener);

    loop {
        if shared.stop.load(Ordering::SeqCst) {
            break;
        }
        let Some(current) = listener.take() else {
            match recover_missing_socket(
                &state,
                &socket_path,
                &shared,
                &mut watch_state,
                &mut recovery_failures,
            ) {
                Recovered::Stopped => break,
                Recovered::Bound(next_listener, next_identity) => {
                    listener = Some(next_listener);
                    identity = next_identity;
                }
                Recovered::Conflict => {
                    if wait_for_conflict_to_clear(
                        &state,
                        &socket_path,
                        &wakeup,
                        &shared,
                        &mut watch_state,
                    )
                    .is_none()
                    {
                        break;
                    }
                }
            }
            continue;
        };

        let outcome = catch_unwind(AssertUnwindSafe(|| {
            run_listener_generation(
                &state,
                &socket_path,
                &current,
                identity,
                &wakeup,
                &shared,
                &limiter,
                &mut watch_state,
            )
        }));
        drop(current);

        match outcome {
            Ok(GenerationEnd::Stopped) => break,
            Ok(GenerationEnd::Missing) => {}
            Ok(GenerationEnd::Conflict) => {
                state.clear_control_socket_identity();
                if wait_for_conflict_to_clear(
                    &state,
                    &socket_path,
                    &wakeup,
                    &shared,
                    &mut watch_state,
                )
                .is_none()
                {
                    break;
                }
            }
            Err(_) => {
                reclaim_owned_socket(&state, &socket_path);
                enter_watch_state(
                    &state,
                    &socket_path,
                    &shared,
                    &mut watch_state,
                    SocketWatchState::Recovering,
                    Some("control socket listener panicked"),
                );
            }
        }
    }
}

enum Recovered {
    Stopped,
    Bound(UnixListener, (u64, u64)),
    Conflict,
}

fn recover_missing_socket(
    state: &AppState,
    socket_path: &Path,
    shared: &SupervisorShared,
    watch_state: &mut SocketWatchState,
    recovery_failures: &mut u32,
) -> Recovered {
    let mut backoff = RECOVERY_BACKOFF;
    loop {
        if shared.stop.load(Ordering::SeqCst) {
            return Recovered::Stopped;
        }
        match inspect_socket_path(socket_path, state.control_socket_identity()) {
            PathCheck::Conflict => {
                enter_watch_state(
                    state,
                    socket_path,
                    shared,
                    watch_state,
                    SocketWatchState::Conflict,
                    Some("control socket path is occupied by another listener"),
                );
                state.clear_control_socket_identity();
                return Recovered::Conflict;
            }
            PathCheck::Healthy | PathCheck::Missing | PathCheck::Unknown => {}
        }

        match bind_control_socket(socket_path) {
            Ok((listener, identity)) => {
                state.set_control_socket_identity(identity.0, identity.1);
                shared.generation.fetch_add(1, Ordering::SeqCst);
                *recovery_failures = 0;
                enter_watch_state(
                    state,
                    socket_path,
                    shared,
                    watch_state,
                    SocketWatchState::Healthy,
                    None,
                );
                return Recovered::Bound(listener, identity);
            }
            Err(err) => {
                if matches!(inspect_socket_path(socket_path, None), PathCheck::Conflict) {
                    enter_watch_state(
                        state,
                        socket_path,
                        shared,
                        watch_state,
                        SocketWatchState::Conflict,
                        Some(&err),
                    );
                    state.clear_control_socket_identity();
                    return Recovered::Conflict;
                }
                *recovery_failures = recovery_failures.saturating_add(1);
                enter_watch_state(
                    state,
                    socket_path,
                    shared,
                    watch_state,
                    SocketWatchState::Recovering,
                    Some(&err),
                );
                if *recovery_failures == REPEATED_RECOVERY_FAILURES_BEFORE_WARN {
                    warn_control_socket(
                        state,
                        &format!(
                            "qmux could not restore the control socket at {}: {err}. CLI commands will fail until it recovers.",
                            socket_path.display()
                        ),
                    );
                }
                if shared.stop.load(Ordering::SeqCst) {
                    return Recovered::Stopped;
                }
                thread::sleep(backoff);
                backoff = (backoff * 2).min(RECOVERY_BACKOFF_MAX);
            }
        }
    }
}

fn wait_for_conflict_to_clear(
    state: &AppState,
    socket_path: &Path,
    wakeup: &UnixStream,
    shared: &Arc<SupervisorShared>,
    watch_state: &mut SocketWatchState,
) -> Option<()> {
    enter_watch_state(
        state,
        socket_path,
        shared,
        watch_state,
        SocketWatchState::Conflict,
        Some("control socket path is occupied by another listener"),
    );
    prompt_replace_conflict_socket(state, socket_path, shared);
    loop {
        if shared.stop.load(Ordering::SeqCst) {
            return None;
        }
        match inspect_socket_path(socket_path, None) {
            PathCheck::Missing => {
                enter_watch_state(
                    state,
                    socket_path,
                    shared,
                    watch_state,
                    SocketWatchState::Missing,
                    None,
                );
                return Some(());
            }
            PathCheck::Healthy | PathCheck::Conflict | PathCheck::Unknown => {}
        }
        if poll_wakeup_only(wakeup, HEALTH_POLL_TIMEOUT).is_err()
            && shared.stop.load(Ordering::SeqCst)
        {
            return None;
        }
        drain_wakeup(wakeup);
    }
}

fn run_listener_generation(
    state: &AppState,
    socket_path: &Path,
    listener: &UnixListener,
    identity: (u64, u64),
    wakeup: &UnixStream,
    shared: &SupervisorShared,
    limiter: &ConnectionLimiter,
    watch_state: &mut SocketWatchState,
) -> GenerationEnd {
    let mut accept_error: Option<String> = None;
    loop {
        if shared.stop.load(Ordering::SeqCst) {
            return GenerationEnd::Stopped;
        }
        #[cfg(test)]
        if shared.panic_next.swap(false, Ordering::SeqCst) {
            panic!("test-injected control socket panic");
        }

        match poll_listener_and_wakeup(listener, wakeup, HEALTH_POLL_TIMEOUT) {
            Ok(ready) => {
                if ready.wakeup {
                    drain_wakeup(wakeup);
                    if shared.stop.load(Ordering::SeqCst) {
                        return GenerationEnd::Stopped;
                    }
                }
                if ready.listener {
                    match limiter.try_acquire() {
                        None => thread::sleep(ACCEPT_ERROR_BACKOFF),
                        Some(slot) => match listener.accept() {
                            Ok((stream, _)) => {
                                accept_error = None;
                                if let Err(err) = stream.set_nonblocking(false) {
                                    eprintln!(
                                        "qmux: failed to configure control socket client as blocking: {err}"
                                    );
                                    continue;
                                }
                                let state = state.clone();
                                let _ = thread::Builder::new()
                                    .name("qmux-control-client".to_string())
                                    .spawn(move || {
                                        let _slot = slot;
                                        handle_client(state, stream);
                                    });
                            }
                            Err(err) if err.kind() == ErrorKind::WouldBlock => {}
                            Err(err) if err.kind() == ErrorKind::Interrupted => {}
                            Err(err) => {
                                let message = err.to_string();
                                if accept_error.as_deref() != Some(message.as_str()) {
                                    accept_error = Some(message.clone());
                                    enter_watch_state(
                                        state,
                                        socket_path,
                                        shared,
                                        watch_state,
                                        SocketWatchState::Recovering,
                                        Some(&message),
                                    );
                                }
                                thread::sleep(ACCEPT_ERROR_BACKOFF);
                            }
                        },
                    }
                }
            }
            Err(err) => {
                let message = err.to_string();
                enter_watch_state(
                    state,
                    socket_path,
                    shared,
                    watch_state,
                    SocketWatchState::Recovering,
                    Some(&message),
                );
                thread::sleep(ACCEPT_ERROR_BACKOFF);
            }
        }

        match inspect_socket_path(socket_path, Some(identity)) {
            PathCheck::Healthy => {
                if *watch_state != SocketWatchState::Healthy {
                    enter_watch_state(
                        state,
                        socket_path,
                        shared,
                        watch_state,
                        SocketWatchState::Healthy,
                        None,
                    );
                }
            }
            PathCheck::Missing => {
                enter_watch_state(
                    state,
                    socket_path,
                    shared,
                    watch_state,
                    SocketWatchState::Missing,
                    None,
                );
                return GenerationEnd::Missing;
            }
            PathCheck::Conflict => {
                enter_watch_state(
                    state,
                    socket_path,
                    shared,
                    watch_state,
                    SocketWatchState::Conflict,
                    Some("control socket path is occupied by another listener"),
                );
                return GenerationEnd::Conflict;
            }
            PathCheck::Unknown => {}
        }
    }
}

fn inspect_socket_path(path: &Path, owned: Option<(u64, u64)>) -> PathCheck {
    match fs::symlink_metadata(path) {
        Ok(meta) => match owned {
            Some((device, inode)) if meta.dev() == device && meta.ino() == inode => {
                PathCheck::Healthy
            }
            Some(_) => PathCheck::Conflict,
            None => PathCheck::Conflict,
        },
        Err(err) if err.kind() == ErrorKind::NotFound => PathCheck::Missing,
        Err(_) => PathCheck::Unknown,
    }
}

fn reclaim_owned_socket(state: &AppState, socket_path: &Path) {
    if state.owns_control_socket() {
        let _ = fs::remove_file(socket_path);
    }
    state.clear_control_socket_identity();
}

/// Unlink a replacement socket the user confirmed taking over. Never deletes a
/// path this process currently owns, and no-ops after the supervisor has stopped
/// so a late dialog confirmation cannot steal a later instance's socket.
fn take_over_conflict_socket(state: &AppState, socket_path: &Path, stopped: bool) {
    if stopped || state.owns_control_socket() {
        return;
    }
    match fs::remove_file(socket_path) {
        Ok(()) => {
            eprintln!(
                "qmux: removed replacement control socket at {}",
                socket_path.display()
            );
        }
        Err(err) if err.kind() == ErrorKind::NotFound => {}
        Err(err) => {
            eprintln!(
                "qmux: failed to remove replacement control socket at {}: {err}",
                socket_path.display()
            );
        }
    }
}

fn enter_watch_state(
    state: &AppState,
    socket_path: &Path,
    shared: &SupervisorShared,
    current: &mut SocketWatchState,
    next: SocketWatchState,
    error: Option<&str>,
) {
    if *current == next {
        return;
    }
    *current = next;
    let event = match next {
        SocketWatchState::Healthy => "control_socket.recovered",
        SocketWatchState::Missing => "control_socket.missing",
        SocketWatchState::Recovering => "control_socket.error",
        SocketWatchState::Conflict => "control_socket.conflict",
    };
    if next == SocketWatchState::Healthy {
        eprintln!(
            "qmux: control socket recovered at {}",
            socket_path.display()
        );
    } else if let Some(error) = error {
        eprintln!("qmux: {event}: {error}");
    } else {
        eprintln!("qmux: {event} at {}", socket_path.display());
    }
    emit_watch_event(
        state,
        event,
        socket_path,
        shared.generation.load(Ordering::SeqCst),
        error,
    );
    #[cfg(test)]
    if let Ok(mut events) = shared.transitions.lock() {
        events.push(event.to_string());
    }
}

fn emit_watch_event(
    state: &AppState,
    event: &str,
    socket_path: &Path,
    generation: u64,
    error: Option<&str>,
) {
    let identity = |pair: Option<(u64, u64)>| {
        pair.map(|(device, inode)| json!({ "device": device, "inode": inode }))
    };
    state.emit(QmuxEvent::new(
        event,
        None,
        None,
        json!({
            "path": socket_path.display().to_string(),
            "generation": generation,
            "currentInode": identity(state.control_socket_identity()),
            "error": error,
        }),
    ));
}

fn warn_control_socket(state: &AppState, message: &str) {
    eprintln!("qmux: {message}");
    if let Some(app) = state.app_handle() {
        use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
        app.dialog()
            .message(message)
            .title("qmux")
            .kind(MessageDialogKind::Warning)
            .show(|_| {});
    }
}

fn prompt_replace_conflict_socket(
    state: &AppState,
    socket_path: &Path,
    shared: &Arc<SupervisorShared>,
) {
    let message = format!(
        "The qmux control socket at {} was replaced by another process. CLI commands will not reach this instance until that socket is removed.\n\nDelete the replacement and take over this socket?",
        socket_path.display()
    );
    eprintln!("qmux: {message}");
    let Some(app) = state.app_handle() else {
        return;
    };
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    let state = state.clone();
    let path = socket_path.to_path_buf();
    let shared = Arc::clone(shared);
    app.dialog()
        .message(message)
        .title("qmux")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Delete and Replace".into(),
            "Leave It".into(),
        ))
        .show(move |confirmed| {
            if confirmed {
                take_over_conflict_socket(&state, &path, shared.stop.load(Ordering::SeqCst));
            }
        });
}

struct PollReady {
    listener: bool,
    wakeup: bool,
}

fn poll_listener_and_wakeup(
    listener: &UnixListener,
    wakeup: &UnixStream,
    timeout: Duration,
) -> std::io::Result<PollReady> {
    let mut fds = [
        libc::pollfd {
            fd: listener.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
        libc::pollfd {
            fd: wakeup.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        },
    ];
    poll_fds(&mut fds, timeout)?;
    Ok(PollReady {
        listener: fds[0].revents & (libc::POLLIN | libc::POLLERR | libc::POLLHUP) != 0,
        wakeup: fds[1].revents & (libc::POLLIN | libc::POLLERR | libc::POLLHUP) != 0,
    })
}

fn poll_wakeup_only(wakeup: &UnixStream, timeout: Duration) -> std::io::Result<()> {
    let mut fds = [libc::pollfd {
        fd: wakeup.as_raw_fd(),
        events: libc::POLLIN,
        revents: 0,
    }];
    poll_fds(&mut fds, timeout).map(|_| ())
}

fn poll_fds(fds: &mut [libc::pollfd], timeout: Duration) -> std::io::Result<bool> {
    let timeout_ms = i32::try_from(timeout.as_millis()).unwrap_or(i32::MAX);
    loop {
        let n = unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, timeout_ms) };
        if n < 0 {
            let err = std::io::Error::last_os_error();
            if err.kind() == ErrorKind::Interrupted {
                continue;
            }
            return Err(err);
        }
        return Ok(n > 0);
    }
}

fn drain_wakeup(wakeup: &UnixStream) {
    let mut buf = [0_u8; 32];
    loop {
        match (&*wakeup).read(&mut buf) {
            Ok(0) => break,
            Ok(_) => continue,
            Err(err) if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::Interrupted) => {
                break;
            }
            Err(_) => break,
        }
    }
}

fn handle_client(state: AppState, stream: UnixStream) {
    handle_client_with_timeout(state, stream, CONTROL_SOCKET_READ_TIMEOUT);
}

fn handle_client_with_timeout(state: AppState, mut stream: UnixStream, read_timeout: Duration) {
    let same_user_peer = peer_is_current_user(&stream);
    let reader_stream = match stream.try_clone() {
        Ok(stream) => stream,
        Err(err) => {
            let _ = write_response(&mut stream, Err(format!("failed to clone socket: {err}")));
            return;
        }
    };
    if let Err(err) = reader_stream.set_read_timeout(Some(read_timeout)) {
        let _ = write_response(
            &mut stream,
            Err(format!("failed to set socket read timeout: {err}")),
        );
        return;
    }
    let mut reader = BufReader::new(reader_stream);

    loop {
        let mut line = String::new();
        let read = match reader
            .by_ref()
            .take(MAX_CONTROL_HEADER_BYTES + 1)
            .read_line(&mut line)
        {
            Ok(0) => return,
            Ok(read) => read,
            Err(err) if matches!(err.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut) => {
                return;
            }
            Err(err) => {
                let _ = write_response(
                    &mut stream,
                    Err(format!("failed to read socket request: {err}")),
                );
                return;
            }
        };
        if read as u64 > MAX_CONTROL_HEADER_BYTES {
            let _ = write_response(
                &mut stream,
                Err("control request header is too large".into()),
            );
            return;
        }
        let trimmed = line.trim_end();
        let request = match serde_json::from_str::<ControlRequest>(trimmed) {
            Ok(request) => request,
            Err(err) => {
                if let Ok(herdr) = serde_json::from_str::<HerdrRpcRequest>(trimmed) {
                    let result = handle_herdr_rpc(&state, herdr.method.as_str(), herdr.params);
                    if write_herdr_rpc_response(&mut stream, herdr.id, result).is_err() {
                        return;
                    }
                    continue;
                }
                let _ = write_response(&mut stream, Err(format!("invalid control request: {err}")));
                return;
            }
        };
        let streamed_file = request.command == "browser.open_file";
        let hook_delivery = request.command == "hook.deliver";
        let result = if streamed_file {
            let _ = reader
                .get_ref()
                .set_read_timeout(Some(REMOTE_FILE_READ_TIMEOUT));
            handle_browser_open_file(&state, request, &mut reader)
        } else {
            handle_request_with_peer(&state, request, same_user_peer)
        };

        if write_command_response(&mut stream, result, hook_delivery).is_err() || streamed_file {
            return;
        }
    }
}

#[derive(Debug, Deserialize)]
struct HerdrRpcRequest {
    #[serde(default)]
    id: Option<Value>,
    method: String,
    #[serde(default)]
    params: Value,
}

fn write_herdr_rpc_response(
    stream: &mut UnixStream,
    id: Option<Value>,
    result: Result<Value, String>,
) -> std::io::Result<()> {
    let Some(id) = id else {
        return Ok(());
    };
    let response = match result {
        Ok(value) => json!({ "id": id, "result": value }),
        Err(message) => json!({ "id": id, "error": { "code": -32000, "message": message } }),
    };
    let encoded = serde_json::to_string(&response)
        .unwrap_or_else(|_| r#"{"error":{"code":-32000,"message":"encode error"}}"#.to_string());
    stream.write_all(encoded.as_bytes())?;
    stream.write_all(b"\n")?;
    stream.flush()
}

/// Handles `fx`'s built-in Herdr lifecycle JSON-RPC reports over qmux's control
/// socket. Authenticates exclusively with the dedicated least-privilege per-pane
/// `herdr_token` (passed via `HERDR_PANE_ID`), never accepting `QMUX_TOKEN`,
/// `QMUX_USER_TOKEN`, or remote pane tokens, and never echoes the token back into
/// emitted events or error messages.
fn handle_herdr_rpc(state: &AppState, method: &str, params: Value) -> Result<Value, String> {
    let token_key = if method == "agent.rename" {
        "target"
    } else {
        "pane_id"
    };
    let token = params
        .get(token_key)
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "missing herdr pane credential".to_string())?;
    let authed_pane = state
        .pane_for_herdr_token(token)
        .ok_or_else(|| "invalid herdr pane credential".to_string())?;

    if matches!(method, "pane.rename" | "agent.rename") {
        // qmux owns pane and agent labels via OSC 0/2 and first-message titles.
        return Ok(json!({ "ok": true }));
    }

    let source = params.get("source").and_then(Value::as_str).unwrap_or("");
    if source != "custom:fx" {
        return Err("unsupported herdr source".to_string());
    }
    if matches!(method, "pane.report_agent" | "pane.report_agent_session")
        && params.get("agent").and_then(Value::as_str) != Some("fx")
    {
        return Err("unsupported herdr agent".to_string());
    }

    let Some(agent) = state.agent_by_pane(&authed_pane)? else {
        return Ok(json!({ "ok": true }));
    };
    if agent.adapter != "fx" {
        return Err("pane is not running an fx agent".to_string());
    }

    let (event, clean_payload) = match method {
        "pane.report_agent_session" => {
            let session_id = params
                .get("agent_session_id")
                .and_then(Value::as_str)
                .and_then(crate::adapters::fx::valid_fx_session_id)
                .ok_or_else(|| "invalid or missing agent_session_id".to_string())?;
            ("SessionStart", json!({ "session_id": session_id }))
        }
        "pane.report_agent" => {
            let reported_state = params
                .get("state")
                .and_then(Value::as_str)
                .map(str::trim)
                .map(str::to_ascii_lowercase)
                .filter(|s| matches!(s.as_str(), "working" | "blocked" | "idle"))
                .ok_or_else(|| "invalid or missing herdr state".to_string())?;
            let custom_status = params
                .get("custom_status")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 64);
            let mut body = serde_json::Map::new();
            body.insert("state".to_string(), Value::String(reported_state));
            if let Some(status) = custom_status {
                body.insert(
                    "custom_status".to_string(),
                    Value::String(status.to_string()),
                );
            }
            ("HerdrState", Value::Object(body))
        }
        "pane.clear_agent_authority" => ("SessionEnd", json!({})),
        _ => return Err("unsupported herdr method".to_string()),
    };

    let notification = AdapterNotification {
        adapter_id: Some("fx".to_string()),
        event: event.to_string(),
        pane_id: Some(authed_pane),
        agent_id: Some(agent.id.clone()),
        payload: clean_payload,
    };
    let outcome = ingest_adapter_notification(state, notification)?;
    for event in outcome.into_events() {
        state.emit(event);
    }
    if let Err(err) = crate::turn_queue::release_ready_fork_barrier_for_child(state, &agent.id) {
        eprintln!(
            "qmux: failed to release fork barrier after fx herdr report from agent {}: {err}",
            agent.id
        );
    }
    Ok(json!({ "ok": true }))
}

#[cfg(test)]
fn handle_line(state: &AppState, line: &str) -> Result<Value, String> {
    handle_line_with_peer(state, line, false)
}

#[cfg(test)]
fn handle_line_with_peer(
    state: &AppState,
    line: &str,
    same_user_peer: bool,
) -> Result<Value, String> {
    let request: ControlRequest =
        serde_json::from_str(line).map_err(|err| format!("invalid control request: {err}"))?;
    handle_request_with_peer(state, request, same_user_peer)
}

fn pane_credential(state: &AppState, token: &str) -> Result<(String, ControlCredential), String> {
    if let Some(pane) = state.pane_for_token(token) {
        Ok((pane, ControlCredential::LocalPane))
    } else if let Some(pane) = state.pane_for_remote_token(token) {
        Ok((pane, ControlCredential::RemotePane))
    } else if let Some(pane) = state.pane_for_user_token(token) {
        Ok((pane, ControlCredential::InteractiveUser))
    } else {
        Err("invalid QMUX_TOKEN".to_string())
    }
}

fn handle_request_with_peer(
    state: &AppState,
    request: ControlRequest,
    same_user_peer: bool,
) -> Result<Value, String> {
    // `qmux send` is intentionally usable outside qmux panes. An empty token is
    // accepted for this one non-mutating command only when the kernel says the
    // Unix-socket peer has our uid. The socket and its parent are also 0600/0700,
    // but checking the peer prevents a permissive-filesystem regression from
    // silently widening this exception. A non-empty invalid token never falls
    // through to peer auth: callers cannot probe with a guessed pane credential.
    if request.command == "notification.send" && request.token.is_empty() {
        if !same_user_peer {
            return Err("external notifications require a same-user local peer".to_string());
        }
        let payload = serde_json::from_value::<crate::user_notifications::SendNotificationRequest>(
            request.payload,
        )
        .map_err(|err| format!("invalid notification.send payload: {err}"))?;
        return crate::user_notifications::dispatch(state, None, payload);
    }
    // Local panes, SSH-forwarded panes, and interactive users have separate token
    // namespaces. In particular, a remote process never receives a local pane or
    // user credential: after pane scope is resolved below, the remote namespace is
    // also checked against an explicit role-sensitive command allowlist.
    let (authed_pane, credential) = pane_credential(state, &request.token)?;
    let user_credential = credential == ControlCredential::InteractiveUser;

    if user_credential && request.command != "cli.call" {
        return Err("QMUX_USER_TOKEN is valid only for public CLI operations".to_string());
    }
    if credential == ControlCredential::RemotePane {
        ensure_remote_command_allowed(state, &authed_pane, &request.command)?;
        // Never do SSH provisioning in this two-second supervisor RPC. A
        // stale wrapper must retry before any agent is bound to its pane.
        if matches!(
            request.command.as_str(),
            "agent.prepare_shell_launch" | "claude.prepare_shell_launch"
        ) && request.payload["hookDeliveryVersion"] != qmux_cli::HOOK_DELIVERY_VERSION
        {
            return Err("Remote qmux-cli is outdated. Retry after the managed update or update your custom CLI.".into());
        }
    }

    match request.command.as_str() {
        "ping" => Ok(json!({ "status": "ok" })),
        "notification.send" => {
            let payload = serde_json::from_value::<
                crate::user_notifications::SendNotificationRequest,
            >(request.payload)
            .map_err(|err| format!("invalid notification.send payload: {err}"))?;
            crate::user_notifications::dispatch(state, Some(&authed_pane), payload)
        }
        "cli.call" => {
            if state.startup_restoring() {
                return Err("qmux is restoring its session; try again shortly".to_string());
            }
            let payload = serde_json::from_value::<PublicControlRequest>(request.payload)
                .map_err(|err| format!("invalid cli.call payload: {err}"))?;
            Ok(crate::control::handle_call(
                state,
                &authed_pane,
                user_credential,
                &payload.operation,
                payload.arguments,
            ))
        }
        "pane.write" => {
            let options = serde_json::from_value::<PaneWriteOptions>(request.payload)
                .map_err(|err| format!("invalid pane.write payload: {err}"))?;
            ensure_pane_scope(&authed_pane, &options.pane_id)?;
            write_pane(state, options)?;
            Ok(json!({ "written": true }))
        }
        "pane.set_cwd" => {
            #[derive(Debug, Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct SetCwdPayload {
                cwd: String,
            }
            let payload = serde_json::from_value::<SetCwdPayload>(request.payload)
                .map_err(|err| format!("invalid pane.set_cwd payload: {err}"))?;
            // Bind the cwd update to the authenticated pane regardless of any claimed
            // paneId, mirroring hook.notify's scoping.
            state.update_pane_cwd(&authed_pane, payload.cwd)?;
            Ok(json!({ "updated": true }))
        }
        "pane.set_workspace" => {
            #[derive(Debug, Deserialize)]
            #[serde(rename_all = "camelCase", deny_unknown_fields)]
            struct SetWorkspacePayload {
                #[allow(dead_code)]
                #[serde(default)]
                pane_id: Option<String>,
                cwd: String,
                active_workspace: WorkspaceObservation,
            }
            let payload = serde_json::from_value::<SetWorkspacePayload>(request.payload)
                .map_err(|err| format!("invalid pane.set_workspace payload: {err}"))?;
            let workspace = crate::workspace::ActiveWorkspace {
                cwd: payload.active_workspace.cwd,
                git_root: payload.active_workspace.git_root,
                branch: payload.active_workspace.branch,
                kind: match payload.active_workspace.kind {
                    WorkspaceObservationKind::Directory => {
                        crate::workspace::ActiveWorkspaceKind::Directory
                    }
                    WorkspaceObservationKind::GitCheckout => {
                        crate::workspace::ActiveWorkspaceKind::GitCheckout
                    }
                    WorkspaceObservationKind::MainCheckout => {
                        crate::workspace::ActiveWorkspaceKind::MainCheckout
                    }
                    WorkspaceObservationKind::LinkedWorktree => {
                        crate::workspace::ActiveWorkspaceKind::LinkedWorktree
                    }
                },
                source: crate::workspace::ActiveWorkspaceSource::Qmux,
                managed_by_qmux: false,
            };
            // Bind the workspace update to the authenticated pane regardless of any claimed
            // paneId, mirroring pane.set_cwd and hook.notify.
            state.update_pane_workspace(&authed_pane, payload.cwd, workspace)?;
            Ok(json!({ "updated": true }))
        }
        "pane.restore_exec_failed" => {
            let pid = request
                .payload
                .get("pid")
                .and_then(Value::as_u64)
                .and_then(|pid| u32::try_from(pid).ok())
                .ok_or("invalid restore owner")?;
            let retired = state
                .program_resume()
                .fail_pending(state, &authed_pane, pid);
            if retired {
                state.emit(crate::events::QmuxEvent::new(
                    "pane.recovery_skipped",
                    Some(authed_pane),
                    None,
                    json!({"reason":"exec_failed"}),
                ));
            }
            Ok(json!({"retired":retired}))
        }
        "pane.claim_restore" => {
            crate::recovery::claim_restore(state, &authed_pane, request.payload)
        }
        "agent.prepare_shell_launch" => {
            let launch = serde_json::from_value::<PrepareShellAgentLaunchRequest>(request.payload)
                .map_err(|err| format!("invalid agent.prepare_shell_launch payload: {err}"))?;
            ensure_pane_scope(&authed_pane, &launch.pane_id)?;
            validate_control_launch_workspace(state, &authed_pane)?;
            let prepared = agent_prepare_shell_launch(state, launch)?;
            if credential == ControlCredential::RemotePane && prepared.supervised {
                state.refresh_shell_hook_version(&authed_pane)?;
            }
            serde_json::to_value(prepared)
                .map_err(|err| format!("failed to encode prepared agent launch: {err}"))
        }
        "agent.startup_retry" => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct StartupRetryPayload {
                job_id: String,
                arm: bool,
            }
            let payload = serde_json::from_value::<StartupRetryPayload>(request.payload)
                .map_err(|err| format!("invalid startup retry payload: {err}"))?;
            let routing_failure =
                state.codex_startup_retry(&authed_pane, &payload.job_id, payload.arm)?;
            Ok(json!({ "routingFailure": routing_failure }))
        }
        "agent.detach_pane" => {
            // A shell-launched agent's process has exited while its host shell — and so
            // this pane — lives on. Detach the agent bound to the authenticated pane so
            // the tab reverts to a plain shell instead of lingering with a stale agent
            // status. Scoped to the authed pane like pane.set_cwd; any claimed paneId is
            // advisory, so the wrapper can only ever detach its own pane's agent.
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct DetachShellAgentPayload {
                job_id: Option<String>,
                agent_id: Option<String>,
            }
            let payload = serde_json::from_value::<DetachShellAgentPayload>(request.payload)
                .map_err(|err| format!("invalid agent detach payload: {err}"))?;
            let detached = match (payload.job_id.as_deref(), payload.agent_id.as_deref()) {
                (Some(job_id), Some(agent_id)) => {
                    let Some(info) = state.unregister_shell_agent_job(
                        job_id,
                        Some(agent_id),
                        Some(&authed_pane),
                    ) else {
                        return Ok(json!({ "detached": false }));
                    };
                    crate::shell_jobs::emit_job_removed(state, &info);
                    crate::workspace::detach_pane_agent_if_matches(state, &authed_pane, agent_id)?
                }
                // Compatibility for a shell wrapper launched by an older qmux build.
                _ => crate::workspace::detach_pane_agent(state, &authed_pane)?,
            };
            // The exited agent may have left its TUI's terminal modes active in
            // the surviving shell's surface (kitty keyboard flags, mouse/focus
            // reporting, the alternate screen) — this detach is the only moment
            // the host learns the foreground program is gone, so clear them
            // here. Best-effort: the detach itself already succeeded.
            if detached.is_some()
                && let Err(err) = crate::pty::reset_pane_terminal_modes(state, &authed_pane)
            {
                eprintln!("qmux: failed to reset terminal modes for pane {authed_pane}: {err}");
            }
            Ok(json!({ "detached": detached.is_some() }))
        }
        "claude.prepare_shell_launch" => {
            let launch = serde_json::from_value::<PrepareShellClaudeLaunchRequest>(request.payload)
                .map_err(|err| format!("invalid claude.prepare_shell_launch payload: {err}"))?;
            ensure_pane_scope(&authed_pane, &launch.pane_id)?;
            validate_control_launch_workspace(state, &authed_pane)?;
            let prepared = agent_prepare_shell_launch(
                state,
                PrepareShellAgentLaunchRequest {
                    adapter_id: "claude".to_string(),
                    pane_id: launch.pane_id,
                    cwd: launch.cwd,
                    args: launch.args,
                    shell_job_id: None,
                    supervisor_pid: None,
                    prepared_agent_id: None,
                },
            )?;
            let settings_path = prepared
                .args
                .windows(2)
                .find_map(|args| (args[0] == "--settings").then(|| args[1].clone()))
                .ok_or_else(|| "prepared Claude launch did not include --settings".to_string())?;
            Ok(json!({
                "claudeBinary": prepared.binary,
                "cwd": prepared.cwd,
                "settingsPath": settings_path,
                "envs": prepared.envs,
            }))
        }
        "hook.delivery-lease" => {
            if credential != ControlCredential::RemotePane {
                return Err("hook delivery leases require a remote pane credential".into());
            }
            crate::remote_hook_delivery::lease(state, &authed_pane)
        }
        "hook.deliver" => {
            if credential != ControlCredential::RemotePane {
                return Err("hook.deliver requires a remote pane credential".into());
            }
            crate::remote_hook_delivery::deliver(state, &authed_pane, request.payload, |payload| {
                handle_request_with_peer(
                    state,
                    ControlRequest {
                        token: request.token,
                        command: "hook.notify".into(),
                        payload,
                    },
                    same_user_peer,
                )
            })
        }
        "hook.notify" => {
            let mut notification = serde_json::from_value::<AdapterNotification>(request.payload)
                .map_err(|err| format!("invalid hook.notify payload: {err}"))?;
            // Bind the notification to the authenticated pane regardless of what the
            // caller claims, so hook status can only be reported for its own pane.
            notification.pane_id = Some(authed_pane.clone());

            if matches!(notification.event.as_str(), "SessionStart" | "sessionStart")
                && state.agent_by_pane(&authed_pane)?.is_none()
            {
                let adapter_id =
                    notification_adapter_hint(state, &notification)?.ok_or_else(|| {
                        "SessionStart cannot recover a missing agent without an adapter id"
                            .to_string()
                    })?;
                let pane = state
                    .list_panes()?
                    .into_iter()
                    .find(|pane| pane.id == authed_pane)
                    .ok_or_else(|| format!("pane {authed_pane} was not found"))?;
                validate_recovered_adapter_for_pane(state, &pane, &adapter_id)?;
                let recovered = recover_shell_agent_from_session_start(
                    state,
                    &pane,
                    &adapter_id,
                    notification.agent_id.as_deref(),
                )?;
                notification.agent_id = Some(recovered.id);
            }

            if let Some(agent_id) = notification.agent_id.as_deref() {
                if state.agent(agent_id)?.is_some() {
                    ensure_agent_scope(state, &authed_pane, agent_id)?;
                } else if let Some(bound) = state.agent_by_pane(&authed_pane)? {
                    // A recovered record may have a new qmux id while the already
                    // running process keeps reporting the stale/missing prepared id.
                    // The pane token is the authority boundary, so route that unknown
                    // id to the agent now bound to the same authenticated pane.
                    notification.agent_id = Some(bound.id);
                } else {
                    return Err(format!("agent {agent_id} was not found"));
                }
            }
            // Older hook shims may omit agentId and rely on their authenticated pane.
            // Resolve the same fallback the adapter uses so those notifications can
            // still complete a queued fork barrier.
            let notified_agent_id = match notification.agent_id.clone() {
                Some(agent_id) => Some(agent_id),
                None => state.agent_by_pane(&authed_pane)?.map(|agent| agent.id),
            };
            let transcript_metadata = notification.payload.clone();
            let outcome = ingest_adapter_notification(state, notification)?;
            crate::remote_transcript::observe(state, &authed_pane, &transcript_metadata);
            for event in outcome.into_events() {
                state.emit(event);
            }
            // Adapter ingestion records session identity and UserPromptSubmit activity
            // before returning. Re-check every hook so either arrival order (identity
            // first or prompt first) can release a queued-fork barrier without a lost
            // wakeup. A resume failure must not make the agent's best-effort hook call
            // fail; surface it through the queue event/log path instead.
            if let Some(agent_id) = notified_agent_id
                && let Err(err) =
                    crate::turn_queue::release_ready_fork_barrier_for_child(state, &agent_id)
            {
                eprintln!(
                    "qmux: failed to release fork barrier after hook from agent {agent_id}: {err}"
                );
            }
            Ok(json!({ "notified": true }))
        }
        "transcript.append" => {
            #[derive(Debug, Deserialize)]
            struct AppendPayload {
                #[serde(default)]
                lines: Vec<String>,
            }
            let payload = serde_json::from_value::<AppendPayload>(request.payload)
                .map_err(|err| format!("invalid transcript.append payload: {err}"))?;

            // The destination is qmux's own record for the agent bound to the
            // authenticated pane; this request cannot name a path. SSH-forwarded
            // credentials are rejected before reaching this arm, so only a local
            // pane process can append to its validated local transcript binding.
            let agent = state
                .agent_by_pane(&authed_pane)?
                .ok_or_else(|| format!("no agent is bound to pane {authed_pane}"))?;
            let path = agent
                .transcript_path
                .clone()
                .ok_or_else(|| format!("agent {} has no transcript to append to", agent.id))?;
            let appended =
                crate::transcript::append_transcript_lines(Path::new(&path), &payload.lines)?;

            // The tail may not be running yet on a recovered pane, and starting
            // it is what turns these lines into turns. It is idempotent, but it
            // also rebuilds the adapter registry to validate, so only pay for
            // that when a line actually landed.
            if appended > 0 {
                crate::transcript::start_transcript_tail(
                    state.clone(),
                    agent.id.clone(),
                    path,
                    agent.adapter.clone(),
                );
            }
            Ok(json!({ "appended": appended }))
        }
        "agent.fork" => {
            #[derive(Debug, Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct ForkPayload {
                #[serde(default)]
                use_worktree: bool,
                #[serde(default)]
                prompt: Option<String>,
            }
            let payload = serde_json::from_value::<ForkPayload>(request.payload)
                .map_err(|err| format!("invalid agent.fork payload: {err}"))?;
            validate_control_launch_workspace(state, &authed_pane)?;
            // The one spawn the control plane allows: it forks ONLY the authenticated
            // pane's own session (the source is resolved from the token, not the
            // payload), so a token can never spawn off another pane's session. This is
            // the same authority the user already has acting in their own terminal.
            // Always forks at the session head: anchoring at a message is a UI
            // action, and the payload carries no anchor to honour. Keeping it
            // that way means the control plane cannot ask for a synthesized
            // transcript, so this path never writes into an agent's own state
            // directory.
            let pane = agent_fork(
                state,
                &authed_pane,
                payload.use_worktree,
                payload.prompt,
                None,
                None,
            )?;
            serde_json::to_value(pane).map_err(|err| format!("failed to encode forked pane: {err}"))
        }
        "mcp.call" => {
            #[derive(Debug, Deserialize)]
            struct McpCallPayload {
                name: String,
                #[serde(default)]
                arguments: Value,
            }
            let payload = serde_json::from_value::<McpCallPayload>(request.payload)
                .map_err(|err| format!("invalid mcp.call payload: {err}"))?;
            crate::mcp::handle_call(state, &authed_pane, &payload.name, payload.arguments)
        }
        "browser.open" => {
            #[derive(Debug, Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct BrowserOpen {
                target: String,
                #[serde(default)]
                cwd: Option<String>,
                #[serde(default)]
                bundle_root: Option<String>,
            }
            let payload = serde_json::from_value::<BrowserOpen>(request.payload)
                .map_err(|err| format!("invalid browser.open payload: {err}"))?;
            let resolved = resolve_browser_target_with_bundle(
                state,
                &authed_pane,
                payload.target.trim(),
                payload.cwd.as_deref(),
                payload.bundle_root.as_deref(),
            )
            .map_err(|err| err.message(payload.target.trim()))?;
            state.emit(QmuxEvent::new(
                "browser.open",
                Some(authed_pane.clone()),
                None,
                json!({ "url": resolved.url, "sandbox": resolved.sandbox }),
            ));
            // Panes with an attached agent also collect the target into the
            // workspace artifact tray. This deliberately covers both callers a
            // pane token can represent: the agent itself, and the user typing
            // `qmux open` while that agent is backgrounded — the PTY offers no
            // way to tell them apart, and both belong in the tray. Best-effort:
            // a tray failure must not fail the open.
            if state.agent_by_pane(&authed_pane)?.is_some() {
                let path = resolved
                    .path
                    .as_ref()
                    .map(|path| path.to_string_lossy().into_owned());
                let url = path.is_none().then(|| resolved.url.clone());
                if let Err(err) = state.record_artifact(&authed_pane, path, url) {
                    eprintln!("failed to record artifact for pane {authed_pane}: {err}");
                }
            }
            Ok(json!({ "url": resolved.url, "sandbox": resolved.sandbox }))
        }
        "browser.open_file" => {
            Err("browser.open_file requires a streamed request body".to_string())
        }
        // Other agent spawning and turn queueing are management operations that belong
        // to the trusted GUI (Tauri commands), not to processes holding a pane token.
        other => Err(format!("unknown control command '{other}'")),
    }
}

fn handle_browser_open_file<R: Read>(
    state: &AppState,
    request: ControlRequest,
    reader: &mut R,
) -> Result<Value, String> {
    let (authed_pane, credential) = pane_credential(state, &request.token)?;
    if credential != ControlCredential::RemotePane {
        return Err("browser.open_file requires a remote pane credential".to_string());
    }
    ensure_remote_command_allowed(state, &authed_pane, &request.command)?;
    let header = serde_json::from_value::<BrowserOpenFileHeader>(request.payload)
        .map_err(|err| format!("invalid browser.open_file payload: {err}"))?;
    crate::remote_files::validate_name(&header.name)?;
    if state.file_server_port().is_none() {
        return Err("The file server is not running".into());
    }
    let upload_id = state.next_id("remote-file");
    let path = crate::remote_files::stage(
        &state.config().workspace_root,
        &upload_id,
        &header.name,
        header.size,
        reader,
    )?;
    let canonical = match state.grant_pane_file_preview(&authed_pane, &path) {
        Ok(path) => path,
        Err(err) => {
            if let Some(parent) = path.parent() {
                let _ = fs::remove_dir_all(parent);
            }
            return Err(err);
        }
    };
    let url = crate::remote_files::preview_url(state, &authed_pane, &canonical)?;
    state.emit(QmuxEvent::new(
        "browser.open",
        Some(authed_pane.clone()),
        None,
        json!({ "url": url, "sandbox": true }),
    ));
    if state.agent_by_pane(&authed_pane)?.is_some()
        && let Err(err) = state.record_artifact(
            &authed_pane,
            Some(canonical.to_string_lossy().into_owned()),
            None,
        )
    {
        eprintln!("failed to record remote artifact for pane {authed_pane}: {err}");
    }
    Ok(json!({ "opened": true, "name": header.name }))
}

fn validate_recovered_adapter_for_pane(
    state: &AppState,
    pane: &crate::state::PaneInfo,
    adapter_id: &str,
) -> Result<(), String> {
    // Validate before creating durable state. A remote SessionStart must not
    // select an adapter that never opted into remote execution: those adapters
    // may interpret hook paths against the local filesystem.
    let registry = state.adapters();
    let adapter = registry.get(adapter_id)?;
    if pane.remote_session.is_some() && !adapter.supports_remote() {
        return Err(format!(
            "the {adapter_id} adapter cannot recover from a remote pane"
        ));
    }
    Ok(())
}

/// Restricts a token that crossed the SSH trust boundary to callbacks that the
/// owning remote pane needs for its current role. Public shell-user authority,
/// raw pane input, and local transcript writes are intentionally absent.
fn ensure_remote_command_allowed(
    state: &AppState,
    pane_id: &str,
    command: &str,
) -> Result<(), String> {
    let has_agent = state.agent_by_pane(pane_id)?.is_some();
    let is_shell = state
        .list_panes()?
        .into_iter()
        .find(|pane| pane.id == pane_id)
        .is_some_and(|pane| matches!(pane.kind, PaneKind::Shell));
    let allowed = match command {
        // Transport health and user-visible completion notifications are valid in
        // either a shell or an agent pane.
        "ping" | "notification.send" => true,
        // Shell integration may report cwd or prepare a supervised agent only
        // while no agent currently owns the pane.
        "pane.set_cwd"
        | "pane.set_workspace"
        | "agent.prepare_shell_launch"
        | "claude.prepare_shell_launch" => is_shell && !has_agent,
        // SessionStart itself is allowed to recover a lost shell-agent binding.
        "hook.notify" | "hook.deliver" | "hook.delivery-lease" => true,
        // A remote shell or agent may stage one bounded preview file. The remaining
        // agent capabilities retain their existing pane/workspace/lineage checks.
        "browser.open_file" => true,
        "agent.startup_retry" => has_agent,
        "agent.detach_pane" | "agent.fork" | "mcp.call" | "browser.open" | "cli.call" => has_agent,
        // In particular: never accept pane.write or transcript.append from an
        // SSH-forwarded credential. The latter writes local files and currently
        // has no remote client producer.
        _ => false,
    };
    allowed
        .then_some(())
        .ok_or_else(|| format!("remote pane credential is not authorized for '{command}'"))
}

#[cfg(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly"
))]
fn peer_is_current_user(stream: &UnixStream) -> bool {
    let mut uid: libc::uid_t = 0;
    let mut gid: libc::gid_t = 0;
    // SAFETY: both pointers are valid for writes and the fd belongs to a live
    // connected UnixStream for the duration of this call.
    let result = unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) };
    result == 0 && uid == unsafe { libc::geteuid() }
}

#[cfg(any(target_os = "linux", target_os = "android"))]
fn peer_is_current_user(stream: &UnixStream) -> bool {
    let mut credentials = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: credentials and length point at initialized writable storage of
    // the exact size requested by SO_PEERCRED.
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            (&mut credentials as *mut libc::ucred).cast(),
            &mut length,
        )
    };
    result == 0
        && length as usize == std::mem::size_of::<libc::ucred>()
        && credentials.uid == unsafe { libc::geteuid() }
}

#[cfg(not(any(
    target_os = "macos",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd",
    target_os = "dragonfly",
    target_os = "linux",
    target_os = "android"
)))]
fn peer_is_current_user(_stream: &UnixStream) -> bool {
    false
}

fn validate_control_launch_workspace(state: &AppState, pane_id: &str) -> Result<(), String> {
    let group_id = state
        .pane_group_id(pane_id)?
        .ok_or_else(|| format!("pane {pane_id} has no workspace"))?;
    validate_launch_workspace(state, Some(&group_id), LaunchOrigin::Terminal)?;
    Ok(())
}

/// A browser-overlay target resolved for one pane. `path` carries the canonical
/// filesystem path for file targets — the artifact tray persists that instead of
/// `url`, whose file-server token goes stale across runs — and is None for
/// loopback http(s) URLs.
#[derive(Debug)]
pub(crate) struct ResolvedBrowserTarget {
    pub url: String,
    pub sandbox: bool,
    pub path: Option<std::path::PathBuf>,
}

/// Resolve a browser-overlay target for `pane_id`: either a loopback http(s)
/// URL (returned as-is, unsandboxed), a path under the pane's file roots, or an
/// HTML file accepted by the visualization-reference policy. Files receive
/// sandboxed token-bearing URLs; workspace HTML gets an exact-file token only.
/// Shared by the control-socket `browser.open` path and the trusted GUI command
/// that opens local file links from transcript markdown.
pub(crate) fn resolve_browser_target(
    state: &AppState,
    authed_pane: &str,
    target: &str,
    cwd: Option<&str>,
) -> Result<ResolvedBrowserTarget, String> {
    resolve_browser_target_with_bundle(state, authed_pane, target, cwd, None)
        .map_err(|err| err.message(target))
}

pub(crate) enum BrowserTargetError {
    OutsidePreviewFolders(PathBuf),
    Other(String),
}

impl From<String> for BrowserTargetError {
    fn from(message: String) -> Self {
        Self::Other(message)
    }
}

impl BrowserTargetError {
    fn message(self, target: &str) -> String {
        match self {
            Self::OutsidePreviewFolders(_) => format!(
                "'{target}' is outside this pane's preview folders; use Reveal or Open with default app"
            ),
            Self::Other(message) => message,
        }
    }
}

pub(crate) fn resolve_browser_target_with_bundle(
    state: &AppState,
    authed_pane: &str,
    target: &str,
    cwd: Option<&str>,
    bundle_root: Option<&str>,
) -> Result<ResolvedBrowserTarget, BrowserTargetError> {
    if target.is_empty() {
        return Err("nothing to open".to_string().into());
    }
    if target.starts_with("http://") || target.starts_with("https://") {
        if bundle_root.is_some() {
            return Err("a bundle root can only be used with a local file"
                .to_string()
                .into());
        }
        let url = canonical_loopback_artifact_url(target).ok_or_else(|| {
            format!(
                "refusing to open '{target}': the browser overlay only loads http(s) URLs on localhost/127.0.0.1"
            )
        })?;
        return Ok(ResolvedBrowserTarget {
            url,
            sandbox: false,
            path: None,
        });
    }

    let requested = {
        let path = std::path::Path::new(target);
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            let base = cwd.ok_or_else(|| {
                "cannot resolve a relative path without a working directory".to_string()
            })?;
            std::path::Path::new(base).join(path)
        }
    };

    let roots = state.pane_file_roots(authed_pane);
    let grants = state.pane_file_preview_grants(authed_pane);
    // Exact grants are independently authorized (including uploaded remote
    // snapshots). Remote panes intentionally have no local directory roots.
    let granted = crate::file_server::resolve_exact_file(&requested, &grants);
    let strict_snapshot = granted.as_ref().is_some_and(|path| {
        crate::remote_files::resolve_staged_file(&state.config().workspace_root, path).is_some()
    });
    let (canonical, visualization_reference) = if let Some(path) = granted {
        (path, false)
    } else if let Some(path) = crate::file_server::resolve_under_roots(&requested, &roots) {
        (path, false)
    } else {
        // Empty roots also identify remote panes: never interpret their
        // paths against the local workspace directory.
        if roots.is_empty() {
            return Err(format!("'{target}' was not found").into());
        }
        let path = crate::file_server::resolve_codex_visualization_reference(
            &state.config().workspace_root,
            &roots,
            &requested,
        )
        .map_err(|_| match std::fs::canonicalize(&requested) {
            Ok(path) => BrowserTargetError::OutsidePreviewFolders(path),
            Err(_) => BrowserTargetError::Other(format!("'{target}' was not found")),
        })?;
        (path, true)
    };
    let port = state
        .file_server_port()
        .ok_or_else(|| "the file server is not running".to_string())?;
    let token = if let Some(root) = bundle_root {
        if strict_snapshot || visualization_reference {
            return Err(
                "snapshot and visualization references cannot grant a bundle directory"
                    .to_string()
                    .into(),
            );
        }
        let root = std::path::Path::new(root);
        let root = if root.is_absolute() {
            root.to_path_buf()
        } else {
            std::path::Path::new(cwd.ok_or_else(|| {
                "cannot resolve a relative bundle root without a working directory".to_string()
            })?)
            .join(root)
        };
        state.bundle_file_preview_token(authed_pane, &canonical, &root)?
    } else if strict_snapshot {
        state.strict_file_preview_token(authed_pane, &canonical)?
    } else if visualization_reference || crate::file_server::is_executable_preview_path(&canonical)
    {
        state.exact_file_preview_token(authed_pane, &canonical)?
    } else {
        state.pane_file_token(authed_pane)?
    };
    Ok(ResolvedBrowserTarget {
        url: crate::file_server::file_url(port, &token, &canonical),
        sandbox: true,
        path: Some(canonical),
    })
}

fn ensure_pane_scope(authed_pane: &str, requested_pane: &str) -> Result<(), String> {
    if authed_pane == requested_pane {
        Ok(())
    } else {
        Err("control token is not authorized for that pane".to_string())
    }
}

fn ensure_agent_scope(state: &AppState, authed_pane: &str, agent_id: &str) -> Result<(), String> {
    let agent = state
        .agent(agent_id)?
        .ok_or_else(|| format!("agent {agent_id} was not found"))?;
    if agent.pane_id.as_deref() == Some(authed_pane) {
        Ok(())
    } else {
        Err("control token is not authorized for that agent".to_string())
    }
}

fn write_response(stream: &mut UnixStream, result: Result<Value, String>) -> std::io::Result<()> {
    write_command_response(stream, result, false)
}

fn write_command_response(
    stream: &mut UnixStream,
    result: Result<Value, String>,
    hook_delivery: bool,
) -> std::io::Result<()> {
    let response = match result {
        // Keep this a negative acknowledgment for old workers: they must
        // retry rather than deleting the event without clearing their snapshot.
        Ok(data) if hook_delivery && data["rejected"] == "invalid_notification" => {
            ControlResponse {
                ok: false,
                data,
                error: Some("hook.invalid_notification".into()),
            }
        }
        Ok(data) => ControlResponse {
            ok: true,
            data,
            error: None,
        },
        Err(error) => ControlResponse {
            ok: false,
            data: Value::Null,
            error: Some(error),
        },
    };
    serde_json::to_writer(&mut *stream, &response)?;
    stream.write_all(b"\n")?;
    stream.flush()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{
        AdapterConfigs, ClaudeAdapterConfig, CodexAdapterConfig, GrokAdapterConfig,
        MuseAdapterConfig, OpencodeAdapterConfig, QmuxConfig,
    };

    use crate::state::{HostPtyBackend, PaneBackend, PaneInfo, PaneRuntime, PaneStatus};
    use crate::workspace::{
        AgentInfo, AgentStatus, GroupInfo, RemoteMultiplexer, RemoteRef, WorkspaceScope,
    };
    use portable_pty::{Child, ChildKiller, ExitStatus, PtySize, native_pty_system};
    use std::io::{self, Read};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc;
    use std::sync::{Arc, Mutex};
    use std::time::{SystemTime, UNIX_EPOCH};

    static COUNTER: AtomicU64 = AtomicU64::new(0);

    fn test_state() -> AppState {
        runtime_state(temp_dir(), PathBuf::from("/tmp/qmux-control-test.sock")).0
    }

    fn runtime_fixture() -> (AppState, PathBuf) {
        let dir = temp_dir();
        let socket_path = dir.join("qmux.sock");
        runtime_state(dir, socket_path)
    }

    fn runtime_state(workspace_root: PathBuf, socket_path: PathBuf) -> (AppState, PathBuf) {
        let state = AppState::new(QmuxConfig {
            remotes: Default::default(),
            workspace_root,
            socket_path: socket_path.clone(),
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
            claude_plugin_dir: std::path::PathBuf::new(),
            opencode_plugin_dir: std::path::PathBuf::new(),
            pi_extension_dir: std::path::PathBuf::new(),
            cursor_plugin_dir: std::path::PathBuf::new(),
        });
        (state, socket_path)
    }

    fn ping_control_socket(path: &Path, token: &str) -> Result<ControlResponse, String> {
        let mut client = UnixStream::connect(path)
            .map_err(|err| format!("connect {}: {err}", path.display()))?;
        client
            .set_read_timeout(Some(Duration::from_secs(2)))
            .map_err(|err| err.to_string())?;
        client
            .set_write_timeout(Some(Duration::from_secs(2)))
            .map_err(|err| err.to_string())?;
        let request = json!({ "token": token, "command": "ping", "payload": Value::Null });
        serde_json::to_writer(&mut client, &request).map_err(|err| err.to_string())?;
        client.write_all(b"\n").map_err(|err| err.to_string())?;
        client.flush().map_err(|err| err.to_string())?;
        let mut response = String::new();
        BufReader::new(client)
            .read_line(&mut response)
            .map_err(|err| err.to_string())?;
        serde_json::from_str::<ControlResponse>(&response).map_err(|err| err.to_string())
    }

    fn wait_for_ping(path: &Path, token: &str, timeout: Duration) -> ControlResponse {
        let started = std::time::Instant::now();
        let mut last = "no attempt".to_string();
        while started.elapsed() < timeout {
            match ping_control_socket(path, token) {
                Ok(response) if response.ok => return response,
                Ok(response) => last = format!("{:?}", response.error),
                Err(err) => last = err,
            }
            thread::sleep(Duration::from_millis(20));
        }
        panic!(
            "control socket did not accept ping at {} within {timeout:?}: {last}",
            path.display()
        );
    }

    fn wait_until(timeout: Duration, mut pred: impl FnMut() -> bool, message: &str) {
        let started = std::time::Instant::now();
        while started.elapsed() < timeout {
            if pred() {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("{message}");
    }

    fn fd_count() -> usize {
        std::fs::read_dir("/dev/fd")
            .map(|entries| entries.count())
            .unwrap_or(0)
    }

    fn temp_dir() -> PathBuf {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|duration| duration.as_nanos())
            .unwrap_or_default();
        let seq = COUNTER.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!("qmux-control-{nanos}-{seq}"));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn agent_bound_to(pane_id: &str) -> AgentInfo {
        AgentInfo {
            id: "agent-1".to_string(),
            group_id: "group-1".to_string(),
            adapter: "claude".to_string(),
            worktree_dir: "/tmp/agent-1".to_string(),
            branch: None,
            active_workspace: None,
            pane_id: Some(pane_id.to_string()),
            orphaned_queue_pane_id: None,
            session_id: None,
            transcript_path: None,
            status: AgentStatus::Running,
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
            created_at: 0,
        }
    }

    #[derive(Debug)]
    struct FakeChild;

    impl ChildKiller for FakeChild {
        fn kill(&mut self) -> io::Result<()> {
            Ok(())
        }

        fn clone_killer(&self) -> Box<dyn ChildKiller + Send + Sync> {
            Box::new(FakeChild)
        }
    }

    impl Child for FakeChild {
        fn try_wait(&mut self) -> io::Result<Option<ExitStatus>> {
            Ok(None)
        }

        fn wait(&mut self) -> io::Result<ExitStatus> {
            Ok(ExitStatus::with_exit_code(0))
        }

        fn process_id(&self) -> Option<u32> {
            None
        }
    }

    fn insert_remote_shell(state: &AppState, pane_id: &str) {
        state
            .update_group(GroupInfo {
                id: "group-1".to_string(),
                name: "Remote".to_string(),
                name_override: None,
                dir: "/srv/project".to_string(),
                managed_dir: state
                    .config()
                    .workspace_root
                    .join("group-1")
                    .to_string_lossy()
                    .into_owned(),
                base_repo: None,
                base_ref: None,
                parent_id: None,
                created_at: 0,
                collapsed: false,
                scope: WorkspaceScope::Terminal,
                imported_research_archive_id: None,
                remote: Some(RemoteRef {
                    id: "remote-1".to_string(),
                    label: "Remote".to_string(),
                    host: "example.test".to_string(),
                    multiplexer: RemoteMultiplexer::Tmux,
                    qmux_cli: None,
                    workspace_root: None,
                }),
                agents: Vec::new(),
            })
            .unwrap();
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        drop(pair.slave);
        state
            .insert_pane(PaneRuntime {
                info: PaneInfo {
                    id: pane_id.to_string(),
                    title: "Remote shell".to_string(),
                    last_osc_title: None,
                    kind: PaneKind::Shell,
                    agent_id: None,
                    group_id: "group-1".to_string(),
                    cwd: "/srv/project".to_string(),
                    active_workspace: None,
                    remote_session: Some(
                        crate::state::RemoteSessionIdentity::new("remote-1", pane_id).unwrap(),
                    ),
                    remote_connection: Some(crate::state::RemoteConnectionInfo::default()),
                    remote_client: None,
                    cols: 80,
                    rows: 24,
                    status: PaneStatus::Running,
                    last_active_at: 0,
                    recovered: false,
                    depth: 0,
                },
                backend: PaneBackend::HostPty(HostPtyBackend {
                    child: Arc::new(Mutex::new(Box::new(FakeChild))),
                    master: Arc::new(Mutex::new(pair.master)),
                    writer: Arc::new(Mutex::new(Box::new(io::sink()))),
                    backlog: Default::default(),
                    native_surface: false,
                }),
                cwd_observation_seq: 0,
            })
            .unwrap();
    }

    fn request_line(token: &str, command: &str, payload: Value) -> String {
        json!({ "token": token, "command": command, "payload": payload }).to_string()
    }

    #[test]
    fn browser_target_accepts_complete_loopback_urls_and_rejects_fragments() {
        assert_eq!(
            canonical_loopback_artifact_url("http://localhost:3000/app").as_deref(),
            Some("http://localhost:3000/app")
        );
        assert!(canonical_loopback_artifact_url("http://127.0.0.1:8080").is_some());
        assert!(canonical_loopback_artifact_url("http://[::1]:3000/").is_some());

        for invalid in [
            "http://example.com/",
            "http://127.0.0.1.evil.com/",
            "http://127.0.0.1@evil.com/",
            "http://evil.com\\@127.0.0.1/",
            "http://l",
            "http://lo",
            "http://localhos",
            "http://127.0.0",
            "http://localhost:5555|",
            "http://localhost:5556|localhost:5555|",
            "http://localhost:5557/\\",
        ] {
            assert!(
                canonical_loopback_artifact_url(invalid).is_none(),
                "accepted malformed loopback URL: {invalid}"
            );
        }
    }

    #[test]
    fn browser_target_rejects_absolute_paths_outside_the_pane_roots() {
        let state = test_state();
        // No pane has been inserted, so roots are empty and any absolute path
        // is refused rather than minting a token URL that would 403 later.
        let err = resolve_browser_target(
            &state,
            "missing-pane",
            "/Users/raymond/Code/multitool/dev/menubar-design-variants.html",
            None,
        )
        .unwrap_err();
        assert_eq!(
            err,
            "'/Users/raymond/Code/multitool/dev/menubar-design-variants.html' was not found"
        );
    }

    #[test]
    fn browser_target_distinguishes_outside_preview_folders_from_missing_files() {
        let state = test_state();
        let pane_dir = state.config().workspace_root.join("project");
        fs::create_dir_all(&pane_dir).unwrap();
        state
            .update_group(GroupInfo {
                id: "group-local".to_string(),
                name: "Local".to_string(),
                name_override: None,
                dir: pane_dir.to_string_lossy().into_owned(),
                managed_dir: pane_dir.to_string_lossy().into_owned(),
                base_repo: None,
                base_ref: None,
                parent_id: None,
                created_at: 0,
                collapsed: false,
                scope: WorkspaceScope::Terminal,
                imported_research_archive_id: None,
                remote: None,
                agents: Vec::new(),
            })
            .unwrap();
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .unwrap();
        drop(pair.slave);
        state
            .insert_pane(PaneRuntime {
                info: PaneInfo {
                    id: "pane-local".to_string(),
                    title: "Local shell".to_string(),
                    last_osc_title: None,
                    kind: PaneKind::Shell,
                    agent_id: None,
                    group_id: "group-local".to_string(),
                    cwd: pane_dir.to_string_lossy().into_owned(),
                    active_workspace: None,
                    remote_session: None,
                    remote_connection: None,
                    remote_client: None,
                    cols: 80,
                    rows: 24,
                    status: PaneStatus::Running,
                    last_active_at: 0,
                    recovered: false,
                    depth: 0,
                },
                backend: PaneBackend::HostPty(HostPtyBackend {
                    child: Arc::new(Mutex::new(Box::new(FakeChild))),
                    master: Arc::new(Mutex::new(pair.master)),
                    writer: Arc::new(Mutex::new(Box::new(io::sink()))),
                    backlog: Default::default(),
                    native_surface: false,
                }),
                cwd_observation_seq: 0,
            })
            .unwrap();

        let existing_outside = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
        let link = crate::resolve_local_link_target(
            &state,
            "pane-local",
            existing_outside.to_str().unwrap(),
            None,
        )
        .unwrap();
        assert!(
            matches!(link, crate::LocalLinkTarget::OutsidePreviewFolders(path)
            if path == existing_outside.canonicalize().unwrap())
        );

        let existing_err = resolve_browser_target(
            &state,
            "pane-local",
            existing_outside.to_str().unwrap(),
            None,
        )
        .unwrap_err();
        assert_eq!(
            existing_err,
            format!(
                "'{}' is outside this pane's preview folders; use Reveal or Open with default app",
                existing_outside.display()
            )
        );

        let missing_outside =
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("definitely-missing-qmux-artifact.md");
        let missing_err = resolve_browser_target(
            &state,
            "pane-local",
            missing_outside.to_str().unwrap(),
            None,
        )
        .unwrap_err();
        assert_eq!(
            missing_err,
            format!("'{}' was not found", missing_outside.display())
        );

        let _ = fs::remove_dir_all(&state.config().workspace_root);
    }

    #[test]
    fn browser_target_rejects_relative_paths_without_a_cwd() {
        let state = test_state();
        let err = resolve_browser_target(&state, "pane-1", "report.html", None).unwrap_err();
        assert!(err.contains("working directory"), "unexpected error: {err}");
    }

    #[test]
    fn handle_line_rejects_an_unknown_token() {
        let state = test_state();
        let err = handle_line(&state, &request_line("nope", "ping", Value::Null)).unwrap_err();
        assert!(
            err.contains("invalid QMUX_TOKEN"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn handle_line_accepts_ping_from_a_valid_token() {
        let state = test_state();
        let token = state.pane_token("pane-1").unwrap();
        let data = handle_line(&state, &request_line(&token, "ping", Value::Null)).unwrap();
        assert_eq!(data, json!({ "status": "ok" }));
    }

    #[test]
    fn remote_token_allows_health_but_rejects_local_write_surfaces() {
        let state = test_state();
        let token = state.pane_remote_token("pane-1").unwrap();

        let data = handle_line(&state, &request_line(&token, "ping", Value::Null)).unwrap();
        assert_eq!(data, json!({ "status": "ok" }));

        for (command, payload) in [
            (
                "pane.write",
                json!({ "paneId": "pane-1", "data": "x", "paste": false, "submit": false }),
            ),
            ("transcript.append", json!({ "lines": ["{}"] })),
            (
                "cli.call",
                json!({ "operation": "pane.list", "arguments": {} }),
            ),
        ] {
            let err = handle_line(&state, &request_line(&token, command, payload)).unwrap_err();
            assert!(
                err.contains("remote pane credential is not authorized"),
                "unexpected {command} error: {err}"
            );
        }
    }

    #[test]
    fn remote_agent_token_retains_explicit_agent_capabilities() {
        let state = test_state();
        state.insert_agent(agent_bound_to("pane-2")).unwrap();
        let token = state.pane_remote_token("pane-2").unwrap();

        let value = handle_line(
            &state,
            &request_line(
                &token,
                "mcp.call",
                json!({ "name": "whoami", "arguments": {} }),
            ),
        )
        .unwrap();
        assert_eq!(value["agent"]["id"], "agent-1");
    }

    #[test]
    fn remote_agent_cannot_append_to_even_a_previously_bound_local_path() {
        let state = test_state();
        let target = temp_dir().join("remote-forged.jsonl");
        let mut agent = agent_bound_to("pane-2");
        agent.transcript_path = Some(target.display().to_string());
        state.insert_agent(agent).unwrap();
        let token = state.pane_remote_token("pane-2").unwrap();

        let err = handle_line(
            &state,
            &request_line(
                &token,
                "transcript.append",
                json!({ "lines": ["{\"type\":\"attacker\"}"] }),
            ),
        )
        .unwrap_err();
        assert!(err.contains("remote pane credential is not authorized"));
        assert!(!target.exists());
    }

    #[test]
    fn remote_session_recovery_rejects_adapters_without_remote_support() {
        let state = test_state();
        let mut pane = crate::state::PaneInfo {
            id: "pane-1".to_string(),
            title: "Remote shell".to_string(),
            last_osc_title: None,
            kind: PaneKind::Shell,
            agent_id: None,
            group_id: "group-1".to_string(),
            cwd: "/srv/project".to_string(),
            active_workspace: None,
            remote_session: Some(
                crate::state::RemoteSessionIdentity::new("remote-1", "pane-1").unwrap(),
            ),
            remote_connection: Some(crate::state::RemoteConnectionInfo::default()),
            cols: 80,
            rows: 24,
            status: crate::state::PaneStatus::Running,
            last_active_at: 0,
            recovered: false,
            remote_client: None,
            depth: 0,
        };

        validate_recovered_adapter_for_pane(&state, &pane, "claude").unwrap();
        let err = validate_recovered_adapter_for_pane(&state, &pane, "grok").unwrap_err();
        assert!(err.contains("cannot recover from a remote pane"));

        pane.remote_session = None;
        validate_recovered_adapter_for_pane(&state, &pane, "grok").unwrap();
    }

    #[test]
    fn remote_shell_rejects_old_hook_commands_before_binding_an_agent() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        let token = state.pane_remote_token("pane-1").unwrap();
        let line = request_line(
            &token,
            "agent.prepare_shell_launch",
            json!({
                "paneId": "pane-1", "adapterId": "claude", "cwd": "/tmp"
            }),
        );
        assert!(
            handle_line_with_peer(&state, &line, true)
                .unwrap_err()
                .contains("outdated")
        );
        assert!(state.agent_by_pane("pane-1").unwrap().is_none());
    }

    #[test]
    fn external_notification_is_the_only_same_user_tokenless_command() {
        let state = test_state();
        let notification = request_line(
            "",
            "notification.send",
            json!({
                "body": "Build finished",
                "mode": "overlay",
                "tone": "success",
                "timeoutMs": 5000,
            }),
        );
        let data = handle_line_with_peer(&state, &notification, true).unwrap();
        assert_eq!(data["accepted"], true);
        assert_eq!(data["delivery"], "overlay");

        let err = handle_line_with_peer(&state, &request_line("", "ping", Value::Null), true)
            .unwrap_err();
        assert!(err.contains("invalid QMUX_TOKEN"));

        let err = handle_line_with_peer(&state, &notification, false).unwrap_err();
        assert!(err.contains("same-user local peer"));
    }

    #[test]
    fn invalid_nonempty_notification_token_does_not_fall_back_to_peer_auth() {
        let state = test_state();
        let err = handle_line_with_peer(
            &state,
            &request_line(
                "guessed-token",
                "notification.send",
                json!({ "body": "hello", "mode": "overlay" }),
            ),
            true,
        )
        .unwrap_err();
        assert!(err.contains("invalid QMUX_TOKEN"));
    }

    #[test]
    fn external_notification_rejects_unrecognized_payload_fields() {
        let state = test_state();
        let err = handle_line_with_peer(
            &state,
            &request_line(
                "",
                "notification.send",
                json!({ "body": "hello", "paneId": "pane-forged" }),
            ),
            true,
        )
        .unwrap_err();
        assert!(err.contains("unknown field"));
    }

    #[test]
    fn connected_unix_socket_reports_the_current_user() {
        let (client, _server) = UnixStream::pair().unwrap();
        assert!(peer_is_current_user(&client));
    }

    #[test]
    fn interactive_user_token_is_confined_to_the_public_cli() {
        let state = test_state();
        let token = state.pane_user_token("pane-1").unwrap();

        let err = handle_line(&state, &request_line(&token, "ping", Value::Null)).unwrap_err();
        assert!(err.contains("valid only for public CLI operations"));

        let data = handle_line(
            &state,
            &request_line(
                &token,
                "cli.call",
                json!({ "operation": "ping", "arguments": {} }),
            ),
        )
        .unwrap();
        // The token reaches the public dispatcher. This synthetic test pane is
        // absent from the model, so context derivation then fails closed.
        assert_eq!(data["ok"], false);
        assert_eq!(data["error"]["code"], "pane_not_found");
    }

    #[test]
    fn pane_write_rejects_a_cross_pane_token() {
        let state = test_state();
        // pane-1's token must not be able to drive pane-2.
        let token = state.pane_token("pane-1").unwrap();
        let payload = json!({ "paneId": "pane-2", "data": "x", "paste": false, "submit": false });
        let err = handle_line(&state, &request_line(&token, "pane.write", payload)).unwrap_err();
        assert!(
            err.contains("not authorized for that pane"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn set_workspace_ignores_claimed_pane_id_but_rejects_other_unknown_fields() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        let token = state.pane_remote_token("pane-1").unwrap();
        let payload = json!({
            "paneId": "pane-2",
            "cwd": "/srv/next",
            "activeWorkspace": {
                "cwd": "/srv/next",
                "gitRoot": "/srv/next",
                "branch": "main",
                "kind": "gitCheckout",
            },
        });

        let data = handle_line(
            &state,
            &request_line(&token, "pane.set_workspace", payload.clone()),
        )
        .unwrap();
        assert_eq!(data, json!({ "updated": true }));
        let pane = state
            .list_panes()
            .unwrap()
            .into_iter()
            .find(|pane| pane.id == "pane-1")
            .unwrap();
        assert_eq!(pane.cwd, "/srv/next");
        assert_eq!(
            pane.active_workspace.unwrap().git_root.as_deref(),
            Some("/srv/next")
        );

        let mut invalid = payload;
        invalid["unexpected"] = json!(true);
        let err =
            handle_line(&state, &request_line(&token, "pane.set_workspace", invalid)).unwrap_err();
        assert!(err.contains("unknown field"), "unexpected error: {err}");
    }

    #[test]
    fn hook_notify_rejects_a_token_for_another_agents_pane() {
        let state = test_state();
        // The agent lives in pane-2, but the caller presents pane-1's token.
        state.insert_agent(agent_bound_to("pane-2")).unwrap();
        let token = state.pane_token("pane-1").unwrap();
        let payload = json!({ "event": "Stop", "agentId": "agent-1", "payload": Value::Null });
        let err = handle_line(&state, &request_line(&token, "hook.notify", payload)).unwrap_err();
        assert!(
            err.contains("not authorized for that agent"),
            "unexpected error: {err}"
        );
    }

    fn delivered_hook(id: &str, event: &str, replay: bool, latest: bool) -> Value {
        json!({
            "id": id, "replay": replay, "latest": latest,
            "notification": { "event": event, "agentId": "agent-1", "adapterId": "claude", "payload": {} }
        })
    }

    #[test]
    fn remote_hook_invalid_notification_is_a_correlated_terminal_rejection() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        state
            .enqueue_agent_turn("agent-1", "must remain queued".into())
            .unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let mut payload = delivered_hook("invalid-1", "Stop", true, true);
        payload["notification"]
            .as_object_mut()
            .unwrap()
            .remove("event");
        let ack = handle_line(
            &state,
            &request_line(&token, "hook.deliver", payload.clone()),
        )
        .unwrap();
        assert_eq!(ack["id"], "invalid-1");
        assert_eq!(ack["rejected"], "invalid_notification");
        assert_eq!(ack["discarded"], true);
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Running
        );
        assert_eq!(state.agent_queued_turns("agent-1").unwrap().len(), 1);
        // A lost rejection acknowledgment is idempotent.
        assert_eq!(
            handle_line(
                &state,
                &request_line(&token, "hook.deliver", payload.clone())
            )
            .unwrap(),
            ack
        );
        // Authentication and unknown protocol envelopes never become terminal.
        assert!(
            handle_line(
                &state,
                &request_line("wrong-token", "hook.deliver", payload.clone())
            )
            .is_err()
        );
        payload["futureField"] = json!(true);
        assert!(handle_line(&state, &request_line(&token, "hook.deliver", payload)).is_err());
    }

    #[test]
    fn remote_hook_rejection_wire_response_preserves_old_worker_retry_behavior() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let (mut client, server) = UnixStream::pair().unwrap();
        client
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let worker = std::thread::spawn(move || handle_client(state, server));
        let mut payload = delivered_hook("invalid-wire", "Stop", true, true);
        payload["notification"]
            .as_object_mut()
            .unwrap()
            .remove("event");
        writeln!(client, "{}", request_line(&token, "hook.deliver", payload)).unwrap();
        let mut line = String::new();
        BufReader::new(client.try_clone().unwrap())
            .read_line(&mut line)
            .unwrap();
        let response: ControlResponse = serde_json::from_str(&line).unwrap();
        assert!(
            !response.ok,
            "old worker must not treat rejection as a successful delivery"
        );
        assert_eq!(response.error.as_deref(), Some("hook.invalid_notification"));
        assert_eq!(response.data["id"], "invalid-wire");
        assert_eq!(response.data["rejected"], "invalid_notification");
        drop(client);
        worker.join().unwrap();
    }

    #[test]
    fn remote_hook_delivery_deduplicates_lost_acknowledgments() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let mut first = delivered_hook("event-1", "PreToolUse", false, true);
        first["lease"] = handle_line(
            &state,
            &request_line(&token, "hook.delivery-lease", json!({})),
        )
        .unwrap()["lease"]
            .clone();
        let ack = handle_line(&state, &request_line(&token, "hook.deliver", first)).unwrap();
        assert_eq!(ack["replay"], false);
        state
            .set_agent_status("agent-1", AgentStatus::AwaitingInput)
            .unwrap();
        let retry = delivered_hook("event-1", "PreToolUse", true, true);
        let ack = handle_line(&state, &request_line(&token, "hook.deliver", retry)).unwrap();
        assert_eq!(ack["id"], "event-1");
        assert_eq!(ack["duplicate"], true);
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::AwaitingInput
        );
    }

    #[test]
    fn remote_hook_replay_reconciles_without_draining_queued_work() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        state
            .enqueue_agent_turn("agent-1", "do not send from historical Stop".into())
            .unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let old_stop = delivered_hook("event-1", "Stop", true, false);
        handle_line(&state, &request_line(&token, "hook.deliver", old_stop)).unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Running
        );
        let last_stop = delivered_hook("event-2", "Stop", true, true);
        handle_line(&state, &request_line(&token, "hook.deliver", last_stop)).unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Done
        );
        assert_eq!(state.agent_queued_turns("agent-1").unwrap().len(), 1);
    }

    #[test]
    fn remote_hook_without_current_lease_cannot_drain_and_codex_stop_cannot_settle() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        state
            .enqueue_agent_turn("agent-1", "hold queued work".into())
            .unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let payload = delivered_hook("buffered-event", "Stop", false, true);
        let ack = handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap();
        assert_eq!(ack["replay"], true);
        assert_eq!(state.agent_queued_turns("agent-1").unwrap().len(), 1);
        let mut agent = agent_bound_to("pane-1");
        agent.adapter = "codex".into();
        state.insert_agent(agent).unwrap();
        let mut payload = delivered_hook("codex-stop", "Stop", true, true);
        payload["notification"]["adapterId"] = json!("codex");
        handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Running
        );
    }

    #[test]
    fn remote_hook_replay_uses_snapshot_and_rejects_cross_agent_snapshot() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let mut payload = delivered_hook("event-1", "Notification", true, true);
        payload["snapshot"] = delivered_hook("unused", "Stop", true, true)["notification"].clone();
        handle_line(
            &state,
            &request_line(&token, "hook.deliver", payload.clone()),
        )
        .unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Done
        );
        payload["id"] = json!("event-2");
        payload["snapshot"]["agentId"] = json!("another-agent");
        let error =
            handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap_err();
        assert!(error.contains("snapshot belongs to another agent"));
    }

    #[test]
    fn remote_hook_replay_cannot_target_another_pane_or_replacement_process() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-2")).unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let payload = delivered_hook("event-1", "Stop", true, true);
        // Discarded, not rejected: an error would be retried by the outbox and
        // block every later hook for pane-1 behind it.
        let ack = handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap();
        assert_eq!(ack["discarded"], true);
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Running
        );
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        let mut payload = delivered_hook("event-2", "Stop", true, true);
        payload["notification"]["agentId"] = json!("retired-agent");
        handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Running
        );
        let local_token = state.pane_token("pane-1").unwrap();
        assert!(
            handle_line(
                &state,
                &request_line(
                    &local_token,
                    "hook.deliver",
                    delivered_hook("event-3", "Stop", true, true)
                )
            )
            .unwrap_err()
            .contains("remote pane credential")
        );
    }

    /// the old process's SessionEnd often reaches the desktop after the
    /// CLI supervisor's `agent.detach_pane`, and the old agent record survives
    /// the detach. Its backlog must be acknowledged (discarded), not rejected.
    #[test]
    fn remote_hook_backlog_of_a_detached_agent_is_discarded_not_rejected() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        crate::workspace::detach_pane_agent(&state, "pane-1").unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        for (id, replay) in [("late-session-end", true), ("live-session-end", false)] {
            let mut payload = delivered_hook(id, "SessionEnd", replay, true);
            if !replay {
                payload["lease"] = handle_line(
                    &state,
                    &request_line(&token, "hook.delivery-lease", json!({})),
                )
                .unwrap()["lease"]
                    .clone();
            }
            let ack = handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap();
            assert_eq!(ack["discarded"], true);
        }
        let agent = state.agent("agent-1").unwrap().unwrap();
        assert_eq!(agent.pane_id, None);
        assert_eq!(agent.status, AgentStatus::Idle);
    }

    #[test]
    fn remote_hook_live_old_generation_cannot_affect_replacement() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        state
            .enqueue_agent_turn("agent-1", "hold replacement work".into())
            .unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let mut payload = delivered_hook("old-process-stop", "Stop", false, true);
        payload["notification"]["agentId"] = json!("retired-agent");
        payload["lease"] = handle_line(
            &state,
            &request_line(&token, "hook.delivery-lease", json!({})),
        )
        .unwrap()["lease"]
            .clone();
        let ack = handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap();
        assert_eq!(ack["discarded"], true);
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Running
        );
        assert_eq!(state.agent_queued_turns("agent-1").unwrap().len(), 1);
    }

    #[test]
    fn remote_hook_replay_subagent_metadata_cannot_replace_parent_session() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        let mut agent = agent_bound_to("pane-1");
        agent.session_id = Some("parent-session".into());
        state.insert_agent(agent).unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let mut payload = delivered_hook("child-stop", "SubagentStop", true, true);
        payload["notification"]["payload"] =
            json!({"session_id":"child-session", "agent_id":"child"});
        handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap();
        assert_eq!(
            state
                .agent("agent-1")
                .unwrap()
                .unwrap()
                .session_id
                .as_deref(),
            Some("parent-session")
        );
    }

    #[test]
    fn remote_hook_replay_reconciles_background_registry_without_sending() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        state.insert_agent(agent_bound_to("pane-1")).unwrap();
        state
            .enqueue_agent_turn("agent-1", "hold queued work".into())
            .unwrap();
        state
            .agent_subagent_started("agent-1", Some("child"))
            .unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let mut payload = delivered_hook("active-background", "Stop", true, true);
        payload["notification"]["payload"] = json!({"background_tasks":[{"status":"running"}]});
        handle_line(
            &state,
            &request_line(&token, "hook.deliver", payload.clone()),
        )
        .unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Running
        );
        payload["id"] = json!("finished-background");
        payload["notification"]["payload"] = json!({"background_tasks":[{"status":"completed"}]});
        handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Done
        );
        assert!(!state.agent_has_active_subagents("agent-1").unwrap());
        assert_eq!(state.agent_queued_turns("agent-1").unwrap().len(), 1);
    }

    #[test]
    fn remote_hook_replay_recovers_session_but_rejects_fork_source_identity() {
        let state = test_state();
        insert_remote_shell(&state, "pane-1");
        let mut agent = agent_bound_to("pane-1");
        agent.fork_point = Some("parent-session".into());
        state.insert_agent(agent).unwrap();
        let token = state.pane_remote_token("pane-1").unwrap();
        let mut payload = delivered_hook("event-1", "Stop", true, true);
        payload["notification"]["payload"] = json!({"session_id": "parent-session"});
        handle_line(
            &state,
            &request_line(&token, "hook.deliver", payload.clone()),
        )
        .unwrap();
        assert_eq!(state.agent("agent-1").unwrap().unwrap().session_id, None);
        payload["id"] = json!("event-2");
        payload["notification"]["payload"] =
            json!({"session_id": "child-session", "transcript_path": "/etc/passwd"});
        handle_line(&state, &request_line(&token, "hook.deliver", payload)).unwrap();
        let agent = state.agent("agent-1").unwrap().unwrap();
        assert_eq!(agent.session_id.as_deref(), Some("child-session"));
        assert_eq!(agent.transcript_path, None);
    }

    #[test]
    fn browser_open_records_an_artifact_only_for_agent_panes() {
        let state = test_state();
        let payload = json!({ "target": "http://localhost:5173/dash" });

        // A plain terminal pane opens the overlay without feeding the tray.
        let no_agent_token = state.pane_token("pane-1").unwrap();
        handle_line(
            &state,
            &request_line(&no_agent_token, "browser.open", payload.clone()),
        )
        .unwrap();
        assert!(state.list_artifacts().unwrap().is_empty());

        // A pane with an attached agent records the target — whether the agent
        // ran `qmux open` or the user did while the agent was backgrounded.
        state.insert_agent(agent_bound_to("pane-2")).unwrap();
        let agent_token = state.pane_token("pane-2").unwrap();
        handle_line(&state, &request_line(&agent_token, "browser.open", payload)).unwrap();
        let artifacts = state.list_artifacts().unwrap();
        assert_eq!(artifacts.len(), 1);
        assert_eq!(artifacts[0].pane_id, "pane-2");
        assert_eq!(
            artifacts[0].url.as_deref(),
            Some("http://localhost:5173/dash")
        );
        assert!(artifacts[0].path.is_none());
    }

    #[test]
    fn mcp_requires_an_agent_bound_to_the_authenticated_pane() {
        let state = test_state();
        let token = state.pane_token("pane-1").unwrap();
        let err = handle_line(
            &state,
            &request_line(
                &token,
                "mcp.call",
                json!({ "name": "whoami", "arguments": {} }),
            ),
        )
        .unwrap_err();
        assert!(err.contains("active agent pane"), "unexpected error: {err}");
    }

    #[test]
    fn mcp_whoami_resolves_identity_from_the_authenticated_pane() {
        let state = test_state();
        state.insert_agent(agent_bound_to("pane-2")).unwrap();
        let token = state.pane_token("pane-2").unwrap();
        let value = handle_line(
            &state,
            &request_line(
                &token,
                "mcp.call",
                json!({ "name": "whoami", "arguments": {} }),
            ),
        )
        .unwrap();
        assert_eq!(value["agent"]["id"], "agent-1");
        assert_eq!(
            value["capabilities"]["write"],
            "direct parent and direct children only"
        );
    }

    #[test]
    fn handle_line_rejects_an_unknown_command() {
        let state = test_state();
        let token = state.pane_token("pane-1").unwrap();
        let err = handle_line(&state, &request_line(&token, "bogus", Value::Null)).unwrap_err();
        assert!(
            err.contains("unknown control command"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn partial_request_times_out_server_reader() {
        let state = test_state();
        let (mut client, server) = UnixStream::pair().unwrap();
        let (done_tx, done_rx) = mpsc::channel();

        thread::spawn(move || {
            handle_client_with_timeout(state, server, Duration::from_millis(50));
            done_tx.send(()).unwrap();
        });

        client.write_all(b"{").unwrap();
        done_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("server reader should exit after the read timeout");

        let mut buf = [0_u8; 1];
        assert_eq!(client.read(&mut buf).unwrap(), 0);
    }

    #[test]
    fn complete_request_still_receives_response() {
        let state = test_state();
        let token = state.pane_token("pane-1").unwrap();
        let (mut client, server) = UnixStream::pair().unwrap();
        let (done_tx, done_rx) = mpsc::channel();

        thread::spawn(move || {
            handle_client_with_timeout(state, server, Duration::from_secs(1));
            done_tx.send(()).unwrap();
        });

        let request = json!({
            "token": token,
            "command": "ping",
            "payload": Value::Null,
        });
        serde_json::to_writer(&mut client, &request).unwrap();
        client.write_all(b"\n").unwrap();
        client.flush().unwrap();

        let mut response = String::new();
        BufReader::new(client.try_clone().unwrap())
            .read_line(&mut response)
            .unwrap();
        let response = serde_json::from_str::<ControlResponse>(&response).unwrap();
        assert!(response.ok);
        assert_eq!(response.data, json!({ "status": "ok" }));

        drop(client);
        done_rx
            .recv_timeout(Duration::from_secs(1))
            .expect("server reader should exit after the client closes");
    }

    #[test]
    fn remote_shell_streams_one_file_into_an_exact_preview_grant() {
        let state = test_state();
        insert_remote_shell(&state, "pane-remote");
        state.set_file_server(45678);
        let token = state.pane_remote_token("pane-remote").unwrap();
        let (mut client, server) = UnixStream::pair().unwrap();
        let server_state = state.clone();
        let handle = thread::spawn(move || {
            handle_client_with_timeout(server_state, server, Duration::from_secs(1));
        });
        let body = b"<!doctype html><p>remote snapshot</p>";
        let request = ControlRequest {
            token,
            command: "browser.open_file".to_string(),
            payload: serde_json::to_value(BrowserOpenFileHeader {
                name: "report.html".to_string(),
                size: body.len() as u64,
            })
            .unwrap(),
        };
        serde_json::to_writer(&mut client, &request).unwrap();
        client.write_all(b"\n").unwrap();
        client.write_all(body).unwrap();
        client.flush().unwrap();

        let mut response = String::new();
        BufReader::new(client.try_clone().unwrap())
            .read_line(&mut response)
            .unwrap();
        let response = serde_json::from_str::<ControlResponse>(&response).unwrap();
        assert!(response.ok, "{:?}", response.error);
        assert_eq!(
            response.data,
            json!({ "opened": true, "name": "report.html" })
        );
        let grants = state.pane_file_preview_grants("pane-remote");
        assert_eq!(grants.len(), 1);
        assert_eq!(fs::read(&grants[0]).unwrap(), body);
        assert!(
            state
                .pane_file_roots("pane-remote")
                .iter()
                .all(|root| { !grants[0].starts_with(root) })
        );
        assert!(state.list_artifacts().unwrap().is_empty());

        let reopened =
            resolve_browser_target(&state, "pane-remote", grants[0].to_str().unwrap(), None)
                .unwrap();
        assert_eq!(reopened.path.as_ref(), Some(&grants[0]));
        assert!(reopened.sandbox);
        let url = url::Url::parse(&reopened.url).unwrap();
        let preview_token = url
            .path()
            .trim_start_matches('/')
            .split('/')
            .next()
            .unwrap();
        assert!(state.preview_resource_scope(preview_token).is_none());
        let sibling = grants[0].with_file_name("other.html");
        fs::write(&sibling, "private snapshot").unwrap();
        assert!(
            state
                .outside_link_preview_token("pane-remote", &sibling, None)
                .is_err()
        );
        assert!(
            crate::resolve_local_link_target(
                &state,
                "pane-remote",
                "other.html",
                sibling.parent().unwrap().to_str()
            )
            .is_err()
        );
        assert!(matches!(
            crate::resolve_local_link_target(
                &state,
                "pane-remote",
                grants[0].to_str().unwrap(),
                None
            ),
            Ok(crate::LocalLinkTarget::Preview(_))
        ));
        assert!(
            resolve_browser_target(&state, "pane-remote", sibling.to_str().unwrap(), None).is_err()
        );
        insert_remote_shell(&state, "pane-other");
        assert!(
            resolve_browser_target(&state, "pane-other", grants[0].to_str().unwrap(), None)
                .is_err()
        );

        handle.join().unwrap();
        fs::remove_dir_all(&state.config().workspace_root).unwrap();
    }

    #[test]
    fn streamed_file_open_rejects_a_local_pane_token_before_reading_the_body() {
        let state = test_state();
        let request = ControlRequest {
            token: state.pane_token("pane-local").unwrap(),
            command: "browser.open_file".to_string(),
            payload: serde_json::to_value(BrowserOpenFileHeader {
                name: "report.html".to_string(),
                size: 3,
            })
            .unwrap(),
        };
        let error = handle_browser_open_file(&state, request, &mut io::empty()).unwrap_err();
        assert!(error.contains("requires a remote pane credential"));
        assert!(!crate::remote_files::store_root(&state.config().workspace_root).exists());
        fs::remove_dir_all(&state.config().workspace_root).unwrap();
    }

    #[test]
    fn inspect_socket_path_classifies_missing_owned_and_replaced_inodes() {
        let dir = temp_dir();
        let path = dir.join("qmux.sock");
        assert_eq!(inspect_socket_path(&path, None), PathCheck::Missing);

        let _listener = UnixListener::bind(&path).unwrap();
        let meta = std::fs::symlink_metadata(&path).unwrap();
        let owned = (meta.dev(), meta.ino());
        assert_eq!(inspect_socket_path(&path, Some(owned)), PathCheck::Healthy);

        let replacement = dir.join("other.sock");
        let _other = UnixListener::bind(&replacement).unwrap();
        std::fs::rename(&replacement, &path).unwrap();
        assert_eq!(inspect_socket_path(&path, Some(owned)), PathCheck::Conflict);
        assert_eq!(inspect_socket_path(&path, None), PathCheck::Conflict);
    }

    #[test]
    fn rebind_after_unlink_does_not_remove_a_replacement_socket() {
        let dir = temp_dir();
        let path = dir.join("qmux.sock");
        let _original = UnixListener::bind(&path).unwrap();
        std::fs::remove_file(&path).unwrap();

        let replacement = dir.join("other.sock");
        let _other = UnixListener::bind(&replacement).unwrap();
        let replacement_meta = std::fs::symlink_metadata(&replacement).unwrap();
        std::fs::rename(&replacement, &path).unwrap();

        assert!(bind_control_socket(&path).is_err());
        let current = std::fs::symlink_metadata(&path).unwrap();
        assert_eq!(current.dev(), replacement_meta.dev());
        assert_eq!(current.ino(), replacement_meta.ino());
    }

    #[test]
    fn supervisor_rebinds_after_the_socket_file_is_unlinked() {
        let (state, socket_path) = runtime_fixture();
        let token = state.pane_token("pane-1").unwrap();
        let runtime = start_control_socket_runtime(state, MAX_CONCURRENT_CLIENTS).unwrap();
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));

        std::fs::remove_file(&socket_path).unwrap();
        let response = wait_for_ping(&socket_path, &token, Duration::from_secs(1));
        assert_eq!(response.data, json!({ "status": "ok" }));

        let events = runtime.transitions();
        assert_eq!(
            events
                .iter()
                .filter(|event| event.as_str() == "control_socket.missing")
                .count(),
            1
        );
        assert_eq!(
            events
                .iter()
                .filter(|event| event.as_str() == "control_socket.recovered")
                .count(),
            1
        );
        runtime.shutdown();
    }

    #[test]
    fn supervisor_repeated_unlink_recovery_does_not_grow_fds() {
        // Descriptor counts are process-wide. Run this measurement alone so
        // unrelated parallel tests cannot look like a control-socket leak.
        const CHILD_ENV: &str = "QMUX_CONTROL_SOCKET_FD_TEST_CHILD";
        if std::env::var_os(CHILD_ENV).is_none() {
            let output = std::process::Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "control_socket::tests::supervisor_repeated_unlink_recovery_does_not_grow_fds",
                    "--nocapture",
                ])
                .env(CHILD_ENV, "1")
                .output()
                .expect("run isolated descriptor-count test");
            assert!(
                output.status.success(),
                "isolated descriptor-count test failed:\n{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr),
            );
            return;
        }

        let (state, socket_path) = runtime_fixture();
        let token = state.pane_token("pane-1").unwrap();
        let runtime = start_control_socket_runtime(state, MAX_CONCURRENT_CLIENTS).unwrap();
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));
        let before = fd_count();

        for _ in 0..8 {
            std::fs::remove_file(&socket_path).unwrap();
            wait_for_ping(&socket_path, &token, Duration::from_secs(1));
        }

        let after = fd_count();
        assert!(
            after <= before + 4,
            "fd count grew from {before} to {after} after repeated recovery"
        );
        runtime.shutdown();
    }

    #[test]
    fn supervisor_reports_conflict_and_does_not_delete_a_replacement() {
        let (state, socket_path) = runtime_fixture();
        let token = state.pane_token("pane-1").unwrap();
        let runtime = start_control_socket_runtime(state.clone(), MAX_CONCURRENT_CLIENTS).unwrap();
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));

        let replacement_path = socket_path.with_file_name("other.sock");
        let replacement = UnixListener::bind(&replacement_path).unwrap();
        let replacement_meta = std::fs::symlink_metadata(&replacement_path).unwrap();
        std::fs::rename(&replacement_path, &socket_path).unwrap();

        wait_until(
            Duration::from_secs(1),
            || {
                runtime
                    .transitions()
                    .iter()
                    .any(|event| event == "control_socket.conflict")
            },
            "expected a control_socket.conflict transition",
        );
        let current = std::fs::symlink_metadata(&socket_path).unwrap();
        assert_eq!(current.dev(), replacement_meta.dev());
        assert_eq!(current.ino(), replacement_meta.ino());
        assert!(!state.owns_control_socket());

        thread::sleep(HEALTH_POLL_TIMEOUT.saturating_mul(3));
        let current = std::fs::symlink_metadata(&socket_path).unwrap();
        assert_eq!(current.ino(), replacement_meta.ino());
        assert_eq!(
            runtime
                .transitions()
                .iter()
                .filter(|event| event.as_str() == "control_socket.conflict")
                .count(),
            1
        );

        drop(replacement);
        let _ = std::fs::remove_file(&socket_path);
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));
        runtime.shutdown();
    }

    #[test]
    fn take_over_conflict_socket_unlinks_a_replacement_without_touching_an_owned_socket() {
        let dir = temp_dir();
        let owned_path = dir.join("owned.sock");
        let replacement_path = dir.join("replacement.sock");

        let _owned = UnixListener::bind(&owned_path).unwrap();
        let owned_meta = fs::symlink_metadata(&owned_path).unwrap();
        let (state, _) = runtime_state(dir.clone(), owned_path.clone());
        state.set_control_socket_identity(owned_meta.dev(), owned_meta.ino());

        take_over_conflict_socket(&state, &owned_path, false);
        assert!(
            owned_path.exists(),
            "take-over must not unlink a socket this process owns"
        );

        take_over_conflict_socket(&state, &owned_path, true);
        assert!(
            owned_path.exists(),
            "take-over must no-op after the supervisor has stopped"
        );

        let _replacement = UnixListener::bind(&replacement_path).unwrap();
        let (conflict_state, _) = runtime_state(dir, replacement_path.clone());
        take_over_conflict_socket(&conflict_state, &replacement_path, false);
        assert!(
            !replacement_path.exists(),
            "take-over should unlink a replacement this process does not own"
        );
    }

    #[test]
    fn supervisor_rebinds_after_taking_over_a_replacement_socket() {
        let (state, socket_path) = runtime_fixture();
        let token = state.pane_token("pane-1").unwrap();
        let runtime = start_control_socket_runtime(state.clone(), MAX_CONCURRENT_CLIENTS).unwrap();
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));

        let replacement_path = socket_path.with_file_name("other.sock");
        let replacement = UnixListener::bind(&replacement_path).unwrap();
        std::fs::rename(&replacement_path, &socket_path).unwrap();

        wait_until(
            Duration::from_secs(1),
            || {
                runtime
                    .transitions()
                    .iter()
                    .any(|event| event == "control_socket.conflict")
            },
            "expected a control_socket.conflict transition",
        );
        assert!(!state.owns_control_socket());

        take_over_conflict_socket(&state, &socket_path, false);
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));
        assert!(state.owns_control_socket());
        assert_eq!(
            runtime
                .transitions()
                .iter()
                .filter(|event| event.as_str() == "control_socket.recovered")
                .count(),
            1
        );

        drop(replacement);
        runtime.shutdown();
    }

    #[test]
    fn supervisor_restarts_after_a_listener_panic() {
        let (state, socket_path) = runtime_fixture();
        let token = state.pane_token("pane-1").unwrap();
        let runtime = start_control_socket_runtime(state, MAX_CONCURRENT_CLIENTS).unwrap();
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));

        runtime.inject_panic();
        wait_until(
            Duration::from_secs(1),
            || {
                runtime
                    .transitions()
                    .iter()
                    .any(|event| event == "control_socket.error")
            },
            "expected a control_socket.error transition after the injected panic",
        );
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));
        runtime.shutdown();
    }

    #[test]
    fn supervisor_does_not_recreate_the_socket_after_shutdown() {
        let (state, socket_path) = runtime_fixture();
        let token = state.pane_token("pane-1").unwrap();
        let runtime = start_control_socket_runtime(state, MAX_CONCURRENT_CLIENTS).unwrap();
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));

        std::fs::remove_file(&socket_path).unwrap();
        runtime.shutdown();
        thread::sleep(HEALTH_POLL_TIMEOUT.saturating_mul(4));
        assert!(
            !socket_path.exists(),
            "watchdog recreated {} after shutdown",
            socket_path.display()
        );
    }

    #[test]
    fn accepted_connections_survive_a_listener_rebind() {
        let (state, socket_path) = runtime_fixture();
        let token = state.pane_token("pane-1").unwrap();
        let runtime = start_control_socket_runtime(state, MAX_CONCURRENT_CLIENTS).unwrap();
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));

        let mut held = UnixStream::connect(&socket_path).unwrap();
        // connect() can complete while the connection is still in the listen
        // backlog; wait long enough for accept() so dropping the old listener
        // does not discard this client.
        thread::sleep(Duration::from_millis(80));
        std::fs::remove_file(&socket_path).unwrap();
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));

        let request = json!({ "token": token, "command": "ping", "payload": Value::Null });
        serde_json::to_writer(&mut held, &request).unwrap();
        held.write_all(b"\n").unwrap();
        held.flush().unwrap();
        let mut response = String::new();
        BufReader::new(held.try_clone().unwrap())
            .read_line(&mut response)
            .unwrap();
        let response = serde_json::from_str::<ControlResponse>(&response).unwrap();
        assert!(response.ok);
        assert_eq!(response.data, json!({ "status": "ok" }));
        runtime.shutdown();
    }

    #[test]
    fn supervisor_still_recovers_while_the_client_cap_is_held() {
        let (state, socket_path) = runtime_fixture();
        let token = state.pane_token("pane-1").unwrap();
        let runtime = start_control_socket_runtime(state, 2).unwrap();
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));

        let _held_a = UnixStream::connect(&socket_path).unwrap();
        let _held_b = UnixStream::connect(&socket_path).unwrap();
        thread::sleep(Duration::from_millis(80));

        std::fs::remove_file(&socket_path).unwrap();
        wait_until(
            Duration::from_secs(1),
            || socket_path.exists(),
            "socket path should return while client slots are held",
        );
        drop(_held_a);
        drop(_held_b);
        wait_for_ping(&socket_path, &token, Duration::from_secs(1));
        runtime.shutdown();
    }
    struct Replay08NoWrites;

    impl std::io::Write for Replay08NoWrites {
        fn write(&mut self, _bytes: &[u8]) -> io::Result<usize> {
            panic!("recovered observation must not write to the terminal")
        }
        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    fn replay08_fixture(adapter: &str, status: AgentStatus) -> AppState {
        let state = test_state();
        state.restore_session(); // Enable real synchronous persistence in tests.
        insert_remote_shell(&state, "pane-1");
        *state
            .pane_writer("pane-1")
            .unwrap()
            .unwrap()
            .lock()
            .unwrap() = Box::new(Replay08NoWrites);
        // Exercise remote credentials and delivery without starting an SSH
        // transcript reader when the identity tests recover a session hint.
        let mut group = state.group("group-1").unwrap().unwrap();
        group.remote = None;
        state.update_group(group).unwrap();
        let mut agent = agent_bound_to("pane-1");
        agent.adapter = adapter.into();
        agent.status = status;
        state.insert_agent(agent).unwrap();
        state
    }

    fn replay08_deliver(
        state: &AppState,
        id: &str,
        adapter: &str,
        event: &str,
        body: Value,
        replay: bool,
    ) -> Value {
        let token = state.pane_remote_token("pane-1").unwrap();
        let mut payload = delivered_hook(id, event, replay, true);
        payload["notification"]["adapterId"] = json!(adapter);
        payload["notification"]["payload"] = body;
        if !replay {
            payload["lease"] = handle_line(
                state,
                &request_line(&token, "hook.delivery-lease", json!({})),
            )
            .unwrap()["lease"]
                .clone();
        }
        handle_line(state, &request_line(&token, "hook.deliver", payload)).unwrap()
    }

    #[test]
    fn replay08_claude_old_session_cannot_replace_current_or_release_children() {
        let state = replay08_fixture("claude", AgentStatus::Running);
        replay08_deliver(
            &state,
            "start",
            "claude",
            "SessionStart",
            json!({"session_id":"current-session"}),
            true,
        );
        replay08_deliver(
            &state,
            "hold",
            "claude",
            "Stop",
            json!({"session_id":"current-session","background_tasks":[{"id":"a","type":"subagent"}]}),
            true,
        );
        state
            .enqueue_agent_turn("agent-1", "queued".into())
            .unwrap();
        for (id, event, payload) in [
            (
                "empty",
                "Stop",
                json!({"session_id":"old-session","background_tasks":[]}),
            ),
            (
                "unknown",
                "Stop",
                json!({"session_id":"old-session","background_tasks":[{"type":"unknown"}]}),
            ),
            ("result", "PostToolUse", json!({"session_id":"old-session"})),
            (
                "child",
                "SubagentStop",
                json!({"session_id":"old-session","agent_id":"a"}),
            ),
            ("end", "SessionEnd", json!({"session_id":"old-session"})),
        ] {
            replay08_deliver(&state, id, "claude", event, payload, true);
            let agent = state.agent("agent-1").unwrap().unwrap();
            assert_eq!(agent.session_id.as_deref(), Some("current-session"));
            assert_eq!(agent.status, AgentStatus::Running);
            assert_eq!(
                state
                    .agent_delivery_debug("agent-1")
                    .unwrap()
                    .reported_children,
                1
            );
        }
        replay08_deliver(
            &state,
            "idle",
            "claude",
            "Notification.idle_prompt",
            json!({"session_id":"current-session"}),
            false,
        );
        assert_eq!(state.agent_queued_turns("agent-1").unwrap().len(), 1);
        replay08_deliver(
            &state,
            "replacement",
            "claude",
            "SessionStart",
            json!({"session_id":"replacement-session"}),
            true,
        );
        assert_eq!(
            state
                .agent("agent-1")
                .unwrap()
                .unwrap()
                .session_id
                .as_deref(),
            Some("replacement-session")
        );
        assert_eq!(
            state
                .agent_delivery_debug("agent-1")
                .unwrap()
                .reported_children,
            0
        );
    }

    #[test]
    fn replay08_adapter_status_parity_on_supported_hooks() {
        // Empty queues isolate observational status from intentionally live-only dispatch.
        let cases = [
            (
                "claude",
                "PostToolUse",
                json!({}),
                AgentStatus::Done,
                AgentStatus::Done,
            ),
            (
                "claude",
                "Stop",
                json!({"background_tasks":[{"type":"shell","status":"running"}]}),
                AgentStatus::Running,
                AgentStatus::Done,
            ),
            (
                "claude",
                "Stop",
                json!({"background_tasks":[{"type":"subagent","id":"child","status":"running"}]}),
                AgentStatus::Idle,
                AgentStatus::Running,
            ),
            (
                "antigravity",
                "PreInvocation",
                json!({"prompt":"work"}),
                AgentStatus::Done,
                AgentStatus::Running,
            ),
            (
                "antigravity",
                "PreInvocation",
                json!({"prompt":"!pwd"}),
                AgentStatus::Done,
                AgentStatus::Done,
            ),
            (
                "antigravity",
                "PostInvocation",
                json!({}),
                AgentStatus::Running,
                AgentStatus::Running,
            ),
            (
                "antigravity",
                "Stop",
                json!({"fullyIdle":false}),
                AgentStatus::Running,
                AgentStatus::Running,
            ),
            (
                "antigravity",
                "Stop",
                json!({"fullyIdle":true}),
                AgentStatus::Running,
                AgentStatus::Done,
            ),
            (
                "devin",
                "PostCompaction",
                json!({}),
                AgentStatus::AwaitingPermission,
                AgentStatus::Running,
            ),
            (
                "devin",
                "SessionEnd",
                json!({}),
                AgentStatus::Starting,
                AgentStatus::Done,
            ),
            (
                "devin",
                "SessionEnd",
                json!({}),
                AgentStatus::Done,
                AgentStatus::Done,
            ),
            (
                "claude",
                "SessionEnd",
                json!({}),
                AgentStatus::Running,
                AgentStatus::Done,
            ),
            (
                "claude",
                "SessionEnd",
                json!({}),
                AgentStatus::AwaitingInput,
                AgentStatus::AwaitingInput,
            ),
            (
                "claude",
                "StopFailure",
                json!({}),
                AgentStatus::AwaitingPermission,
                AgentStatus::Done,
            ),
            (
                "claude",
                "PermissionRequest",
                json!({}),
                AgentStatus::Running,
                AgentStatus::AwaitingPermission,
            ),
            (
                "claude",
                "Elicitation",
                json!({}),
                AgentStatus::Running,
                AgentStatus::AwaitingInput,
            ),
            (
                "claude",
                "PermissionDenied",
                json!({}),
                AgentStatus::AwaitingPermission,
                AgentStatus::Running,
            ),
            (
                "codex",
                "Stop",
                json!({}),
                AgentStatus::Running,
                AgentStatus::Running,
            ),
            (
                "codex",
                "UserPromptSubmit",
                json!({"prompt":"work"}),
                AgentStatus::Done,
                AgentStatus::Running,
            ),
        ];
        let mut failures = Vec::new();
        for (adapter, event, payload, initial, expected) in cases {
            for replay in [false, true] {
                let state = replay08_fixture(adapter, initial);
                replay08_deliver(
                    &state,
                    "observation",
                    adapter,
                    event,
                    payload.clone(),
                    replay,
                );
                let actual = state.agent("agent-1").unwrap().unwrap().status;
                if actual != expected {
                    failures.push(format!(
                        "{adapter} {event} replay={replay}: {actual:?} != {expected:?}"
                    ));
                }
            }
        }
        assert!(failures.is_empty(), "{failures:#?}");
    }

    #[test]
    fn replay08_failed_turn_consumes_pause_cancels_sends_and_persists_hold() {
        use crate::state::{AgentSendSource, SubmitWatchStatus};
        for (adapter, event) in [
            ("claude", "StopFailure"),
            ("claude", "SessionEnd"),
            ("devin", "SessionEnd"),
        ] {
            for (has_queue, pending_pause) in
                [(false, false), (false, true), (true, false), (true, true)]
            {
                let should_pause = has_queue || pending_pause;
                let state = replay08_fixture(adapter, AgentStatus::Running);
                if has_queue {
                    state
                        .enqueue_agent_turn("agent-1", "follow up".into())
                        .unwrap();
                }
                let before_queue = state.agent_queued_turns("agent-1").unwrap();
                if pending_pause {
                    state.mark_agent_pending_pause("agent-1").unwrap();
                }
                let send = state
                    .record_agent_send("agent-1", "in flight".into(), AgentSendSource::QueuedTurn)
                    .unwrap();
                state
                    .record_agent_send("agent-1", "steer".into(), AgentSendSource::DirectSend)
                    .unwrap();
                replay08_deliver(&state, "failure", adapter, event, json!({}), true);
                assert_eq!(
                    (
                        state.agent_is_paused("agent-1").unwrap(),
                        state.agent_delivery_debug("agent-1").unwrap().pending_pause,
                        state.check_agent_submit_watch("agent-1", send).unwrap(),
                        state.outstanding_agent_sends("agent-1").unwrap().len(),
                    ),
                    (should_pause, false, SubmitWatchStatus::Confirmed, 0),
                    "{adapter}/{event} queue={has_queue}"
                );
                assert_eq!(state.agent_queued_turns("agent-1").unwrap(), before_queue);
                let persisted =
                    crate::persistence::load_with_diagnostics(&state.config().workspace_root).state;
                let saved = persisted.agents.iter().find(|a| a.id == "agent-1").unwrap();
                assert_eq!(saved.paused, should_pause);
                assert_eq!(saved.status, AgentStatus::Done);
                assert_eq!(
                    persisted.queues.get("agent-1").cloned().unwrap_or_default(),
                    before_queue
                );
                // A reconnect/reload must retain the hold. Advisory sends and pending
                // pause markers intentionally do not survive process restart.
                let restored = AppState::new(state.config().clone());
                restored.restore_session();
                assert_eq!(restored.agent_is_paused("agent-1").unwrap(), should_pause);
                assert_eq!(
                    restored.agent_queued_turns("agent-1").unwrap(),
                    before_queue
                );
                if adapter == "claude" {
                    replay08_deliver(
                        &state,
                        "later-idle",
                        adapter,
                        "Notification.idle_prompt",
                        json!({}),
                        false,
                    );
                    assert_eq!(state.agent_queued_turns("agent-1").unwrap(), before_queue);
                }
                // Lost acknowledgement retry must not erase a newer outstanding send.
                let newer = state
                    .record_agent_send("agent-1", "newer".into(), AgentSendSource::DirectSend)
                    .unwrap();
                assert_eq!(
                    replay08_deliver(&state, "failure", adapter, event, json!({}), true)["duplicate"],
                    true
                );
                assert_eq!(
                    state.check_agent_submit_watch("agent-1", newer).unwrap(),
                    SubmitWatchStatus::StillPending
                );
            }
        }
    }

    #[test]
    fn replay08_session_end_clears_background_even_when_already_resting() {
        for initial in [
            AgentStatus::Running,
            AgentStatus::Done,
            AgentStatus::AwaitingInput,
        ] {
            let state = replay08_fixture("claude", initial);
            state
                .agent_subagent_started("agent-1", Some("child"))
                .unwrap();
            state
                .claude_hold_at_boundary(
                    "agent-1",
                    Some(crate::state::ClaudeBackground {
                        unknown: 1,
                        ..Default::default()
                    }),
                )
                .unwrap();
            state.set_agent_status("agent-1", initial).unwrap();
            replay08_deliver(&state, "end", "claude", "SessionEnd", json!({}), true);
            assert!(!state.agent_has_active_subagents("agent-1").unwrap());
            assert!(
                state
                    .agent_delivery_debug("agent-1")
                    .unwrap()
                    .reported_children
                    == 0
            );
            let after_end = state.agent("agent-1").unwrap().unwrap().status;
            assert_eq!(
                after_end,
                if initial == AgentStatus::Running {
                    AgentStatus::Done
                } else {
                    initial
                }
            );
            replay08_deliver(
                &state,
                "idle",
                "claude",
                "Notification.idle_prompt",
                json!({}),
                true,
            );
            assert_eq!(state.agent("agent-1").unwrap().unwrap().status, after_end);
        }
    }

    #[test]
    fn replay08_reconnect_cannot_settle_a_newer_live_prompt() {
        let state = replay08_fixture("claude", AgentStatus::Running);
        replay08_deliver(
            &state,
            "live",
            "claude",
            "UserPromptSubmit",
            json!({"prompt":"current","_qmuxHookStartedNs":40}),
            false,
        );
        state
            .enqueue_agent_turn("agent-1", "keep queued".into())
            .unwrap();
        for (id, event, body) in [
            ("older", "Stop", json!({"_qmuxHookStartedNs":30})),
            ("legacy", "Stop", json!({})),
            ("idle", "Notification.idle_prompt", json!({})),
        ] {
            replay08_deliver(&state, id, "claude", event, body, true);
            assert_eq!(
                state.agent("agent-1").unwrap().unwrap().status,
                AgentStatus::Running
            );
            assert!(
                !crate::turn_queue::drain_agent_turn_queue_when_ready(&state, "agent-1").unwrap()
            );
            assert_eq!(state.agent_queued_turns("agent-1").unwrap().len(), 1);
        }
    }

    #[test]
    fn replay08_recovery_never_completes_research_or_releases_waiters() {
        use crate::research::{CreateResearchTreeRequest, ResearchNodeStatus};
        use crate::state::{QueuedTurn, QueuedTurnWait};
        for event in ["StopFailure", "SessionEnd", "Stop"] {
            let state = replay08_fixture("claude", AgentStatus::Running);
            let mut group = state
                .list_groups()
                .unwrap()
                .into_iter()
                .find(|g| g.id == "group-1")
                .unwrap();
            group.scope = WorkspaceScope::Research;
            state.update_group(group).unwrap();
            let detail = state
                .create_research_tree(CreateResearchTreeRequest {
                    prompt: "Recover question".into(),
                    title: None,
                    adapter: "claude".into(),
                    model: None,
                    effort: None,
                    group_id: "group-1".into(),
                })
                .unwrap();
            let root = detail.tree.root_node_id;
            state
                .mutate_agent("agent-1", |a| a.group_id = detail.tree.workspace_id.clone())
                .unwrap();
            let agent = state.agent("agent-1").unwrap().unwrap();
            state
                .bind_research_node_run(&root, &agent, "pane-1")
                .unwrap();
            let mut dependent = agent_bound_to("pane-2");
            dependent.id = "dependent".into();
            dependent.status = AgentStatus::Done;
            state.insert_agent(dependent).unwrap();
            state
                .enqueue_agent_queued_turn(
                    "dependent",
                    QueuedTurn::waiting(
                        "wait".into(),
                        QueuedTurnWait {
                            agent_id: "agent-1".into(),
                            pane_id: Some("pane-1".into()),
                            label: None,
                        },
                    ),
                )
                .unwrap();
            let before = state.agent_queued_turns("dependent").unwrap();
            state
                .enqueue_agent_turn("agent-1", "must not dispatch".into())
                .unwrap();
            replay08_deliver(&state, "settle", "claude", event, json!({}), true);
            assert_eq!(
                state.research_node(&root).unwrap().status,
                ResearchNodeStatus::Running
            );
            assert!(state.research_node(&root).unwrap().completed_at.is_none());
            assert_eq!(state.agent_queued_turns("dependent").unwrap(), before);
            assert_eq!(state.agent_queued_turns("agent-1").unwrap().len(), 1);
        }
    }

    #[test]
    fn replay08_ignored_history_and_foreign_identity_never_cleanup_current_turn() {
        use crate::state::AgentSendSource;
        for (id, body) in [
            ("child", json!({"agent_id":"child"})),
            ("fork", json!({"session_id":"parent"})),
        ] {
            let state = replay08_fixture("claude", AgentStatus::Running);
            state
                .mutate_agent("agent-1", |a| a.fork_point = Some("parent".into()))
                .unwrap();
            state.mark_agent_pending_pause("agent-1").unwrap();
            state
                .record_agent_send("agent-1", "work".into(), AgentSendSource::QueuedTurn)
                .unwrap();
            state
                .agent_subagent_started("agent-1", Some("child"))
                .unwrap();
            replay08_deliver(&state, id, "claude", "SessionEnd", body, true);
            assert_eq!(
                state.agent("agent-1").unwrap().unwrap().status,
                AgentStatus::Running
            );
            assert!(!state.agent_is_paused("agent-1").unwrap());
            assert!(state.agent_delivery_debug("agent-1").unwrap().pending_pause);
            assert_eq!(state.outstanding_agent_sends("agent-1").unwrap().len(), 1);
            assert!(state.agent_has_active_subagents("agent-1").unwrap());
        }
    }

    #[test]
    fn replay08_antigravity_conversation_identity_matches_cli_snapshot() {
        for key in ["conversation_id", "conversationId"] {
            let state = replay08_fixture("antigravity", AgentStatus::Running);
            state
                .mutate_agent("agent-1", |a| a.fork_point = Some("parent".into()))
                .unwrap();
            let mut payload = json!({"fullyIdle":true});
            payload[key] = json!("parent");
            replay08_deliver(
                &state,
                "source",
                "antigravity",
                "Stop",
                payload.clone(),
                true,
            );
            assert_eq!(
                state.agent("agent-1").unwrap().unwrap().status,
                AgentStatus::Running
            );
            payload[key] = json!("child-session");
            replay08_deliver(&state, "child", "antigravity", "Stop", payload, true);
            let agent = state.agent("agent-1").unwrap().unwrap();
            assert_eq!(agent.status, AgentStatus::Done);
            assert_eq!(agent.session_id.as_deref(), Some("child-session"));
        }
    }

    #[test]
    fn replay08_antigravity_subagent_stop_cannot_complete_pinned_parent() {
        let state = replay08_fixture("antigravity", AgentStatus::Running);
        state
            .mutate_agent("agent-1", |a| a.session_id = Some("parent-conv".into()))
            .unwrap();
        replay08_deliver(
            &state,
            "subagent-stop",
            "antigravity",
            "Stop",
            json!({
                "conversationId": "subagent-conv",
                "fullyIdle": true,
                "lastUserInput": ""
            }),
            true,
        );
        let agent = state.agent("agent-1").unwrap().unwrap();
        assert_eq!(agent.status, AgentStatus::Running);
        assert_eq!(agent.session_id.as_deref(), Some("parent-conv"));

        replay08_deliver(
            &state,
            "parent-stop",
            "antigravity",
            "Stop",
            json!({
                "conversationId": "parent-conv",
                "fullyIdle": true,
                "lastUserInput": "work"
            }),
            true,
        );
        let agent = state.agent("agent-1").unwrap().unwrap();
        assert_eq!(agent.status, AgentStatus::Done);
        assert_eq!(agent.session_id.as_deref(), Some("parent-conv"));
    }

    #[test]
    fn herdr_rpc_authenticates_only_herdr_token_and_drives_fx_lifecycle() {
        let state = replay08_fixture("fx", AgentStatus::Starting);
        let pane_token = state.pane_token("pane-1").unwrap();
        let user_token = state.pane_user_token("pane-1").unwrap();
        let herdr_token = state.pane_herdr_token("pane-1").unwrap();

        // Herdr token must NOT work on ControlRequest.
        let control_err = handle_line(
            &state,
            &json!({ "token": herdr_token, "command": "ping", "payload": {} }).to_string(),
        )
        .unwrap_err();
        assert!(control_err.contains("invalid QMUX_TOKEN"));

        // ControlRequest tokens must NOT work on Herdr RPC.
        assert!(
            handle_herdr_rpc(
                &state,
                "pane.report_agent",
                json!({ "pane_id": pane_token, "source": "custom:fx", "agent": "fx", "state": "working" })
            )
            .is_err()
        );
        assert!(
            handle_herdr_rpc(
                &state,
                "pane.report_agent",
                json!({ "pane_id": user_token, "source": "custom:fx", "agent": "fx", "state": "working" })
            )
            .is_err()
        );

        // Wrong source rejected.
        assert!(
            handle_herdr_rpc(
                &state,
                "pane.report_agent",
                json!({ "pane_id": herdr_token, "source": "custom:other", "agent": "fx", "state": "working" })
            )
            .is_err()
        );

        // Rename ACKs cleanly.
        assert_eq!(
            handle_herdr_rpc(
                &state,
                "pane.rename",
                json!({ "pane_id": herdr_token, "label": "fx" })
            )
            .unwrap(),
            json!({ "ok": true })
        );
        assert_eq!(
            handle_herdr_rpc(
                &state,
                "agent.rename",
                json!({ "target": herdr_token, "name": "fx" })
            )
            .unwrap(),
            json!({ "ok": true })
        );

        // Session report binds session_id and transcript_path.
        assert_eq!(
            handle_herdr_rpc(
                &state,
                "pane.report_agent_session",
                json!({
                    "pane_id": herdr_token,
                    "source": "custom:fx",
                    "agent": "fx",
                    "agent_session_id": "9oeLHZzk_fs5"
                })
            )
            .unwrap(),
            json!({ "ok": true })
        );
        let agent = state.agent("agent-1").unwrap().unwrap();
        assert_eq!(agent.session_id.as_deref(), Some("9oeLHZzk_fs5"));
        assert!(
            agent
                .transcript_path
                .as_deref()
                .is_some_and(|p| p.ends_with("/sessions/v2/9oeLHZzk_fs5/log.jsonl"))
        );

        // Working -> blocked (permission) -> idle -> Done.
        handle_herdr_rpc(
            &state,
            "pane.report_agent",
            json!({ "pane_id": herdr_token, "source": "custom:fx", "agent": "fx", "state": "working" }),
        )
        .unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Running
        );

        handle_herdr_rpc(
            &state,
            "pane.report_agent",
            json!({ "pane_id": herdr_token, "source": "custom:fx", "agent": "fx", "state": "blocked", "custom_status": "permission" }),
        )
        .unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::AwaitingPermission
        );

        handle_herdr_rpc(
            &state,
            "pane.report_agent",
            json!({ "pane_id": herdr_token, "source": "custom:fx", "agent": "fx", "state": "idle" }),
        )
        .unwrap();
        assert_eq!(
            state.agent("agent-1").unwrap().unwrap().status,
            AgentStatus::Done
        );

        // Non-fx pane rejects Herdr lifecycle updates even with a valid herdr token.
        let claude_state = replay08_fixture("claude", AgentStatus::Running);
        let claude_herdr = claude_state.pane_herdr_token("pane-1").unwrap();
        assert!(
            handle_herdr_rpc(
                &claude_state,
                "pane.report_agent",
                json!({ "pane_id": claude_herdr, "source": "custom:fx", "agent": "fx", "state": "idle" })
            )
            .is_err()
        );

        // Invalid session IDs (flag injection) and unknown states are rejected at the RPC boundary.
        assert!(
            handle_herdr_rpc(
                &state,
                "pane.report_agent_session",
                json!({ "pane_id": herdr_token, "source": "custom:fx", "agent": "fx", "agent_session_id": "--yolo" })
            )
            .is_err()
        );
        assert!(
            handle_herdr_rpc(
                &state,
                "pane.report_agent",
                json!({ "pane_id": herdr_token, "source": "custom:fx", "agent": "fx", "state": "bogus" })
            )
            .is_err()
        );

        // Rotating the herdr token immediately invalidates the old token.
        let rotated = state.rotate_pane_herdr_token("pane-1").unwrap();
        assert_ne!(rotated, herdr_token);
        assert!(
            handle_herdr_rpc(
                &state,
                "pane.report_agent",
                json!({ "pane_id": herdr_token, "source": "custom:fx", "agent": "fx", "state": "idle" })
            )
            .is_err()
        );
        assert_eq!(
            handle_herdr_rpc(
                &state,
                "pane.report_agent",
                json!({ "pane_id": rotated, "source": "custom:fx", "agent": "fx", "state": "idle" })
            )
            .unwrap(),
            json!({ "ok": true })
        );
    }
}
