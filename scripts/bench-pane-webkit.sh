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
swift scripts/bench-pane-webkit.swift "$scratch/index.html"
