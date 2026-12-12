// Opt in with ?pane-perf=1 in a development webview. No transcript content
// is retained. Read the bounded samples with window.qmuxPanePerformance.
type Sample = { event: string; id: string; at: number; ms?: number; count?: number };
const samples: Sample[] = [];
export const profilePanes = Boolean(
  import.meta.env?.DEV && new URLSearchParams(window.location.search).has("pane-perf"),
);

if (profilePanes) {
  Object.assign(window, { qmuxPanePerformance: samples });
}

export function paneSample(event: string, id: string, ms?: number, count?: number) {
  if (!profilePanes) return;
  if (samples.length >= 4000) samples.splice(0, 1000);
  samples.push({ event, id, at: performance.now(), ms, count });
}

export function paneCommit(id: string, phase: string, duration: number) {
  paneSample(phase, id, duration);
}

// The second animation frame approximates a paint opportunity. It is not
// a hardware presentation timestamp.
const pendingFrames = new Map<string, number>();
export function measurePaneFrame(event: string, id: string) {
  if (!profilePanes) return;
  const key = event + "/" + id;
  const pending = pendingFrames.get(key) ?? 0;
  pendingFrames.set(key, pending + 1);
  if (pending) return;
  const start = performance.now();
  requestAnimationFrame(() =>
    requestAnimationFrame(() => {
      paneSample(event, id, performance.now() - start, pendingFrames.get(key));
      pendingFrames.delete(key);
    }),
  );
}
