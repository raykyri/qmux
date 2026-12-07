# Local terminal status and session restore

## See what a program is waiting for

Programs in a local qmux PTY can report OSC 7501 activity, including permission prompts, questions and sign-in requests. The sidebar and menu bar use the root record. Open the pane details to see messages, progress and individual child records. Scripts can run `qmux pane program-status <pane-id>` or call `pane.programStatus` on the control socket. Read the snapshot on a `pane.program_status` event. [Program status specification](https://www.superlogical.com/rex/docs/build/program-status)

A blocked root holds automatic prompt delivery, including the default composer shortcut. An explicit manual send remains available. Hooks own the agent session, transcript, turn and readiness. A ready hook received during a block can release the queued turn once the dialog clears and the other delivery conditions hold. Without an active root report, qmux displays the hook state.

The PTY reader handles a capability probe before a subsequent DA1 query reaches the renderer. A reply stays with the PTY that sent the probe. Startup history is display-only. Bash and Zsh prompt markers clear transient working and blocked records. The table holds up to 256 records, evicting the least recently updated. Children can survive an eviction and inherit the nearest surviving ancestor's app. Explicit clear removes the addressed subtree.

## Resume a program after restarting qmux

Local shell and agent PTYs get a new `OSC7577_TOKEN` on each launch. A program can use it to authenticate its restore command. qmux checks the owner process, terminal, timestamp, executable, arguments and directory before keeping a record. It writes accepted commands to a private cache under the workspace's `.qmux/program-resume` directory. The pane details and `qmux pane program-resume-records <pane-id>` expose a redacted summary. Socket clients can call `pane.programResumeRecords` and refresh on `pane.program_resume_changed`. [Program resume specification](https://www.superlogical.com/rex/docs/build/program-resume)

During restart, qmux selects at most one foreground command. It prefers an eligible ancestor over its descendant. Adapter-managed panes prefer the validated record and can fall back to the existing adapter session hint. An owner-specific refusal can suppress a fallback. The user's Bash or Zsh runs its startup files and starts a one-time restore helper. The helper passes the validated arguments directly to the executable. A failed launch leaves the shell available. Remote and tmux panes continue to use their existing recovery paths.

The built-in policies cover interactive restore forms for Claude, Codex, Pi, OpenCode, Grok, Cursor, Devin, Muse and Antigravity. Acceptance depends on the installed executable and the exact arguments. Other programs need an explicit rule. On macOS, qmux can also emit a Claude resume report from its SessionStart hook for supported local launches. This setting is independent of consuming native reports.

### Configuration

Set `adapters.programResume` in the qmux configuration. These are the default settings.

```json
{
  "enabled": true,
  "preferValidated": true,
  "emit": false,
  "disabledAdapters": [],
  "piProfileDirs": [],
  "customRules": []
}
```

Set `enabled` to false to use existing adapter recovery without advertising OSC 7577. Set `preferValidated` to false to prefer adapter recovery for managed agents while consuming eligible reports for other shell jobs. Entries in `disabledAdapters` turn off the corresponding built-in rule. A refusal for the bound owner can suppress its session fallback. Set `emit` to true to enable Claude hook reporting. Use `piProfileDirs` for additional trusted absolute Pi profile directories. Profiles can load extensions. Each custom rule specifies an absolute executable and literal arguments, optionally scoped to a directory. This example enables lazygit within one directory tree.

```json
{
  "customRules": [
    {
      "executable": "/opt/homebrew/bin/lazygit",
      "args": [],
      "directory": "/Users/me/Code"
    }
  ]
}
```

## Verification

Run `npm run test:terminal-protocols` to build the native test program and exercise the reader, queue, store and restart paths. To include a real Claude startup, set `QMUX_PROTOCOL_TEST_CLAUDE` to the absolute path of the installed binary. This test opens a disposable PTY and leaves the folder-trust question unanswered. It simulates the renderer's DA1 reply and checks Claude's capability log and qmux's live record.
