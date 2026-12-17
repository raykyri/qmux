import type { PaneInfo, RemoteConnectionInfo } from "../types";

export function parseRemoteConnection(raw: unknown): RemoteConnectionInfo | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.state !== "string" || !["connecting", "checking", "connected", "reconnecting", "disconnected", "failed"].includes(value.state)) return null;
  const connection: RemoteConnectionInfo = { state: value.state as RemoteConnectionInfo["state"] };
  if (value.hookRestartRequired === true) connection.hookRestartRequired = true;
  if (["checking", "healthy", "authenticationFailed", "unavailable"].includes(value.hookHealth as string)) {
    connection.hookHealth = value.hookHealth as RemoteConnectionInfo["hookHealth"];
  }
  for (const key of ["message", "stage", "reason", "recoveryAction", "hookError"] as const) {
    connection[key] = typeof value[key] === "string" ? value[key] : null;
  }
  for (const key of ["hookLastDeliveredAt", "attempt", "nextRetryAt", "disconnectedAt", "lastConnectedAt", "lastVerifiedAt", "recoveryDurationMs", "startupStartedAt"] as const) {
    const number = value[key];
    if (typeof number === "number" && Number.isFinite(number) && number >= 0) connection[key] = number;
  }
  if (value.startupTimings && typeof value.startupTimings === "object") {
    connection.startupTimings = Object.fromEntries(Object.entries(value.startupTimings)
      .filter(([key, duration]) => ["reserved", "planned", "prerequisites", "bootstrapped", "attachmentSpawned", "firstOutput", "ready"].includes(key)
        && typeof duration === "number" && Number.isFinite(duration) && duration >= 0));
  }
  connection.sessionExists = typeof value.sessionExists === "boolean" ? value.sessionExists : null;
  return connection;
}

const RECOVERY_TITLES = new Map([
  ["initialConnection", "Connecting"],
  ["appRestart", "Restoring session"],
  ["connectionLost", "Connection lost"],
  ["systemWake", "Resuming after sleep"],
]);

type ProgressStep = "connecting" | "checking" | "reconnecting" | "configuring" | "restoringHistory" | "attaching";

const STATE_STEPS = new Map<string, ProgressStep>([
  ["connecting", "connecting"],
  ["checking", "checking"],
  ["reconnecting", "reconnecting"],
]);

const STAGE_STEPS = new Map<string, ProgressStep>([
  ["checking", "checking"],
  ["configuring", "configuring"],
  ["restoringHistory", "restoringHistory"],
  ["attaching", "attaching"],
]);

const STEP_LABELS: Record<ProgressStep, string> = {
  connecting: "Connecting",
  checking: "Checking connection",
  reconnecting: "Reconnecting",
  configuring: "Preparing session",
  restoringHistory: "Restoring history",
  attaching: "Reattaching",
};

type ConnectionErrorKind = "none" | "timeout" | "credentialRecovery" | "other";

interface ConnectionError {
  kind: ConnectionErrorKind;
  text: string;
}

export interface RemoteConnectionPresentation {
  title: string;
  lines: string[];
  outageDuration: string | null;
  refreshEveryMs: number | null;
}

/** Resolve lifecycle first, then compose copy without inspecting formatted text. */
export function remoteConnectionPresentation(
  connection?: RemoteConnectionInfo | null,
  now = Date.now(),
): RemoteConnectionPresentation {
  const view: RemoteConnectionPresentation = {
    title: "Disconnected", lines: [], outageDuration: null, refreshEveryMs: null,
  };
  if (!connection) return view;
  if (connection.state === "connected") {
    view.title = connection.hookRestartRequired
      ? "Connected · Restart agent"
      : remoteHooksNeedAttention(connection) ? "Connected · No hooks" : "Connected";
    view.lines = connectedDetails(connection);
    return view;
  }
  if (connection.disconnectedAt != null) {
    const seconds = Math.max(0, Math.floor((now - connection.disconnectedAt) / 1000));
    const duration = seconds < 60 ? `${seconds}s`
      : seconds < 3600 ? `${Math.floor(seconds / 60)}m ${seconds % 60}s`
      : `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
    view.outageDuration = `Disconnected for ${duration}`;
    view.refreshEveryMs = seconds < 3600 ? 1000 : 60_000;
  }
  if (connection.stage === "sleeping") {
    view.title = "Sleeping";
    view.lines = ["Waiting for wake signal..."];
    return view;
  }
  if (connection.stage === "sessionEnded" || connection.sessionExists === false) {
    view.title = "Session ended";
    return view;
  }

  const error = classifyConnectionError(connection.message);
  if (connection.state === "failed" || connection.stage === "needsAttention") {
    view.title = "Connection failed";
    if (error.text) view.lines.push(error.text);
    return view;
  }
  const stateStep = STATE_STEPS.get(connection.state);
  if (!stateStep) {
    if (error.text) view.lines.push(error.text);
    return view;
  }

  const stepKey = STAGE_STEPS.get(connection.stage ?? "") ?? stateStep;
  const step = STEP_LABELS[stepKey];
  const credentialRecovery = error.kind === "credentialRecovery";
  const recoveryTitle = credentialRecovery ? error.text : RECOVERY_TITLES.get(connection.reason ?? "");
  const showStep = recoveryTitle !== undefined;
  view.title = recoveryTitle ?? step;

  const waiting = remoteConnectionWaitingToRetry(connection);
  const retrySeconds = connection.nextRetryAt == null ? null : Math.max(0, Math.ceil((connection.nextRetryAt - now) / 1000));
  if (waiting) {
    if (!recoveryTitle) view.title = "Connection lost";
    view.outageDuration = null;
    view.lines.push(retrySeconds != null && retrySeconds > 0 ? `Retrying in ${retrySeconds}s` : "Waiting to retry...");
    view.refreshEveryMs = 1000;
  } else if (showStep) {
    const descriptionStep = connection.reason === "initialConnection" && !credentialRecovery && stepKey === "connecting"
      ? "Establishing connection" : step;
    view.lines.push(`${descriptionStep}...`);
  }
  const hideTimeout = connection.state === "reconnecting" && connection.reason === "connectionLost" && error.kind === "timeout";
  if (error.text && !credentialRecovery && !hideTimeout) view.lines.push(error.text);
  return view;
}

export function remoteConnectionWaitingToRetry(connection?: RemoteConnectionInfo | null): boolean {
  return connection?.state === "reconnecting" && (connection.stage === "waitingToRetry"
    || (!connection.stage && connection.nextRetryAt != null));
}

export function remoteConnectionCanRetry(connection?: RemoteConnectionInfo | null): boolean {
  if (!connection || connection.stage === "sleeping" || connection.stage === "sessionEnded" || connection.sessionExists === false) return false;
  return remoteConnectionWaitingToRetry(connection) || connection.state === "disconnected" || connection.state === "failed";
}

export function remoteConnectionLabel(connection?: RemoteConnectionInfo | null): string {
  return remoteConnectionPresentation(connection).title;
}

export function remotePaneCloseButtonVisible(pane?: PaneInfo | null): boolean {
  if (!pane?.remoteSession || pane.remoteConnection?.state === "connected") return false;
  const label = remoteConnectionLabel(pane.remoteConnection);
  return label !== "Connecting" && label !== "Checking connection";
}

export function shouldCloseRemotePaneOnControlD(
  input: {
    key: string;
    ctrlKey: boolean;
    metaKey: boolean;
    altKey: boolean;
    shiftKey: boolean;
    repeat: boolean;
    editableTarget: boolean;
    paneTarget: boolean;
  },
  pane?: PaneInfo | null,
): boolean {
  return remotePaneCloseButtonVisible(pane)
    && input.key.toLowerCase() === "d"
    && input.ctrlKey
    && !input.metaKey
    && !input.altKey
    && !input.shiftKey
    && !input.repeat
    && !input.editableTarget
    && input.paneTarget;
}

export function remoteConnectionDetails(connection?: RemoteConnectionInfo | null, now = Date.now()): string {
  const view = remoteConnectionPresentation(connection, now);
  return [...view.lines, ...(view.outageDuration ? [view.outageDuration] : [])].join("\n");
}

export function remoteHooksNeedAttention(connection?: RemoteConnectionInfo | null): boolean {
  return connection?.state === "connected" && (connection.hookRestartRequired === true || connection.hookHealth === "authenticationFailed" || connection.hookHealth === "unavailable");
}

export const REMOTE_HOOK_RESTART_MESSAGE =
  "Outdated hooks may send event names as notifications. Restart the agent when ready to restore status tracking.";

function connectedDetails(connection: RemoteConnectionInfo): string[] {
  const details: string[] = [];
  if (connection.hookRestartRequired) details.push(REMOTE_HOOK_RESTART_MESSAGE);
  if (connection.hookHealth === "checking") details.push("Checking agent hooks; the terminal is ready.");
  if (!connection.hookRestartRequired && connection.hookHealth === "healthy") details.push("Agent hook authentication verified.");
  if (connection.hookHealth === "authenticationFailed") details.push("Agent hook authentication failed (invalid QMUX_TOKEN). The terminal remains usable, but agent tracking may not update.");
  if (connection.hookHealth === "unavailable") details.push("Agent hooks could not be verified. The terminal remains usable, but agent tracking may not update.");
  if (connection.hookError) details.push(`Hook delivery: ${connection.hookError}.`);
  if (connection.hookLastDeliveredAt != null) details.push(`Last hook delivered: ${new Date(connection.hookLastDeliveredAt).toLocaleString()}.`);
  if (connection.reason === "systemWake") details.push(connection.recoveryAction === "reattached"
    ? "Reattached to the existing session after sleep."
    : "Connection verified after sleep; no reattachment needed.");
  if (connection.reason === "appRestart") details.push("Reattached to the existing session after app restart.");
  if (connection.reason === "connectionLost") details.push("Reattached to the existing session after connection loss.");
  if (connection.lastConnectedAt) details.push(`Attached: ${new Date(connection.lastConnectedAt).toLocaleString()}.`);
  if (connection.lastVerifiedAt) details.push(`Verified: ${new Date(connection.lastVerifiedAt).toLocaleString()}.`);
  if (connection.recoveryDurationMs != null && connection.reason !== "initialConnection") {
    details.push(`Recovery took ${(connection.recoveryDurationMs / 1000).toFixed(1)} seconds.`);
  }
  return details;
}

function classifyConnectionError(message?: string | null): ConnectionError {
  if (!message || /^Unable to establish the remote connection\.?$/i.test(message.trim())) return { kind: "none", text: "" };
  if (message.includes("require tmux 3.2 or newer")) return { kind: "other", text: "Remote terminals require tmux 3.2 or newer" };
  if (message.includes("Permission denied") || message.includes("Too many authentication failures")) return { kind: "other", text: "SSH authentication failed" };
  if (message.includes("Host key verification failed") || message.includes("REMOTE HOST IDENTIFICATION HAS CHANGED")) return { kind: "other", text: "SSH host key verification failed" };
  if (/timed out/i.test(message)) return { kind: "timeout", text: "Connection timed out" };
  if (message.includes("could not recover remote hook credential")) return { kind: "credentialRecovery", text: "Could not restore agent authentication" };
  return { kind: "other", text: message };
}

export function remoteGroupStatus(panes: PaneInfo[]): { label: string; detail: string } | null {
  const connections = panes.filter(pane => pane.remoteSession).map(pane => pane.remoteConnection);
  if (!connections.length) return null;
  const connected = connections.filter(connection => connection?.state === "connected").length;
  const priority = (connection: RemoteConnectionInfo | null | undefined) => {
    if (connection?.state === "failed") return 0;
    if (connection?.stage === "sleeping") return 1;
    if (connection?.state === "reconnecting") return 2;
    if (connection?.state === "checking") return 3;
    if (connection?.state === "connecting") return 4;
    if (connection?.state === "connected") return 6;
    return 5;
  };
  const representative = [...connections].sort((a, b) => priority(a) - priority(b))[0];
  const representativeLabel = remoteHooksNeedAttention(representative)
    ? "Connected"
    : remoteConnectionLabel(representative);
  return {
    label: connected > 0 && connected < connections.length
      ? `${connected} of ${connections.length} connected`
      : representativeLabel,
    detail: `${connected} of ${connections.length} connected\n${remoteConnectionDetails(representative)}`,
  };
}
