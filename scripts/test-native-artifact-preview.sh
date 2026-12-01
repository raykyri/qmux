#!/usr/bin/env bash
set -euo pipefail
# Optionally set QMUX_ARTIFACT_FIXTURE_PATH to an audit report using
# #findingList article. Its path stays local; the runner prints the rendered count.
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [[ "$(uname -s)" != Darwin ]]; then
  echo "Artifact preview fixtures require macOS WKWebView." >&2
  exit 1
fi
cargo test --manifest-path "$repo_root/src-tauri/Cargo.toml" --package qmux \
  native_artifact_preview_compatibility_and_isolation -- --ignored --nocapture
