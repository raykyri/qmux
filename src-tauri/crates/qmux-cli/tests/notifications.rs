use serde_json::Value;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::process::Command;
use std::time::{Duration, Instant};

#[test]
fn both_aliases_send_event_names_as_user_notifications() {
    let socket = std::env::temp_dir().join(format!("qmux-notify-{}.sock", std::process::id()));
    let listener = UnixListener::bind(&socket).unwrap();
    listener.set_nonblocking(true).unwrap();
    for command in ["notify", "send"] {
        let mut child = Command::new(env!("CARGO_BIN_EXE_qmux-cli"))
            .args([command, "--tone", "success", "Stop"])
            .env("QMUX_SOCK", &socket)
            .env("QMUX_TOKEN", "pane-token")
            .env_remove("QMUX_REMOTE")
            .spawn()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut stream = loop {
            match listener.accept() {
                Ok((stream, _)) => break stream,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    assert!(child.try_wait().unwrap().is_none() && Instant::now() < deadline);
                    std::thread::sleep(Duration::from_millis(10));
                }
                Err(e) => panic!("{e}"),
            }
        };
        stream.set_nonblocking(false).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();
        let mut line = String::new();
        BufReader::new(&stream).read_line(&mut line).unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(request["command"], "notification.send");
        assert_eq!(request["token"], "pane-token");
        assert_eq!(request["payload"]["body"], "Stop");
        assert_eq!(request["payload"]["tone"], "success");
        stream.write_all(b"{\"ok\":true,\"data\":{}}\n").unwrap();
        assert!(child.wait().unwrap().success());
    }
    std::fs::remove_file(socket).unwrap();
}

#[test]
fn retired_plugin_commands_cannot_start_the_desktop_app() {
    for command in ["cursor-notify", "muse-notify"] {
        let output = Command::new(env!("CARGO_BIN_EXE_qmux-cli"))
            .args([command, "Stop"])
            .env_remove("QMUX_ENV")
            .output()
            .unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(String::from_utf8_lossy(&output.stderr).contains("unknown qmux command"));
    }
}

#[test]
fn plugin_hooks_without_a_binding_exit_quietly() {
    for adapter in ["cursor", "muse"] {
        let output = Command::new(env!("CARGO_BIN_EXE_qmux-cli"))
            .args(["hook", "Stop", "--adapter", adapter, "/dev/null"])
            .env_remove("QMUX_ENV")
            .output()
            .unwrap();
        assert!(output.status.success());
        assert!(output.stderr.is_empty() && output.stdout.is_empty());
    }
}
