// Included inside file_server::tests so the native fixture exercises the real
// server, capability resolution, response transformations, and generated CSP.
#[cfg(target_os = "macos")]
#[test]
#[ignore = "requires a graphical macOS session, Swift, and loopback sockets"]
fn native_artifact_preview_compatibility_and_isolation() {
    let base = std::env::temp_dir().join(format!("qmux-native-artifact-{}", std::process::id()));
    let first = base.join("first");
    let second = base.join("second");
    std::fs::create_dir_all(&first).unwrap();
    std::fs::create_dir_all(&second).unwrap();
    let html = include_str!("nativeArtifactPreview.html");
    std::fs::write(first.join("index.html"), html).unwrap();
    std::fs::write(second.join("index.html"), html).unwrap();
    std::fs::write(first.join("data.json"), r#"{"answer":42}"#).unwrap();
    std::fs::write(first.join("module.mjs"), "export default 42;").unwrap();
    std::fs::write(first.join("worker.js"), "fetch('http://127.0.0.1:' + location.port + '/forbidden', {mode:'no-cors'}).then(()=>postMessage('escaped'),()=>postMessage('blocked'));").unwrap();
    std::fs::write(
        first.join("sw.js"),
        "self.addEventListener('fetch',()=>{});",
    )
    .unwrap();
    std::fs::write(first.join("private.txt"), "neighbor secret").unwrap();
    let state = test_state(&base, &base, "native-artifact");
    let info = start_file_server(state.clone()).unwrap();
    state.set_file_server(info.port);
    let source_a = first.join("index.html").canonicalize().unwrap();
    let source_b = second.join("index.html").canonicalize().unwrap();
    let token_a = state
        .bundle_file_preview_token("native-artifact", &source_a, &first)
        .unwrap();
    let token_b = state
        .strict_file_preview_token("native-artifact", &source_b)
        .unwrap();
    let token_loose = state
        .strict_file_preview_token("native-artifact", &source_a)
        .unwrap();
    let url_a = file_url(info.port, &token_a, &source_a);
    let url_b = file_url(info.port, &token_b, &source_b);
    let url_loose = file_url(info.port, &token_loose, &source_a);
    let report_url = std::env::var_os("QMUX_ARTIFACT_FIXTURE_PATH").map(|path| {
        let path = PathBuf::from(path).canonicalize().unwrap();
        let token = state
            .strict_file_preview_token("native-artifact", &path)
            .unwrap();
        format!(
            "{}?qmux-native-report=1",
            file_url(info.port, &token, &path)
        )
    });
    let expected_cases = if report_url.is_some() { 5 } else { 4 };
    // ATS is enforced for app bundles, but not the Swift interpreter. Match
    // the shipped app's plist so localhost transport regressions cannot hide.
    let contents = base.join("ArtifactPreviewProbe.app/Contents");
    std::fs::create_dir_all(contents.join("MacOS")).unwrap();
    let plist = include_str!("../src-tauri/Info.plist").replacen(
        "<dict>",
        "<dict><key>CFBundleExecutable</key><string>probe</string>\
         <key>CFBundleIdentifier</key><string>app.qmux.artifact-preview-probe</string>\
         <key>CFBundlePackageType</key><string>APPL</string>",
        1,
    );
    std::fs::write(contents.join("Info.plist"), plist).unwrap();
    let executable = contents.join("MacOS/probe");
    let compiled = std::process::Command::new("swiftc")
        .args([
            "-module-cache-path",
            std::env::temp_dir()
                .join("qmux-native-artifact-swift-cache")
                .to_str()
                .unwrap(),
        ])
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../tests/nativeArtifactPreview.swift"
        ))
        .arg("-o")
        .arg(&executable)
        .output()
        .unwrap();
    assert!(
        compiled.status.success(),
        "native fixture compilation failed: {}",
        String::from_utf8_lossy(&compiled.stderr)
    );
    let mut command = std::process::Command::new(executable);
    command
        .arg(format!("{url_a}?case=seed"))
        .arg(format!("{url_b}?case=isolated"))
        .arg(format!("{url_a}?case=bundle"))
        .arg(format!("{url_loose}?case=loose"));
    if let Some(url) = report_url {
        command.arg(url);
    }
    let output = command.output().unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    println!("{stdout}");
    assert!(
        output.status.success(),
        "native fixture failed:\n{stdout}\n{stderr}"
    );
    assert!(
        stdout.contains(&format!("PASS {expected_cases} artifact cases")),
        "{stdout}\n{stderr}"
    );
    let _ = std::fs::remove_dir_all(base);
}
