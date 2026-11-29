import { useEffect, useState, type ComponentType } from "react";
import { invoke } from "@tauri-apps/api/core";
// Use the shared button directly so the bootstrap chunk doesn't traverse the
// UI barrel's popover/dialog dependencies back into the full application.
import Button from "./ui/Button";

type StartupProgress = {
  phase: "loading" | "panes" | "ready" | "failed";
  completed: number;
  total: number;
  error: string | null;
  quitting: boolean;
};

// startup_progress is a local IPC read that cannot fail on the backend side;
// a rejection is a transport hiccup. Only a run of them means the backend is
// unreachable, so retry with backoff before declaring the restore failed.
const STARTUP_POLL_MAX_FAILURES = 8;
const STARTUP_POLL_INTERVAL_MS = 150;
const STARTUP_POLL_MAX_BACKOFF_MS = 1_000;
const STARTUP_FAILED_FALLBACK =
  "Session restoration failed. Quit and reopen qmux to try again.";

const initialProgress: StartupProgress = {
  phase: "loading", completed: 0, total: 0, error: null, quitting: false,
};

type Application = ComponentType<{ onReady?: () => void }>;
const loadApplication = async (): Promise<Application> => (await import("../App")).default;

export default function Startup({ loadApp = loadApplication }: { loadApp?: () => Promise<Application> }) {
  const [progress, setProgress] = useState(initialProgress);
  const [App, setApp] = useState<Application | null>(null);
  const [interfaceReady, setInterfaceReady] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const search = new URLSearchParams(window.location.search);
  // Extra documents share this boot path. They must not reveal or resize the
  // main window, and they must not stay inert behind the startup screen.
  const auxiliary =
    search.has("global-task-launcher") || search.has("assistant-reader");

  useEffect(() => {
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Load the full interface concurrently, but don't mount its effects until
    // the backend owns a complete recovered session.
    void loadApp().then((app) => {
      if (!cancelled) setApp(() => app);
    }).catch((err: unknown) => {
      if (!cancelled) setError(String(err));
    });
    if (!auxiliary) {
      // The status DOM is committed when this effect runs. Don't wait for an
      // animation frame: WebKit can suspend frames in a still-hidden window.
      void invoke("app_window_ready").catch(() => undefined);
    }
    let consecutiveFailures = 0;
    async function poll() {
      try {
        const next = await invoke<StartupProgress>("startup_progress");
        if (cancelled) return;
        consecutiveFailures = 0;
        setProgress(next);
        if (next.phase !== "ready" && next.phase !== "failed") {
          timer = setTimeout(() => void poll(), STARTUP_POLL_INTERVAL_MS);
        }
      } catch (err) {
        if (cancelled) return;
        consecutiveFailures += 1;
        if (consecutiveFailures >= STARTUP_POLL_MAX_FAILURES) {
          setError(String(err));
          return;
        }
        timer = setTimeout(
          () => void poll(),
          Math.min(STARTUP_POLL_MAX_BACKOFF_MS, STARTUP_POLL_INTERVAL_MS * 2 ** consecutiveFailures),
        );
      }
    }
    void poll();
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [auxiliary, loadApp]);

  // "failed" is terminal even if the backend sent no message: never spin on it.
  const failure =
    error ??
    (progress.error || (progress.phase === "failed" ? STARTUP_FAILED_FALLBACK : null));
  const ready = progress.phase === "ready" && !progress.quitting && !failure && App;
  return <>
    {ready && <div className="startup-app" inert={!interfaceReady && !auxiliary}>
      <App onReady={() => setInterfaceReady(true)} />
    </div>}
    {!(ready && (interfaceReady || auxiliary)) && <main className="startup-screen">
      <div className="titlebar-drag" data-tauri-drag-region />
      <div className="startup-content">
        <div role={failure ? "alert" : "status"} aria-live="polite">
          {failure
            ? <>
              <h1>Couldn’t restore your session</h1>
              <p>{failure}</p>
            </>
            : progress.quitting
              ? <>
                <h1>Closing qmux…</h1>
                <p>Your saved session will be kept for the next launch.</p>
              </>
              : <div className="startup-status">
                <div className="startup-status-row">
                  <span className="startup-status-label">
                    {progress.phase === "ready" ? "Preparing workspace" : "Restoring session"}
                  </span>
                  {progress.phase === "panes" && progress.total > 0 && (
                    <span className="startup-status-badge">{progress.completed} / {progress.total}</span>
                  )}
                </div>
                <div className="startup-progress-track">
                  <div
                    className={`startup-progress-fill${progress.phase !== "panes" || progress.total === 0 ? " indeterminate" : ""}`}
                    style={progress.phase === "panes" && progress.total > 0
                      ? { width: `${(progress.completed / progress.total) * 100}%` }
                      : undefined}
                    role="progressbar"
                    aria-label="Session restoration"
                    aria-valuenow={progress.phase === "panes" ? progress.completed : undefined}
                    aria-valuemax={progress.phase === "panes" ? progress.total : undefined}
                  />
                </div>
              </div>
          }
        </div>
        <Button disabled={progress.quitting} onClick={() => {
          void invoke("startup_quit").catch((err: unknown) => setError(String(err)));
        }}>Quit</Button>
      </div>
    </main>}
  </>;
}
