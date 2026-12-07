#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../src-tauri"
cargo build --locked -p qmux --bin qmux
cargo build --locked -p qmux-cli --example program_protocol_fixture
options=(--include-ignored)
if [[ -z "${QMUX_PROTOCOL_TEST_CLAUDE:-}" ]]; then
  options+=(--skip installed_claude_negotiates_program_status_on_a_local_pty)
fi
cargo test --locked -p qmux --bin qmux program_protocol -- "${options[@]}"
