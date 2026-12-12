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

These figures come from one local run. Each size uses 15 timed synchronous appends, alternating prompts and short Markdown responses. The frame interval ends at the next animation callback. Mount, resize and return timings include synchronous React or DOM work and exclude physical presentation. Tab switching reuses the loaded store. Cold hydration and graph fetch latency are additional costs. The 1,000-turn run had 15,242 descendant elements after the stream. Mounting the full history remains the largest measured WebKit cost. Any windowing experiment needs to preserve DOM search, range selection, sticky messages and scroll restoration.

## Development traces and verification boundaries

Load a development webview with `?pane-perf=1`. Inspect `window.qmuxPanePerformance` in Web Inspector. Samples include React subtree durations, terminal render attempts, native layout submissions, and two-animation-frame estimates for activation and streamed appends. The array holds at most 4,000 samples. A count greater than one indicates coalesced events. Only pane or agent identifiers and timing data are recorded.

For a repeatable live check, start two split sessions, clear the array, stream into one session, then switch tabs and resize a split. Compare the IDs on render and layout samples against the active session. Measure process memory and native keystroke-to-echo latency separately with the actual terminal attached. The isolated WKWebView fixture does not start Ghostty, launch agents or measure process memory.
