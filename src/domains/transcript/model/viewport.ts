export type ViewportMode = "following" | "reading" | "restoring" | "jumping";
type Event =
  | { type: "restore" | "jump" | "gesture" | "reader" }
  | { type: "scroll"; nearEnd: boolean; user: boolean }
  | { type: "settled"; nearEnd: boolean };

export function transitionViewport(mode: ViewportMode, event: Event): ViewportMode {
  switch (event.type) {
    case "restore":
      return "restoring";
    case "jump":
      return "jumping";
    case "reader":
      return "reading";
    case "gesture":
      return mode === "restoring" || mode === "jumping" ? "reading" : mode;
    case "settled":
      if (mode !== "restoring") return mode;
      return event.nearEnd ? "following" : "reading";
    case "scroll":
      if (!event.user && mode === "restoring") return mode;
      if (!event.user && mode === "jumping" && !event.nearEnd) return mode;
      return event.nearEnd ? "following" : "reading";
  }
}

export function followsLatest(mode: ViewportMode) {
  return mode === "following" || mode === "jumping";
}
