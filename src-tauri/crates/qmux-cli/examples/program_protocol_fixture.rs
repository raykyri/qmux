//! Native test double copied to a private path named "pi" by the OSC acceptance
//! tests. A script's interpreter would give the owner a different process image.
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::fs::OpenOptions;
use std::io::{self, BufRead, Write};

fn main() {
    let program = std::env::current_exe().unwrap();
    let args: Vec<String> = std::env::args().skip(1).collect();
    let pid = std::process::id();
    std::fs::write(
        program.with_file_name(format!("args-{pid}")),
        serde_json::to_vec(&args).unwrap(),
    )
    .unwrap();
    let mut launches = OpenOptions::new()
        .create(true)
        .append(true)
        .open(program.with_file_name("launches"))
        .unwrap();
    writeln!(launches, "{pid}").unwrap();
    assert_eq!(
        &args[..2],
        ["--session", "a6802199-84ab-4591-8085-5c51128fb235"]
    );
    assert!(args.len() == 2 || args[2..] == ["--no-extensions"]);
    let argv = std::iter::once(program.to_str().unwrap())
        .chain(args.iter().map(String::as_str))
        .map(|arg| STANDARD.encode(arg))
        .collect::<Vec<_>>()
        .join(",");
    let token = std::env::var("OSC7577_TOKEN").ok();

    let mut out = io::stdout().lock();
    writeln!(out, "fixture-ready").unwrap();
    out.flush().unwrap();
    for line in io::stdin().lock().lines() {
        let request: Value = serde_json::from_str(&line.unwrap()).unwrap();
        if request["exit"] == true {
            break;
        }
        if let Some(output) = request["output"].as_str() {
            out.write_all(output.as_bytes()).unwrap();
        }
        if let Some(updates) = request["resume"].as_array() {
            let token = token.as_deref().expect("missing OSC7577_TOKEN");
            for update in updates {
                let time = update["time"].as_i64().unwrap();
                let record = if update["clear"] == true {
                    "clear=1".into()
                } else {
                    format!("argv={argv}")
                };
                let body = format!("pid={pid}:time={time}:{record}");
                let mac = Sha256::digest(format!("{body}:{token}"));
                write!(out, "\x1b]7577;{body}:mac={mac:x}\x1b\\").unwrap();
            }
        }
        // Only emitted after the preceding reports. Rust waits for the PTY
        // reader to consume this marker before inspecting a record snapshot.
        writeln!(out, "fixture-ack-{}.", request["seq"].as_u64().unwrap()).unwrap();
        out.flush().unwrap();
    }
}
