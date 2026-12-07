# Terminal program status and resume in qmux

This design covers local PTYs. The OSC 7501 responder, OSC 7577 record store and recovery integration are pending implementation.

## Status and automatic prompt dispatch

Use the current OSC 7501 root record for the pane's displayed activity. Show child records independently. Root clear restores the hook-derived display. Hooks retain session identity, turn tracking, and authority to declare the agent ready for another prompt.

A current root `blocked` record holds automatic prompt delivery. This matters when Claude displays a permission dialog while the last hook still says idle. An automatic submit queues the turn. Enqueue, unpause and typing-clear must all recheck the hold when claiming a turn for delivery. Keep the turn in the queue without writing prompt bytes or Return to the PTY. When the block goes away, the existing dispatch rules still apply. OSC `done`, `idle`, and `clear` cannot authorize a send. A ready hook with all holds cleared can release the queued turn once.

Apply the 256-record cap by evicting the least recently updated record, including when it is the root. Eviction removes one record. Descendants survive and resolve their effective `app` from the nearest surviving ancestor. Explicit subtree clear removes descendants even when the named ancestor has already been evicted. [OSC 7501 specification](https://www.superlogical.com/rex/docs/build/program-status)

## Probe replies across PTY replacement

Capture the ordered input writer and PTY generation when the live reader starts. Handle a complete 7501 probe before forwarding a following DA1 to the renderer. Consume the probe so there is one responder. Buffered history and replay produce no replies.

A replacement process can reuse the same pane ID. Retire the original reader's partial frames and queued replies with its PTY. If the original writer disappears, discard its pending reply. A lookup by pane ID at that point could deliver protocol bytes as keyboard input to the new foreground program. The replacement reader negotiates independently.

## One resume decision per pane

Enable a fresh OSC 7577 token by default for eligible local shell panes. Use built-in trust rules for supported agents and opt-in rules for other programs. Adapter consumption also defaults to preferring validated, trusted 7577 records. Adapter emission for interoperability is independently configurable.

Both shell-pane and managed-agent recovery consult the same selection step before launching anything. For the owner being restored, prefer the validated record, then use an eligible adapter fallback if the record is unavailable. Honor owner-specific clears and policy refusals, including when selecting a fallback. Consume the competing candidates for that recovery attempt and launch once. A failed launch must not trigger a second command from the other source.

When the selected program is a managed agent, preserve its existing qmux agent ID, supervision and credential handling. Preserve trusted restrictions in the selected argv. A Pi started with `--no-extensions` must retain that restriction when both a validated report and a session-only adapter hint exist. Rebind the accepted record to the new foreground process so that exiting it retires the record while its parent shell remains open. [OSC 7577 specification](https://www.superlogical.com/rex/docs/build/program-resume)

The [PTY acceptance suite](../src-tauri/src/pty/tests/program_protocols.rs) covers these decisions and the record lifetime, malformed input and PTY replacement cases.
