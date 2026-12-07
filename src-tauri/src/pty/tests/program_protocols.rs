//! Run the deterministic PTY suite with `npm run test:terminal-protocols`.
//! Set QMUX_PROTOCOL_TEST_CLAUDE to an absolute path to also exercise a real Claude startup.
use super::*;
use crate::control::handle_call;
use serde_json::{Value, json};
use std::sync::mpsc::{self, Receiver, Sender};

const SESSION: &str = "a6802199-84ab-4591-8085-5c51128fb235";
const STATUS: &str = "pane.programStatus";
const RESUME: &str = "pane.programResumeRecords";

// Parallel test workers create shell homes and socket workspaces in the same
// temp directory. macOS wall-clock timestamps can coincide across processes.
fn protocol_workspace() -> PathBuf {
    use std::os::unix::fs::DirBuilderExt;
    loop {
        let mut nonce = [0; 8];
        getrandom::getrandom(&mut nonce).unwrap();
        let dir = env::temp_dir().join(format!("qmux-proto-{:016x}", u64::from_ne_bytes(nonce)));
        match fs::DirBuilder::new().mode(0o700).create(&dir) {
            Ok(()) => return dir,
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => panic!("create protocol test workspace: {err}"),
        }
    }
}

struct Pane {
    state: AppState,
    id: String,
    root: PathBuf,
    seq: usize,
    socket: Option<crate::control_socket::ControlSocketRuntime>,
}

impl Pane {
    fn new() -> Self {
        Self::launch(&[])
    }

    fn launch(extra_args: &[&str]) -> Self {
        Self::launch_with_kind(extra_args, PaneKind::Shell)
    }

    fn launch_with_kind(extra_args: &[&str], kind: PaneKind) -> Self {
        let root = protocol_workspace();
        let program = root.join("pi");
        let profile = env::current_exe().unwrap();
        let fixture = profile
            .parent()
            .unwrap()
            .parent()
            .unwrap()
            .join("examples/program_protocol_fixture");
        fs::copy(fixture, &program).expect("build the program_protocol_fixture example first");
        let mut config = test_state_with_workspace(root.clone()).config().clone();
        config.adapters.pi.binary = Some(program.to_str().unwrap().into());
        let state = AppState::new(config);
        if env::var_os("QMUX_PROTOCOL_TEST_CLI").is_some() {
            state.begin_startup_restore();
            assert!(
                state.restore_session().is_empty(),
                "fixture workspace must start empty"
            );
            state.finish_startup_restore();
        }
        let group = create_group(
            &state,
            serde_json::from_value(json!({
                "dir": root, "name": "protocol fixture"
            }))
            .unwrap(),
        )
        .unwrap();
        let id = root.file_name().unwrap().to_str().unwrap().to_owned();
        let mut spec = shell_spawn_spec(
            &state,
            id.clone(),
            group.id,
            root.clone(),
            None,
            false,
            None,
        )
        .unwrap();
        // Run the stand-in as a job of a shell. Keep the original pane token envs,
        // and bypass shell aliases / adapter registration so adapter resume cannot
        // make a broken 7577 test appear to work.
        spec.program = "/bin/sh".into();
        spec.args = vec![
            "-c".into(),
            r#""$@"; exec /bin/sh -i"#.into(),
            "fixture-shell".into(),
            program.to_str().unwrap().into(),
            "--session".into(),
            SESSION.into(),
        ];
        spec.args
            .extend(extra_args.iter().map(|arg| arg.to_string()));
        if matches!(kind, PaneKind::Agent) {
            let mut agent = sample_remote_agent(&spec.group_id);
            agent.id = "dedicated-fixture".into();
            agent.adapter = "pi".into();
            agent.pane_id = Some(id.clone());
            agent.worktree_dir = root.to_str().unwrap().into();
            agent.session_id = Some(SESSION.into());
            agent.status = AgentStatus::Idle;
            spec.kind = kind;
            spec.agent_id = Some(agent.id.clone());
            spec.envs.retain(|(key, _)| key != "QMUX_USER_TOKEN");
            state.insert_agent(agent).unwrap();
        }
        spec.support_files.clear();
        spec.support_file_fallback = None;
        spawn_pty(&state, spec).unwrap();
        let pane = Self {
            state,
            id,
            root,
            seq: 0,
            socket: None,
        };
        attach_pane(&pane.state, pane.id.clone()).unwrap();
        pane.wait_output("fixture-ready");
        pane
    }

    fn write(&self, text: &str) {
        let writer = self.state.pane_writer(&self.id).unwrap().unwrap();
        let mut writer = writer.lock().unwrap();
        writeln!(writer, "{text}").unwrap();
        writer.flush().unwrap();
    }

    fn wait_output(&self, marker: &str) {
        wait_until(marker, || {
            let bytes = read_pane_scrollback(&self.root, &self.id).unwrap();
            let text = String::from_utf8_lossy(&bytes);
            assert!(
                !text.contains("missing OSC7577_TOKEN"),
                "local pane did not receive OSC7577_TOKEN"
            );
            text.contains(marker)
        });
    }

    fn send(&mut self, mut request: Value) {
        self.seq += 1;
        request["seq"] = json!(self.seq);
        self.write(&request.to_string());
        self.wait_output(&format!("fixture-ack-{}.", self.seq));
    }

    fn output(&mut self, bytes: &str) {
        self.send(json!({ "output": bytes }));
    }

    fn records(&self, operation: &str) -> Vec<Value> {
        let reply = handle_call(
            &self.state,
            &self.id,
            true,
            operation,
            json!({"id": self.id}),
        );
        assert_eq!(reply["ok"], true, "{operation}: {reply}");
        reply["result"]["records"]
            .as_array()
            .expect("snapshot records array")
            .clone()
    }

    fn restart(&mut self) {
        let config = self.state.config().clone();
        self.state.finalize_persistence_for_exit();
        drop(self.socket.take());
        kill_all_panes(&self.state);
        wait_until("previous PTY reader to process EOF", || {
            self.state.pane_backlog(&self.id).unwrap().is_none()
        });
        self.state = AppState::new(config);
        self.socket =
            Some(crate::control_socket::start_control_socket(self.state.clone()).unwrap());
        self.state.begin_startup_restore();
        let panes = self.state.restore_session();
        assert!(
            panes.iter().any(|p| p.id == self.id),
            "shell pane missing after restart"
        );
        crate::recovery::respawn_session(&self.state, panes, &Default::default());
        self.state.finish_startup_restore();
        attach_pane(&self.state, self.id.clone()).unwrap();
    }
}

impl Drop for Pane {
    fn drop(&mut self) {
        // Fence the background persister before removing its private workspace.
        self.state.finalize_persistence_for_exit();
        drop(self.socket.take());
        let _ = kill_pane(&self.state, self.id.clone());
        let _ = fs::remove_dir_all(&self.root);
    }
}

fn wait_until(description: &str, mut test: impl FnMut() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(8);
    while !test() {
        assert!(
            Instant::now() < deadline,
            "timed out waiting for {description}"
        );
        thread::sleep(Duration::from_millis(15));
    }
}

fn status(body: &str) -> String {
    format!("\x1b]7501;{body}\x1b\\")
}

fn at<'a>(records: &'a [Value], id: &str) -> Option<&'a Value> {
    records
        .iter()
        .find(|r| r["id"].as_str().unwrap_or("") == id)
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_secs() as i64
}

#[test]
#[ignore = "requires the native program_protocol_fixture example"]
fn malformed_child_clear_cannot_clear_the_root() {
    let mut p = Pane::new();
    p.output(
        &(status("state=working")
            + &status("id=child:state=blocked")
            + &status("id=sibling:state=done")),
    );
    let before = p.records(STATUS);
    assert_eq!(before.len(), 3);
    assert_eq!(at(&before, "").unwrap()["state"], "working");
    assert_eq!(at(&before, "child").unwrap()["state"], "blocked");
    p.output(&status("state=clear:id=bad!"));
    let after = p.records(STATUS);
    assert_eq!(after.len(), 3);
    for id in ["", "child", "sibling"] {
        assert_eq!(at(&before, id), at(&after, id));
    }
    p.output(&status("state=clear"));
    assert!(p.records(STATUS).is_empty());
}

#[test]
#[ignore = "requires the native program_protocol_fixture example"]
fn cleared_owner_rejects_older_reports_and_accepts_same_second_updates() {
    let mut p = Pane::new();
    let t = now() - 5;
    p.send(json!({"resume": [{"time": t, "clear": false}]}));
    let initial = p.records(RESUME);
    assert_eq!(initial.len(), 1);
    p.send(json!({"resume": [{"time": t+5, "clear": true}, {"time": t, "clear": false}]}));
    assert!(p.records(RESUME).is_empty());
    p.send(json!({"resume": [{"time": t+5, "clear": false}]}));
    assert_eq!(p.records(RESUME).len(), 1);
    p.send(json!({"resume": [{"time": t+5, "clear": true}]}));
    assert!(p.records(RESUME).is_empty());
}

#[test]
#[ignore = "requires the native program_protocol_fixture example"]
fn prompt_and_full_reset_have_distinct_status_and_resume_lifetimes() {
    let mut p = Pane::new();
    p.send(json!({"resume": [{"time": now(), "clear": false}]}));
    let resume = p.records(RESUME);
    assert_eq!(resume.len(), 1);
    let states = ["working", "blocked", "done", "error"];
    let mut reports = String::new();
    for state in states {
        reports.push_str(&status(&format!("id={state}:state={state}")));
    }
    p.output(&reports);
    assert_eq!(p.records(STATUS).len(), 4);
    p.output("\x1b]133;A\x07");
    let records = p.records(STATUS);
    assert_eq!(records.len(), 2);
    for id in ["done", "error"] {
        assert_eq!(at(&records, id).unwrap()["state"], id);
    }
    assert_eq!(p.records(RESUME), resume);
    p.output("\x1bc");
    assert!(p.records(STATUS).is_empty());
    assert_eq!(p.records(RESUME), resume);
}

#[test]
#[ignore = "requires the native program_protocol_fixture example"]
fn eviction_preserves_children_and_recomputes_inherited_app() {
    let mut p = Pane::new();
    p.output(
        &(status("state=working:id=parent:app=old")
            + &status("state=idle:app=root")
            + &status("state=blocked:id=parent/child")),
    );
    assert_eq!(
        at(&p.records(STATUS), "parent/child").unwrap()["app"],
        "old"
    );
    for start in (0..253).step_by(16) {
        let mut batch = String::new();
        for i in start..(start + 16).min(253) {
            batch.push_str(&status(&format!("state=working:id=n{i}")));
        }
        p.output(&batch);
    }
    let full = p.records(STATUS);
    assert_eq!(full.len(), 256);
    assert!(at(&full, "parent").is_some());
    p.output(&status("state=working:id=overflow"));
    let after = p.records(STATUS);
    assert_eq!(after.len(), 256);
    assert!(at(&after, "parent").is_none());
    assert!(at(&after, "overflow").is_some());
    let child = at(&after, "parent/child").expect("eviction removed descendant");
    assert_eq!(child["state"], "blocked");
    assert_eq!(child["app"], "root");

    // Root is now the oldest record. Losing it must not hide the child or
    // preserve an inherited app whose source no longer exists.
    p.output(&status("state=working:id=overflow2"));
    let after_root = p.records(STATUS);
    assert_eq!(after_root.len(), 256);
    assert!(at(&after_root, "").is_none());
    let child = at(&after_root, "parent/child").unwrap();
    assert_eq!(child["state"], "blocked");
    assert!(child["app"].is_null());
    p.output(&status("state=clear:id=parent"));
    let after_clear = p.records(STATUS);
    assert_eq!(after_clear.len(), 255);
    assert!(at(&after_clear, "parent/child").is_none());
    assert!(at(&after_clear, "overflow2").is_some());
}

#[test]
#[ignore = "requires the native fixture and a private local control socket"]
fn resumed_job_exit_does_not_relaunch_it_on_a_second_restart() {
    if run_in_isolated_home() {
        return;
    }
    let mut p = Pane::new();
    // Exercise the real control server and companion binary, including any
    // single-use restore handoff at the shell's first prompt.
    p.send(json!({"resume": [{"time": now(), "clear": false}]}));
    let initial = p.records(RESUME);
    assert_eq!(initial.len(), 1);
    let launches = p.root.join("launches");
    assert_eq!(fs::read_to_string(&launches).unwrap().lines().count(), 1);
    p.restart();
    wait_until("exactly one resumed foreground pi", || {
        fs::read_to_string(&launches).unwrap().lines().count() >= 2
    });
    let owners: Vec<u32> = fs::read_to_string(&launches)
        .unwrap()
        .lines()
        .map(|line| line.parse().unwrap())
        .collect();
    assert_eq!(owners.len(), 2);
    let resumed = p.records(RESUME);
    assert_eq!(resumed.len(), 1);
    assert_eq!(resumed[0]["owner"]["pid"], owners[1]);

    // The restored stand-in never re-reports or sends clear. Its own exit must
    // retire the old record while the shell stays alive, including the exit grace.
    p.write(r#"{"exit":true}"#);
    wait_until("record retired after the resumed job exited", || {
        p.records(RESUME).is_empty()
    });

    p.write("printf '%s%s\\n' shell-back- first");
    p.wait_output("shell-back-first");
    p.restart();
    p.write("printf '%s%s\\n' shell-back- second");
    p.wait_output("shell-back-second");
    assert_eq!(fs::read_to_string(launches).unwrap().lines().count(), 2);
    assert!(p.records(RESUME).is_empty());
}

#[test]
#[ignore = "requires the native fixture and a private local control socket"]
fn dedicated_resume_retires_its_adapter_hint_when_the_job_exits() {
    if run_in_isolated_home() {
        return;
    }
    let mut p = Pane::launch_with_kind(&["--no-extensions"], PaneKind::Agent);
    p.send(json!({"resume":[{"time":now(),"clear":false}]}));
    p.restart();
    let launches = p.root.join("launches");
    wait_until("restored dedicated agent", || {
        fs::read_to_string(&launches).unwrap().lines().count() == 2
    });
    assert_eq!(
        p.state.agent_by_pane(&p.id).unwrap().unwrap().id,
        "dedicated-fixture"
    );
    p.write(r#"{"exit":true}"#);
    wait_until("the dedicated shell to survive the retired job", || {
        p.state.list_panes().unwrap().iter().any(|pane| {
            pane.id == p.id && matches!(pane.kind, PaneKind::Shell) && pane.agent_id.is_none()
        }) && p.state.agent_by_pane(&p.id).unwrap().is_none()
            && p.records(RESUME).is_empty()
    });
    p.restart();
    p.write("printf '%s%s\\n' dedicated-shell- ready");
    p.wait_output("dedicated-shell-ready");
    assert_eq!(fs::read_to_string(launches).unwrap().lines().count(), 2);
}

#[test]
#[ignore = "requires the native fixture and a private local control socket"]
fn corrupt_resume_cache_reopens_a_usable_shell() {
    if run_in_isolated_home() {
        return;
    }
    let mut p = Pane::new();
    p.send(json!({"resume":[{"time":now(),"clear":false}]}));
    assert_eq!(p.records(RESUME).len(), 1);
    let cache = fs::read_dir(p.root.join(".qmux/program-resume"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path();
    fs::write(cache, b"{").unwrap();
    p.restart();
    p.write("printf '%s%s\\n' safe-shell- ready");
    p.wait_output("safe-shell-ready");
    assert!(p.records(RESUME).is_empty());
    assert_eq!(
        fs::read_to_string(p.root.join("launches"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

#[test]
#[ignore = "requires the native fixture and a private local control socket"]
fn failed_exec_returns_to_shell_without_rearming_record() {
    if run_in_isolated_home() {
        return;
    }
    let mut p = Pane::new();
    p.send(json!({"resume":[{"time":now(),"clear":false}]}));
    let invalid = p.root.join("invalid-image");
    fs::write(&invalid, [0xff, 0x00]).unwrap();
    fs::set_permissions(&invalid, fs::Permissions::from_mode(0o700)).unwrap();
    fs::rename(invalid, p.root.join("pi")).unwrap();
    p.restart();
    p.wait_output("restore exec failed");
    p.write("printf '%s%s\\n' exec-failed- shell");
    p.wait_output("exec-failed-shell");
    let snapshot = handle_call(&p.state, &p.id, true, RESUME, json!({"id":p.id}));
    assert_eq!(snapshot["result"]["lastDecision"], "exec_failed");
    assert!(p.records(RESUME).is_empty());
}

#[test]
#[ignore = "requires the native fixture and a private local control socket"]
fn unsupported_first_prompt_integration_keeps_the_shell() {
    if run_in_isolated_home_with_shell("/bin/sh") {
        return;
    }
    let mut p = Pane::new();
    p.send(json!({"resume":[{"time":now(),"clear":false}]}));
    p.restart();
    p.write("printf '%s%s\\n' ordinary-shell- ready");
    p.wait_output("ordinary-shell-ready");
    let snapshot = handle_call(&p.state, &p.id, true, RESUME, json!({"id":p.id}));
    assert_eq!(
        snapshot["result"]["lastDecision"],
        "shell_integration_unavailable"
    );
    assert_eq!(
        fs::read_to_string(p.root.join("launches"))
            .unwrap()
            .lines()
            .count(),
        1
    );
}

fn run_in_isolated_home() -> bool {
    run_in_isolated_home_with_shell("/bin/bash")
}

fn run_in_isolated_home_with_shell(shell: &str) -> bool {
    // Recovery reads shell startup files and tears down all pane children. Run
    // this case in a fresh test process with a private home and socket namespace.
    const WORKER: &str = "QMUX_PROTOCOL_TEST_CLI";
    if env::var_os(WORKER).is_none() {
        let home = protocol_workspace();
        let test_binary = env::current_exe().unwrap();
        let cli = test_binary.parent().unwrap().parent().unwrap().join("qmux");
        assert!(
            cli.is_file(),
            "build the qmux binary before the recovery acceptance test"
        );
        let test_name = thread::current().name().expect("named test").to_owned();
        let result = Command::new(test_binary)
            .args(["--ignored", "--exact", &test_name, "--nocapture"])
            .env_clear()
            .env("HOME", &home)
            .env("TMPDIR", "/tmp")
            .env("PATH", "/usr/bin:/bin")
            .env("SHELL", shell)
            .env(WORKER, cli)
            .status()
            .unwrap();
        fs::remove_dir_all(home).unwrap();
        assert!(result.success(), "isolated recovery test failed");
        return true;
    }

    false
}

#[test]
#[ignore = "requires the native fixture and a private local control socket"]
fn validated_resume_wins_once_when_the_same_pane_has_an_adapter_hint() {
    if run_in_isolated_home() {
        return;
    }
    let mut p = Pane::launch(&["--no-extensions"]);
    let group = p.state.pane_group_id(&p.id).unwrap().unwrap();
    let mut agent = sample_remote_agent(&group);
    agent.id = "fixture-agent".into();
    agent.adapter = "pi".into();
    agent.pane_id = Some(p.id.clone());
    agent.worktree_dir = p.root.to_str().unwrap().into();
    agent.status = AgentStatus::Idle;
    agent.session_id = Some(SESSION.into());
    p.state.insert_agent(agent).unwrap();
    p.send(json!({"resume": [{"time": now(), "clear": false}]}));
    assert_eq!(p.records(RESUME).len(), 1);

    // The persisted live shell binding produces a second candidate on restore.
    // Pi's adapter hint carries the session id. Only the OSC candidate carries
    // --no-extensions, so checking the argv detects an adapter-only launch.
    p.restart();
    let launches = p.root.join("launches");
    wait_until("resumed Pi", || {
        fs::read_to_string(&launches).unwrap().lines().count() >= 2
    });
    let records = fs::read_to_string(&launches).unwrap();
    let pid = records.lines().nth(1).unwrap();
    let args: Vec<String> =
        serde_json::from_slice(&fs::read(p.root.join(format!("args-{pid}"))).unwrap()).unwrap();
    assert_eq!(args, ["--session", SESSION, "--no-extensions"]);
    let rebound = p
        .state
        .agent_by_pane(&p.id)
        .unwrap()
        .expect("restored agent binding");
    assert_eq!(rebound.id, "fixture-agent");

    p.write(r#"{"exit":true}"#);
    wait_until("restored program to exit", || p.records(RESUME).is_empty());
    p.write("printf '%s%s\\n' shell-back- dedup");
    p.wait_output("shell-back-dedup");
    assert_eq!(fs::read_to_string(launches).unwrap().lines().count(), 2);
}

// Returning to read() acknowledges the whole previous chunk independently of
// whether qmux rendered or discarded it. This lets a test arrange an exact
// handover between two reads without relying on sleeps or a visible surface.
struct SteppedReader {
    chunks: Receiver<&'static [u8]>,
    ready: Sender<()>,
    _reader_lifetime: Sender<()>,
}

impl Read for SteppedReader {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        let _ = self.ready.send(());
        let Ok(chunk) = self.chunks.recv() else {
            return Ok(0);
        };
        buffer[..chunk.len()].copy_from_slice(chunk);
        Ok(chunk.len())
    }
}

struct ReaderGeneration {
    chunks: Sender<&'static [u8]>,
    ready: Receiver<()>,
    writes: Arc<Mutex<Vec<u8>>>,
    finished: Receiver<()>,
}

impl ReaderGeneration {
    fn start(state: &AppState, id: &str) -> Self {
        let mut pane = crate::state::sample_pane_runtime(id);
        pane.info.kind = PaneKind::Shell;
        let PaneBackend::HostPty(host) = &pane.backend else {
            unreachable!()
        };
        let writes = Arc::new(Mutex::new(Vec::new()));
        *host.writer.lock().unwrap() = Box::new(SharedSink(writes.clone()));
        let backlog = host.backlog.clone();
        let writer = host.writer.clone();
        state.insert_pane(pane).unwrap();
        register_native_input_writer(id, writer);
        let (chunks, input) = mpsc::channel();
        let (started, ready) = mpsc::channel();
        let (lifetime, finished) = mpsc::channel();
        let reader = SteppedReader {
            chunks: input,
            ready: started,
            _reader_lifetime: lifetime,
        };
        start_reader_thread(
            state.clone(),
            id.into(),
            Box::new(reader),
            backlog,
            false,
            None,
        );
        ready.recv_timeout(Duration::from_secs(5)).unwrap();
        Self {
            chunks,
            ready,
            writes,
            finished,
        }
    }

    fn send(&self, bytes: &'static [u8]) {
        self.chunks.send(bytes).unwrap();
        self.ready.recv_timeout(Duration::from_secs(5)).unwrap();
    }
}

impl Drop for ReaderGeneration {
    fn drop(&mut self) {
        let _ = self.chunks.send(b"");
        // The lifetime sender drops after the reader finishes EOF cleanup.
        let _ = self.finished.recv_timeout(Duration::from_secs(5));
    }
}

struct ReaderWorkspace {
    state: AppState,
    root: PathBuf,
    id: String,
}

impl ReaderWorkspace {
    fn new() -> Self {
        let root = protocol_workspace();
        let state = test_state_with_workspace(root.clone());
        let id = root.file_name().unwrap().to_str().unwrap().to_owned();
        Self { state, root, id }
    }
}

impl Drop for ReaderWorkspace {
    fn drop(&mut self) {
        remove_native_input_writer(&self.id);
        let _ = fs::remove_dir_all(&self.root);
    }
}

#[test]
fn a_probe_spanning_replacement_cannot_reply_to_the_new_pty() {
    let scope = ReaderWorkspace::new();
    let (state, id) = (&scope.state, scope.id.as_str());
    let old = ReaderGeneration::start(state, id);
    old.send(b"\x1b]7501;?");
    let new = ReaderGeneration::start(state, id);
    // Retiring the reader eagerly is also valid. If it is still running, wait
    // until it has made its decision about the old probe's terminator.
    if old.chunks.send(b"\x07").is_ok() {
        match old.ready.recv_timeout(Duration::from_secs(5)) {
            Ok(()) | Err(mpsc::RecvTimeoutError::Disconnected) => (),
            Err(err) => panic!("stale reader stalled: {err}"),
        }
    }
    flush_native_host_input(id).unwrap();
    assert!(new.writes.lock().unwrap().is_empty());
    new.send(b"\x1b]7501;?\x07");
    flush_native_host_input(id).unwrap();
    let replies = new.writes.lock().unwrap().clone();
    assert_eq!(
        replies,
        b"\x1b]7501;?:states=idle,working,done,blocked,error:kinds=permission,question,auth\x1b\\"
    );
}

#[test]
fn root_dialog_holds_queued_input_even_when_hooks_say_ready() {
    use crate::turn_queue::{self, SubmitAgentTurnMode, SubmitAgentTurnRequest};
    let scope = ReaderWorkspace::new();
    let (state, id) = (&scope.state, scope.id.as_str());
    let pane = ReaderGeneration::start(state, id);
    let mut agent = sample_remote_agent("group-1");
    agent.id = "dialog-agent".into();
    agent.pane_id = Some(id.to_owned());
    agent.status = AgentStatus::Idle;
    state.insert_agent(agent.clone()).unwrap();
    pane.send(b"\x1b]7501;state=blocked:kind=permission:app=claude-code\x07");
    let prompt = "queued while dialog is open";
    let result = turn_queue::submit_agent_turn(
        state,
        SubmitAgentTurnRequest {
            agent_id: agent.id.clone(),
            data: prompt.into(),
            mode: Some(SubmitAgentTurnMode::Auto),
        },
    )
    .unwrap();
    assert!(result.queued);
    state.set_agent_paused(&agent.id, true).unwrap();
    assert!(!turn_queue::unpause_agent(state, &agent.id).unwrap().sent);
    turn_queue::set_agent_typing(state, &agent.id, true).unwrap();
    assert!(
        !turn_queue::set_agent_typing(state, &agent.id, false)
            .unwrap()
            .sent
    );
    assert!(pane.writes.lock().unwrap().is_empty());
    let queued = state.agent_queued_turns(&agent.id).unwrap();
    assert_eq!(queued.len(), 1);
    assert_eq!(queued[0].text, prompt);

    state
        .set_agent_status(&agent.id, AgentStatus::Running)
        .unwrap();
    pane.send(b"\x1b]7501;state=done\x07\x1b]7501;state=clear\x07");
    assert!(!turn_queue::drain_agent_turn_queue_when_ready(state, &agent.id).unwrap());
    assert!(pane.writes.lock().unwrap().is_empty());
    assert_eq!(state.agent_queued_turns(&agent.id).unwrap().len(), 1);

    state
        .set_agent_status(&agent.id, AgentStatus::Idle)
        .unwrap();
    assert!(turn_queue::drain_agent_turn_queue_when_ready(state, &agent.id).unwrap());
    assert!(!turn_queue::drain_agent_turn_queue_when_ready(state, &agent.id).unwrap());
    assert!(state.agent_queued_turns(&agent.id).unwrap().is_empty());
    assert_eq!(
        pane.writes
            .lock()
            .unwrap()
            .windows(prompt.len())
            .filter(|s| *s == prompt.as_bytes())
            .count(),
        1
    );
}

#[test]
fn historical_program_controls_are_absent_from_replayed_output() {
    let history =
        b"one\x1b]7501;?\x07two\x1b]7501;state=working\x1b\\three\x1b]7577;private\x07four";
    assert_eq!(sanitize_scrollback_replay(history), b"onetwothreefour");
}

/// Set QMUX_PROTOCOL_TEST_CLAUDE to an absolute Claude Code binary and run
/// this ignored test explicitly. The fixture leaves the trust prompt unanswered.
#[test]
#[ignore = "requires explicit QMUX_PROTOCOL_TEST_CLAUDE binary"]
fn installed_claude_negotiates_program_status_on_a_local_pty() {
    let binary = PathBuf::from(
        env::var_os("QMUX_PROTOCOL_TEST_CLAUDE").expect("set QMUX_PROTOCOL_TEST_CLAUDE"),
    );
    assert!(binary.is_absolute());
    let root = protocol_workspace();
    let home = root.join("home");
    let config = home.join(".claude");
    let work = root.join("work");
    fs::create_dir_all(&config).unwrap();
    fs::create_dir(&work).unwrap();
    fs::write(
        config.join(".claude.json"),
        r#"{"hasCompletedOnboarding":true}"#,
    )
    .unwrap();
    let log = root.join("claude-debug.log");
    let state = test_state_with_workspace(root.clone());
    let group = create_group(
        &state,
        serde_json::from_value(json!({"dir":work,"name":"Claude protocol test"})).unwrap(),
    )
    .unwrap();
    let id = root.file_name().unwrap().to_str().unwrap().to_owned();
    let mut spec = shell_spawn_spec(&state, id.clone(), group.id, work, None, false, None).unwrap();
    spec.program = "/usr/bin/env".into();
    spec.args = vec![
        "-i".into(),
        format!("HOME={}", home.display()),
        format!("CLAUDE_CONFIG_DIR={}", config.display()),
        "TERM=xterm-256color".into(),
        "PATH=/usr/bin:/bin".into(),
        "LANG=en_US.UTF-8".into(),
        "DISABLE_AUTOUPDATER=1".into(),
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1".into(),
        "ANTHROPIC_API_KEY=local-fixture".into(),
        "ANTHROPIC_BASE_URL=http://127.0.0.1:1".into(),
        binary.display().to_string(),
        "--debug".into(),
        "--debug-file".into(),
        log.display().to_string(),
    ];
    spec.support_files.clear();
    spec.support_file_fallback = None;
    spawn_pty(&state, spec).unwrap();
    let pane = Pane {
        state,
        id,
        root,
        seq: 0,
        socket: None,
    };
    attach_pane(&pane.state, pane.id.clone()).unwrap();
    // Tests run without a Ghostty window. Simulate only its DA1 response.
    let mut answered = 0;
    wait_until("Claude startup capability and blocked trust dialog", || {
        let bytes = read_pane_scrollback(&pane.root, &pane.id).unwrap();
        let queries = bytes.windows(3).filter(|s| *s == b"\x1b[c").count();
        if queries > answered {
            let writer = pane.state.pane_writer(&pane.id).unwrap().unwrap();
            let mut writer = writer.lock().unwrap();
            for _ in answered..queries {
                writer.write_all(b"\x1b[?62;c").unwrap();
            }
            writer.flush().unwrap();
            answered = queries;
        }
        fs::read_to_string(&log)
            .unwrap_or_default()
            .contains("programStatus=yes (probe: OSC 7501 reply)")
            && at(&pane.records(STATUS), "").is_some_and(|r| {
                r["state"] == "blocked" && r["kind"] == "permission" && r["app"] == "claude-code"
            })
    });
    assert!(answered > 0);
}
