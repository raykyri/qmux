#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
node_modules/.bin/esbuild scripts/bench-pane-webkit.tsx --bundle --outfile="$scratch/bench.js" \
  --jsx=automatic --define:import.meta.env.DEV=false --define:process.env.NODE_ENV='"production"' \
  --loader:.woff2=dataurl --loader:.woff=dataurl --loader:.ttf=dataurl --loader:.svg=dataurl \
  --external:/fonts/* --external:/assets/* --external:/icons/* --log-level=error
cat > "$scratch/index.html" <<'HTML'
<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="bench.css">
<div id="root" style="display:flex"></div>
<script>window.onerror = msg => window.webkit.messageHandlers.result.postMessage("ERROR " + msg)</script>
<script src="bench.js"></script>
HTML
swiftc scripts/bench-pane-webkit.swift -o "$scratch/host"
if [[ $# -eq 0 ]]; then
  set -- full:200:text auto:200:text full:1000:text window:1000:text auto:1000:text \
    full:1000:mixed window:1000:mixed window:5000:text full:5000:text \
    full:5000:mixed window:5000:mixed window:10000:text
fi
for scenario in "$@"; do
  "$scratch/host" "$scratch/index.html" "$scenario"
done
