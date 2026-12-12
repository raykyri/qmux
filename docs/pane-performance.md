# Terminal and transcript performance

## Reproducing the measurements

Run the following commands at the repository root. The Rust fixtures need the macOS build toolchain. Run them in isolation because the graph benchmark opts into the shared production cache.

```sh
node --import tsx scripts/bench-panes.ts
cargo test --manifest-path src-tauri/Cargo.toml -p qmux bench_panes -- --ignored --nocapture --test-threads=1
```

The TypeScript fixture uses a mix of prompts, delayed tool results, short messages and large code blocks. It reports the median of 11 samples after one warmup. The Rust fixture uses debug test binaries and reports the mean of ten appends to a warm graph with small text turns. Measurements below came from this workspace on Node 26.0.0. The baseline fixture is in commit `8a82bdd1`.

## Results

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

## Remaining costs and verification boundaries

The 10,000-turn graph overlay took 0.43 ms. Parsing a serialized graph, selecting its focused branch, and reprojecting it took 18.59 ms in the isolated run and 54.75 ms under concurrent test load. Full graph refreshes are still expensive. Prefix validation and shallow array copying also grow with history length. A large transcript still mounts all displayed rows.

The deterministic tests cover identity reuse, event batching, generation changes, delayed tool calls, viewport restoration, geometry deduplication, keyboard policy and replay retries. The command-line runs do not measure WebKit paint time, process memory, Ghostty input latency, or actual pane switching. Timing results are informational and depend on machine load.
