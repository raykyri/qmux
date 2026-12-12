# Terminal and transcript performance

## Reproducing the measurements

Run the following commands at the repository root. The Rust fixtures need the macOS build toolchain. Run them in isolation because the graph benchmark opts into the shared production cache.

```sh
node --import tsx scripts/bench-panes.ts
cargo test --manifest-path src-tauri/Cargo.toml -p qmux bench_panes -- --ignored --nocapture --test-threads=1
```

The TypeScript fixture uses a mix of prompts, delayed tool results, short messages and large code blocks. It reports the median of 11 samples after one warmup. The Rust fixture uses debug test binaries and reports the mean of ten appends to a warm graph with small text turns. Measurements below came from this workspace on Node 26.0.0. The baseline fixture is in commit `8a82bdd1`.

## Initial model and backend measurements

| Operation | 200 turns | 2,000 turns | 10,000 turns |
| --- | ---: | ---: | ---: |
| Original full timeline build | 0.086 ms | 0.397 ms | 1.241 ms |
| Current full timeline build | 0.062 ms | 0.268 ms | 0.831 ms |
| Current incremental projection of one append | 0.006 ms | 0.016 ms | 0.057 ms |
| Original eager copy index | 0.144 ms | 0.713 ms | 3.286 ms |
| Current copy action index with warm eligibility cache | 0.008 ms | 0.131 ms | 0.256 ms |
| Original cached Rust append | 422 µs | 2,508 µs | 12,734 µs |
| Current cached Rust append | 7.5 µs | 6.3 µs | 6.1 µs |

The incremental measurement includes extending the turn array and projecting the changed rows. It excludes the graph overlay, React and DOM work. Copy actions defer the final string assembly until a user requests the text. The Rust measurement excludes the debounced persistence work. A cold graph, new branch, or ID collision still takes the reconciliation path.

The 1,000-event burst took 1.98 ms for one agent and 0.11 ms spread over 50 agents. Each agent keeps up to 200 fallback turns, so shorter per-agent histories require less scanning and copying. The test starts with empty stores. Reading and splitting 10,000 JSONL records took 2.20 ms and the next single-record read took 0.16 ms. Preparing 2.5 MB of replay for a mock receiver took 99 ms. Buffering a 16 MiB startup burst took 2.51 ms.

## Revision-aware graph updates

Each warm graph keeps a chain of up to 256 append records containing a revision and node ID. The webview sends the revision it has already applied. The backend can return an unchanged marker, an ordered list of new nodes, or a snapshot. Replacing a graph starts a new chain. Cache eviction, interrupted chains and structural changes all require a snapshot. Revisions are process-local and never persisted in the webview.

The frontend allows one concurrent read per thread. Dirty events during a read trigger a trailing read. Every reset retires outstanding results, even when the published branch is still a valid prefix. The reset check compares the full agent-owned sequence in the focused branch, including content before the 200-turn fallback window. The store retains the parsed reset until the graph catches up and extends it once per window during longer bursts. Research sessions without graphs keep the bounded fallback only.

A later run of the Node fixture at 10,000 turns measured the following medians.

| Operation | Median |
| --- | ---: |
| Parse and apply a single appended node | 1.56 ms |
| Parse a full graph, select the branch and project its timeline | 20.66 ms |
| Overlay a live window using a warm branch index | 0.003 ms |
| Project one timeline append | 0.064 ms |

The serialized graph contained 7,400,148 characters. The appended node array contained 537 characters before the revision envelope. These operations have different scopes. Applying an append still shallow-copies the node table and the selected branch needs a new index on its next use. The Node fixture excludes Tauri transport, React and rendering.

## WebKit workload

On macOS with a graphical session, run `bash scripts/bench-pane-webkit.sh`. The script builds an isolated production React bundle and opens a temporary WKWebView with synthetic conversations and the application styles. It does not load workspace or terminal data. It checks live following, wheel-scroll position during an append, split width, tab restoration and the number of neighboring surface renders. It also delays cold hydration past the layout settling window, combines history prepends with live output during and after restoration, and checks that a downward wheel gesture at the bottom keeps following a burst. Timing samples are informational. Behavioral failures exit with a nonzero status.

| Starting turns | Mount | Median append | Median frame interval | Resize | Return to tab | Neighbor renders during stream |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| 200 | 64 ms | 2 ms | 17 ms | 3 ms | 31 ms | 0 |
| 1,000 | 125 ms | 4 ms | 17 ms | 11 ms | 108 ms | 0 |

These figures come from one local run. Each size uses 15 timed synchronous appends, alternating prompts and short Markdown responses. The frame interval ends at the next animation callback. Mount, resize and return timings include synchronous React or DOM work and exclude physical presentation. Tab switching reuses the loaded store. Cold hydration and graph fetch latency are additional costs. The 1,000-turn run had 15,242 descendant elements after the stream. These are the original full-history measurements from before windowing.

## Transcript windowing

The default WebKit run executes 12 cases. For a subset or repeated measurements, supply space-separated renderer, turn count and workload triples. Each case gets a fresh Swift process and a nonpersistent WKWebView. The two panes share a synthetic store within each case. The harness uses DOM events and Selection APIs inside that process.

```sh
bash scripts/bench-pane-webkit.sh full:200:text auto:200:text auto:398:text auto:400:text
bash scripts/bench-pane-webkit.sh window:5000:text full:5000:text
bash scripts/bench-pane-webkit.sh full:5000:mixed window:5000:mixed window:10000:text
```

The automatic path uses the number of projected items, including previous conversations. A 200-turn fallback history stays on the full path, while the 1,000-turn mixed fixture projects to 750 items and qualifies for windowing. The 400-item cutoff leaves room above the fallback size. The standalone assistant reader keeps the full renderer.

These local samples include the active transcript and its neighbor at 580 × 740 px. Each row is a single case from the comparison run. The DOM and card counts describe the active transcript at initial mount. The append column is the median of 15 synchronous updates. Every case recorded zero neighboring renders during those updates.

| Turns | Content | Renderer | Initial cards | Initial DOM descendants | Mount | Tab return | Append |
| ---: | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 200 | Text | Auto | 200 | 3,002 | 67 ms | 30 ms | 2 ms |
| 1,000 | Text | Auto | 23 | 375 | 30 ms | 10 ms | 3 ms |
| 1,000 | Mixed | Full | 500 | 8,177 | 163 ms | 87 ms | 4 ms |
| 1,000 | Mixed | Window | 19 | 342 | 31 ms | 13 ms | 5 ms |
| 5,000 | Text | Full | 5,000 | 75,002 | 641 ms | 506 ms | 15 ms |
| 5,000 | Text | Window | 23 | 375 | 36 ms | 11 ms | 4 ms |
| 5,000 | Mixed | Full | 2,500 | 40,877 | 649 ms | 381 ms | 12 ms |
| 5,000 | Mixed | Window | 19 | 342 | 40 ms | 18 ms | 4 ms |
| 10,000 | Text | Window | 23 | 375 | 40 ms | 16 ms | 6 ms |

Across three alternating runs per renderer at 5,000 text turns, median mount went from 617 to 36 ms and median return went from 506 to 11 ms. The windowed mount samples ranged from 36 to 38 ms. At 400 text turns, separate runs measured 85 ms to mount the full timeline and 29 ms in automatic mode.

The text cases sampled at most 36 mounted rows across scroll jumps at 1,000, 5,000 and 10,000 turns. This excludes interaction exceptions. Find for a single offscreen message took 171 ms on the full 5,000-turn pane and 967 ms on the windowed pane, including 120 ms of debounce. The longest sampled animation interval during that windowed search was 34 ms. At 10,000 turns Find took 1,750 ms. Broad queries can retain many matching rows. Select All and keyboard traversal can mount the full document until selection or focus leaves.

Behavioral checks cover delayed hydration, simultaneous prepend and append, scroll restoration near the start and in the middle, live following, resizing, ordered scrolling, arrow navigation, reverse selection, Select All, a selection-based branch with full parent history, Tab traversal mode, late height changes above the anchor, offscreen Find, regex stepping, focus retention and release, tool expansion, prompt and tag expansion, same-ID replacement, a tall reply, sticky positioning, a table, the floating composer and the split queue. See [the scenario code](../scripts/check-pane-interactions.ts) for workload-specific checks. Failures exit nonzero. Timings vary with system load and are informational.

The host samples specific scroll positions and frame intervals. It does not establish continuous frame delivery, physical trackpad behavior, system clipboard or accessibility routing, real image and diagram loads, process memory or native terminal behavior. The [design plan](transcript-virtualization.md) lists additional coverage goals.

## Development traces and verification boundaries

Load a development webview with `?pane-perf=1`. Inspect `window.qmuxPanePerformance` in Web Inspector. Samples include React subtree durations, terminal render attempts, native layout submissions, and two-animation-frame estimates for activation and streamed appends. The array holds at most 4,000 samples. A count greater than one indicates coalesced events. Only pane or agent identifiers and timing data are recorded.

For a repeatable live check, start two split sessions, clear the array, stream into one session, then switch tabs and resize a split. Compare the IDs on render and layout samples against the active session. Measure process memory and native keystroke-to-echo latency separately with the actual terminal attached. The isolated WKWebView fixture does not start Ghostty, launch agents or measure process memory.
