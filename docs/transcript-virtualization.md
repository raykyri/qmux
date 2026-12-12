# Transcript virtualization plan

Keep the complete conversation model and mount a moving window of rendered messages in long transcripts. Limit the first release to the transcript pane. Keep short conversations and the standalone assistant reader on the full renderer. Leave Ghostty, graph storage, hydration and transcript export unchanged.

## Implementation status

The pane now chooses windowing at 400 projected items. Short panes keep the full renderer. A short pane that grows across the threshold switches when the tail is visible and focus, selection and open controls allow a remount. The decision sticks for that binding. A forced renderer is available to the [isolated comparison](pane-performance.md#transcript-windowing).

The implementation uses scoped row anchors, normal-flow spacers and a batched cumulative height index. Range lookup is logarithmic. Measurement batches and projection changes rebuild cumulative offsets in linear time. The model and copy index still cover the full conversation. A single large message still incurs its own rendering cost.

Find uses the real row renderer in batches of 128 projected items per animation frame. The original full-mount fallback stalled the main thread on a 5,000-turn query. Batching lets the webview handle input between chunks, at the cost of waiting for the scan before displaying the match count. Matching rows stay mounted while results are live, up to the existing 2,000-match limit. Native text selection keeps the selected span mounted. Tab traversal and Select All can temporarily mount the entire document.

The sections below record the original plan. The [verification notes](pane-performance.md#transcript-windowing) distinguish the cases covered by the standalone host from remaining native and profiling work.

## Why this boundary

The existing [WebKit fixture](../scripts/bench-pane-webkit.tsx) mounts two real React surfaces in a separate AppKit process. A run on the current stack took 133 ms to mount 1,000 turns and 107 ms to return to that tab. Median synchronous append time was 4 ms, with zero neighboring surface renders. The first priority is opening, switching and resizing long conversations.

A separate one-run probe in the same host measured initial layout before streaming. The text workload alternates short prompts and Markdown responses. The mixed workload uses the [model benchmark's](../scripts/bench-panes.ts) tools, delayed results and 500-line code blocks. The resize column includes forcing layout after changing pane width from 580 to 390 pixels. These numbers are observations, not release thresholds.

| Workload | Turns | Projected items | Message cards | DOM descendants | Mount | Resize |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Text | 200 | 200 | 200 | 3,002 | 58 ms | 3 ms |
| Mixed | 200 | 150 | 100 | 1,637 | 30 ms | 2 ms |
| Text | 1,000 | 1,000 | 1,000 | 15,002 | 126 ms | 11 ms |
| Mixed | 1,000 | 750 | 500 | 8,177 | 99 ms | 21 ms |
| Text | 5,000 | 5,000 | 5,000 | 75,002 | 558 ms | 58 ms |
| Mixed | 5,000 | 3,750 | 2,500 | 40,877 | 404 ms | 53 ms |

The mixed 5,000-turn timeline was 1,328,262 pixels tall. A fixed height per turn would give poor estimates for both navigation and restoration. One projected item can merge several turns, emit activity without a card, or render a card followed by multiple siblings.

## 1. Build the comparison first

Extend [the existing runner](../scripts/bench-pane-webkit.sh) and [Swift host](../scripts/bench-pane-webkit.swift). Keep the real production React bundle, application CSS, isolated data store and synthetic agents. Drive the fixture with code in the test process. Return structured results and a nonzero exit for behavioral failures. No desktop automation, user sessions or live Tauri commands are needed.

- Run the same deterministic scenarios in forced full, forced windowed and automatic modes. Keep the override in the fixture. Use a fresh webview per large case, with a separate timeout and a case identifier for failures.
- Share pure fixture generators with the Node benchmark. Cover short text, tools and code, repeated message keys in different history sections, long prompts, tables, late image and diagram sizing, hidden tags, delayed tool results and one very tall message. Bundle local assets for reproducible layout.
- Replace assertions that every turn has a mounted card with checks of logical order, expected visible identities, total item count and reachable endpoints. Record peak mounted rows from the first commit to catch a full mount followed by trimming. Compare text, actions, visible row order and relative offsets against the full renderer at the same logical anchor.
- Exercise the real scroll capture and save callbacks through a small in-memory host. The current hard-coded 150 px target alone cannot validate a capture and restore round trip. Include split and compact panes, expanded mode, floating composer, queue split and a neighboring surface.
- Use explicit readiness checks for graph publication, target mounting and stable geometry, with timeouts. Keep deliberate delays for race reproduction. On failure, record the seed, viewport mode, expected anchor, mounted range and recent scroll and measurement events.

**Exit check.** The full renderer passes the existing races and the new behavioral cases. Collect repeatable baseline distributions before changing production rendering.

## 2. Separate row identity and geometry from React

Use [useTimelinePresentation](../src/domains/transcript/useTimelinePresentation.ts) and [TranscriptTimeline](../src/domains/transcript/components/TranscriptTimeline.tsx) as the boundary. Retain full section arrays for grouping, timestamps, assistant copy runs, fork eligibility and absolute action indices. Render only the requested section ranges. Avoid rebuilding the full list or walking all messages on a scroll event.

- Namespace each item by transcript binding, current or historical section, and message key. Keep `item.key` unchanged for existing actions. Track the original logical index and source turn IDs. A reused positional ID after a destructive reset must invalidate obsolete measurements and disclosure state.
- Give dividers, activity-only items, context labels and timestamp footers explicit layout ownership. Measure the rendered roots of an item, including spacing. The markup in [MessageRow](../src/domains/transcript/components/MessageRow.tsx) uses sibling elements. Preserve the direct-child layout, compact sticky card and expanded table width in [transcript.css](../src/styles/features/transcript.css). Account for the 5 px flex gap, negative margins and zero-height hidden items exactly once.
- Start with per-kind height estimates and a cumulative height index with binary range lookup. Reuse the tested search approach in [JournalPane](../src/components/research/JournalPane.tsx). Update measurements in batches with one ResizeObserver per pane. Keep a key-to-index map, append cheaply, and invalidate heights on width, font, layout or content changes. Bound cache lifetime to the retained session. Profile batched corrections before adding a more complex index.
- Unit-test the index against a linear reference with randomized heights, zero-size runs, tall rows, gaps, prepends, appends, removals, width changes and same-ID replacements. Verify that a delayed result changing an earlier row invalidates that row.

**Exit check.** The full renderer still produces the same messages and action targets. The index can locate an arbitrary logical item without mounting its predecessors.

## 3. Window the renderer and unify scroll ownership

Start behind an internal switch with roughly one viewport of overscan above and below. Tune it using fast-scroll traces. Use normal-flow spacers for omitted ranges. Keep the loader, composer clearance, thinking indicator and bottom sentinel in their existing locations. Seed the first render at the saved anchor or the tail. A cold open must never create the full message DOM first.

Keep range updates local to the timeline. Coalesce scroll reads per animation frame and publish a new range only when the mounted set changes. Ignore observer callbacks for retired bindings and recycled content. Measure exceptionally tall rows separately. A single large Markdown block can still dominate the frame even when only one row is mounted.

Keep [useTranscriptViewport](../src/domains/transcript/useTranscriptViewport.ts) as the sole owner of scroll corrections. Geometry reports measurements and proposed offsets. Replace the separate [prepend adjustment](../src/domains/transcript/components/PreserveHistoryPosition.tsx) on the windowed path so a prepend cannot be compensated twice.

- While following or jumping, mount the tail and maintain the physical end as heights resolve. Distinguish actual upward movement from growth, resize and the pane's own corrections.
- While reading, capture the first visible normal-flow item and its signed pixel offset. Preserve that point across changes above it and ignore growth beneath it. Save the section and item key, source turn fallback and existing absolute offset alongside `atEnd` and `stuck`. Restore the exact offset for a reader near the end.
- Wait for history readiness, mount the estimated destination, then correct from measured geometry before paint. Cancel stale work on rebind, gesture or jump. If a key disappears, try a surviving source turn or nearby item in the same binding, then clamp the old offset. Preserve the existing cold-load and simultaneous prepend/append protections.
- Keep the compact sticky candidate mounted in its natural position without mounting intervening rows. Preserve the existing 40% fit rule and remeasure on composer changes. Use logical user-message positions for arrow navigation, mounting and correcting the destination. Keep the current cursor and final jump behavior.

**Exit check.** Test the first, middle and last viewport, flings in both directions, scrollbar jumps, width changes mid-scroll, delayed hydration, appends during restore, simultaneous prepend and append, and repeated tab switches. Check for blank frames, oscillating corrections and scroll changes after the reader takes control.

## 4. Preserve interactions across unmounts

These are rollout requirements. A fast scrolling demo alone is insufficient.

- **Find.** [DomSearchBar](../src/components/DomSearchBar.tsx) scans rendered text nodes and keeps live DOM ranges. For the first version, temporarily mount the full timeline for an active query before collecting ranges. Preserve the current match or visible anchor when returning to windowed mode. Reuse case, regex, collapsed-content, match-cap and highlight behavior. Measure first-search cost separately. If full mounting stalls interaction, keep automatic rollout disabled for affected sizes until a chunked search implementation passes the same tests.
- **Selection and focus.** Preserve the contiguous native selection during drag and autoscroll, including intermediate rows. Keep focused controls and active popover anchors mounted. Cover reverse selections, plain copy, Select All, keyboard traversal across a window edge, closing menus, focus restoration and side-branch quotes. Provide a full-render path for whole-document selection and accessible reading. Release extra rows after the interaction ends. Test both selection and focus independently of whether side branches are enabled.
- **Row state.** Store expanded tool groups, thinking, raw payloads, tagged instructions and long prompts by scoped row and disclosure key while the pane is mounted. Discard obsolete state on replacement. Re-measure on remount and after late Markdown, font and image layout. Verify that copy, handoff, branch and fork actions use the full logical sequence even at window edges.

Use DOM Range and Selection APIs for deterministic checks. Exercise native editing commands through the isolated host where feasible. Synthetic events alone cannot establish physical trackpad behavior, VoiceOver navigation or Ghostty first-responder routing. Keep those limitations explicit.

**Exit check.** Seek a match outside the mounted window, step across a section boundary, then close Find and retain the chosen message. Compare selected text and copied assistant runs with the full renderer. Scroll open disclosures out of range and back. Confirm retired DOM ranges and action anchors are released when switching sessions.

## 5. Measure and enable gradually

Run the standalone app at 200, 1,000 and 5,000 turns, plus a 10,000-turn windowed stress case. Alternate full and windowed runs after warmup. Compare cold mount, warm return, time to the correct visible anchor, resize, append, frame intervals during fast scrolling, peak mounted elements and retained measurements after repeated switches. Report search and selection fallback costs separately. Keep correctness assertions independent of machine speed.

Proposed release checks, subject to baseline variance:

- Preserve the existing 1 px settled reading-anchor tolerance, 3 px live-tail tolerance and zero neighboring renders during a stream.
- No missing, duplicated or misordered content at window edges. For the same viewport and repeating workload, mounted row count should plateau from 1,000 to 10,000 turns outside explicit interaction exceptions.
- Target at least 50% lower median mount and warm-return times at 5,000 text turns. Compare mixed content separately. Reject a material regression in short-pane latency, append responsiveness or scroll smoothness.
- Keep automatic enablement off until behavior passes in both modes. Choose the crossover using projected item count and measured cost, with a stable threshold to avoid switching repeatedly during streaming. Retain the full renderer for fallback.

The first implementation milestone is the comparison harness and an unchanged full renderer. It gives every later change a reproducible reference and a way to distinguish a faster pane from one that silently omitted content.
