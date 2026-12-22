import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ForkRecovery } from "../lib/api";
import type { PaneInfo } from "../types";
import { Button, Dialog, DialogActions, DialogRoot, DialogTitle } from "./ui";

interface MissingDirectory {
  missingForkDirectory: string;
  sourceId: string;
  worktree: boolean;
  canCreate: boolean;
  message: string | null;
}

function isMissingDirectory(error: unknown): error is MissingDirectory {
  return !!error && typeof error === "object" && "missingForkDirectory" in error &&
    typeof error.missingForkDirectory === "string" && "sourceId" in error &&
    typeof error.sourceId === "string";
}

type Choice = ForkRecovery["action"] | null;

// Keep the caller's original launch options (including message anchors and
// worktree names) across the native picker and any recoverable errors.
export function useForkRecovery() {
  const [missing, setMissing] = useState<MissingDirectory | null>(null);
  const [busy, setBusy] = useState(false);
  const launching = useRef(false);
  const pending = useRef<((choice: Choice) => void) | null>(null);
  const chooseButton = useRef<HTMLButtonElement>(null);

  const choose = useCallback((choice: Choice) => {
    const resolve = pending.current;
    pending.current = null;
    resolve?.(choice);
  }, []);
  useEffect(() => () => choose(null), [choose]);
  useLayoutEffect(() => {
    if (missing && !busy) chooseButton.current?.focus();
  }, [missing, busy]);

  const runWithForkRecovery = useCallback(async (
    launch: (recovery?: ForkRecovery) => Promise<PaneInfo>,
  ) => {
    if (launching.current) return null;
    launching.current = true;
    let recovery: ForkRecovery | undefined;
    try {
      for (;;) {
        try {
          return await launch(recovery);
        } catch (error) {
          if (!isMissingDirectory(error)) throw error;
          setMissing(error);
          setBusy(false);
          const action = await new Promise<Choice>((resolve) => { pending.current = resolve; });
          if (!action) return null;
          setBusy(true);
          recovery = { action, sourceId: error.sourceId, path: error.missingForkDirectory };
        }
      }
    } finally {
      launching.current = false;
      setMissing(null);
      setBusy(false);
    }
  }, []);

  const dismiss = () => choose(null);
  const dialog = missing && (
    <DialogRoot className="fork-directory-backdrop" onDismiss={dismiss} dismissDisabled={busy}>
      <Dialog aria-labelledby="fork-directory-title" aria-describedby="fork-directory-path fork-directory-help" aria-busy={busy}>
        <DialogTitle id="fork-directory-title">Original working directory unavailable</DialogTitle>
        <p id="fork-directory-path" style={{ overflowWrap: "anywhere" }}>{missing.missingForkDirectory}</p>
        <p id="fork-directory-help">
          {missing.worktree
            ? "Choose a Git repository to fork this conversation in a new worktree based on its main checkout."
            : missing.canCreate
              ? "Choose another folder for the fork or create an empty folder at the original path. This won’t restore files or a Git checkout."
              : "Choose another folder for the fork. The original folder can’t be created safely at this path."}
        </p>
        {missing.message && <p role="alert" className="confirm-dialog-error">{missing.message}</p>}
        <DialogActions>
          <Button disabled={busy} onClick={dismiss}>Cancel</Button>
          {missing.canCreate && (
            <Button disabled={busy} onClick={() => choose("createEmpty")}>Create empty folder</Button>
          )}
          <Button ref={chooseButton} disabled={busy} tone="primary" data-dialog-initial-focus onClick={() => choose("choose")}>
            Choose folder…
          </Button>
        </DialogActions>
      </Dialog>
    </DialogRoot>
  );
  return { runWithForkRecovery, forkDirectoryDialog: dialog, dismissForkDirectory: dismiss };
}
