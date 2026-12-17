import assert from "node:assert/strict";
import test from "node:test";
import { parseRemoteConnection, remoteConnectionLabel, remoteConnectionDetails, remoteGroupStatus, remoteHooksNeedAttention, remoteConnectionPresentation, remotePaneCloseButtonVisible, remoteConnectionCanRetry, shouldCloseRemotePaneOnControlD } from "../src/lib/remoteConnection";
import type { PaneInfo } from "../src/types";

test("events retain recovery metadata and reject invalid states and timestamps", () => {
  const parsed = parseRemoteConnection({ state: "checking", reason: "systemWake", attempt: 3,
    nextRetryAt: 1000, lastConnectedAt: 500, stage: "checking", sessionExists: false });
  assert.equal(parsed?.reason, "systemWake");
  assert.equal(parsed?.attempt, 3);
  assert.equal(parsed?.nextRetryAt, 1000);
  assert.equal(parsed?.lastConnectedAt, 500);
  assert.equal(parsed?.sessionExists, false);
  assert.equal(parseRemoteConnection({ state: "unknown" }), null);
  assert.equal(parseRemoteConnection({ state: "connected", lastConnectedAt: NaN })?.lastConnectedAt, undefined);
});

test("unreachable and ended sessions never promise that work is still running", () => {
  assert.doesNotMatch(remoteConnectionDetails({ state: "reconnecting" }), /status is unknown/);
  const ended = { state: "failed" as const, stage: "sessionEnded", sessionExists: false };
  assert.equal(remoteConnectionLabel(ended), "Session ended");
  assert.doesNotMatch(remoteConnectionDetails({ ...ended, attempt: 1,
    message: "The remote session has ended. It will not be recreated automatically." }),
    /Attempt|session has ended|recreated automatically|status is unknown/);
  assert.doesNotMatch(remoteConnectionDetails(ended), /still running/);
});

test("control-d closes only a remote pane whose close button is visible", () => {
  const pane = (state: "connecting" | "checking" | "connected" | "reconnecting" | "disconnected" | "failed") => ({
    remoteSession: { remoteId: "remote" },
    remoteConnection: { state },
  }) as PaneInfo;
  assert.equal(remotePaneCloseButtonVisible(pane("failed")), true);
  assert.equal(remotePaneCloseButtonVisible(pane("disconnected")), true);
  assert.equal(remotePaneCloseButtonVisible(pane("connecting")), false);
  assert.equal(remotePaneCloseButtonVisible(pane("checking")), false);
  assert.equal(remotePaneCloseButtonVisible(pane("connected")), false);

  const chord = {
    key: "d",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    editableTarget: false,
    paneTarget: true,
  };
  assert.equal(shouldCloseRemotePaneOnControlD(chord, pane("failed")), true);
  for (const update of [
    { ctrlKey: false },
    { metaKey: true },
    { altKey: true },
    { shiftKey: true },
    { repeat: true },
    { editableTarget: true },
    { paneTarget: false },
    { key: "x" },
  ]) {
    assert.equal(shouldCloseRemotePaneOnControlD({ ...chord, ...update }, pane("failed")), false);
  }
  assert.equal(shouldCloseRemotePaneOnControlD(chord, pane("connecting")), false);
  assert.equal(shouldCloseRemotePaneOnControlD(chord, {} as PaneInfo), false);
});

test("group status reflects mixed health and contains no remote label or separator", () => {
  const pane = (state: "connected" | "reconnecting") => ({
    remoteSession: { remoteId: "private-host-name" }, remoteConnection: { state },
  }) as PaneInfo;
  assert.equal(remoteGroupStatus([pane("connected"), pane("reconnecting")])?.label, "1 of 2 connected");
  assert.equal(remoteGroupStatus([pane("connected")])?.label, "Connected");
  assert.equal(remoteGroupStatus([pane("reconnecting")])?.label, "Reconnecting");
  assert.equal(remoteGroupStatus([]), null);
});

test("restoration details include wake cause, verification time, and recovery duration", () => {
  const detail = remoteConnectionDetails({ state: "connected", reason: "systemWake",
    lastConnectedAt: 1000, lastVerifiedAt: 3000, recoveryDurationMs: 1200 });
  assert.match(detail, /verified after sleep/);
  assert.match(detail, /Attached:/);
  assert.match(detail, /Verified:/);
  assert.match(detail, /1.2 seconds/);
});

test("hook failures stay connected and surface as No hooks in pane status", () => {
  const connection = parseRemoteConnection({ state: "connected", hookHealth: "authenticationFailed" })!;
  assert.equal(connection.state, "connected");
  assert.equal(remoteHooksNeedAttention(connection), true);
  assert.equal(remoteConnectionLabel(connection), "Connected · No hooks");
  assert.match(remoteConnectionDetails(connection), /invalid QMUX_TOKEN/);
  assert.match(remoteConnectionDetails(connection), /terminal remains usable/);
  const panes = ["healthy", "authenticationFailed"].map(hookHealth => ({
    remoteSession: { remoteId: "r" }, remoteConnection: parseRemoteConnection({ state: "connected", hookHealth }),
  }) as PaneInfo);
  assert.equal(remoteGroupStatus(panes)?.label, "Connected");
  assert.match(remoteGroupStatus(panes)!.detail, /2 of 2 connected/);
  assert.equal(remoteGroupStatus([panes[1]!])?.label, "Connected");
  assert.match(remoteConnectionDetails({ state: "connected", hookHealth: "unavailable" }), /could not be verified/);
  assert.equal(remoteHooksNeedAttention({ state: "connected", hookHealth: "checking" }), false);
  assert.equal(remoteHooksNeedAttention({ state: "connected", hookHealth: "healthy" }), false);
  assert.equal(remoteHooksNeedAttention({ state: "reconnecting", hookHealth: "authenticationFailed" }), false);
  assert.equal(parseRemoteConnection({ state: "connected", hookHealth: "bogus" })?.hookHealth, undefined);
});

test("retry copy prioritizes errors and counts down without stale timing on failures", () => {
  const now = 1_000_000;
  const connection = { state: "reconnecting" as const, stage: "waitingToRetry", reason: "appRestart",
    attempt: 2, nextRetryAt: now + 5000, lastConnectedAt: now - 300000, disconnectedAt: now - 32000,
    message: "check remote session timed out" };
  assert.equal(remoteConnectionLabel(connection), "Restoring session");
  assert.equal(remoteConnectionDetails(connection, now),
    "Retrying in 5s\nConnection timed out");
  assert.match(remoteConnectionDetails(connection, now + 2000), /Retrying in 3s/);
  assert.equal(remoteConnectionDetails(connection, now + 6000), "Waiting to retry...\nConnection timed out");
  const failed = { ...connection, state: "failed" as const, stage: "needsAttention", message: "Permission denied (publickey)." };
  assert.equal(remoteConnectionDetails(failed, now), "SSH authentication failed\nDisconnected for 32s");
  assert.equal(remoteConnectionDetails({ ...failed, stage: "sessionEnded", sessionExists: false }, now), "Disconnected for 32s");
});

test("progress and fallback copy avoids redundant explanations and zero-minute ages", () => {
  const now = 1_000_000;
  assert.equal(remoteConnectionDetails(null), "");
  assert.equal(remoteConnectionDetails({ state: "checking", reason: "manualRetry" }), "");
  assert.equal(remoteConnectionDetails({ state: "connecting", reason: "initialConnection" }), "Establishing connection...");
  assert.equal(remoteConnectionDetails({ state: "checking", reason: "systemWake" }), "Checking connection...");
  assert.equal(remoteConnectionDetails({ state: "disconnected", stage: "sleeping", reason: "systemSleep" }), "Waiting for wake signal...");
  for (const [stage, step] of [["configuring", "Preparing session"], ["restoringHistory", "Restoring history"], ["attaching", "Reattaching"]]) {
    const connection = { state: "reconnecting" as const, stage, reason: "appRestart", sessionExists: true };
    assert.equal(remoteConnectionLabel(connection), "Restoring session");
    assert.equal(remoteConnectionDetails(connection), `${step}...`);
  }
  for (const reason of ["initialConnection", "appRestart", "systemWake"]) {
    assert.equal(remoteConnectionDetails({ state: "failed", stage: "needsAttention", reason, message: "Host key verification failed." }), "SSH host key verification failed");
  }
  assert.equal(remoteConnectionDetails({ state: "failed", message: "Unable to establish the remote connection." }), "");
  assert.equal(remoteConnectionDetails({ state: "disconnected", lastConnectedAt: now - 59000 }, now), "");
  assert.equal(remoteConnectionDetails({ state: "disconnected", lastConnectedAt: now - 60000 }, now), "");
});

test("recovery reasons share steps and return timestamp metadata separately", () => {
  const now = 1_000_000;
  for (const [reason, title] of [
    ["initialConnection", "Connecting"], ["appRestart", "Restoring session"],
    ["connectionLost", "Connection lost"], ["systemWake", "Resuming after sleep"],
  ]) {
    for (const [state, stage, step] of [
      ["connecting", undefined, "Connecting"], ["checking", "checking", "Checking connection"],
      ["reconnecting", "configuring", "Preparing session"], ["reconnecting", "restoringHistory", "Restoring history"],
      ["reconnecting", "attaching", "Reattaching"],
    ] as const) {
      const connection = { state, stage, reason, attempt: 3, lastConnectedAt: now - 300000, disconnectedAt: now - 32000 };
      const view = remoteConnectionPresentation(connection, now);
      const description = reason === "initialConnection" && state === "connecting" ? "Establishing connection" : step;
      assert.deepEqual(view, { title, lines: [`${description}...`], outageDuration: "Disconnected for 32s", refreshEveryMs: 1000 });
      assert.equal(remoteConnectionDetails(connection, now), `${description}...\nDisconnected for 32s`);
    }
  }
});

test("credential titles, retry countdowns, and final states have explicit precedence", () => {
  const now = 1_000_000;
  const retry = { state: "reconnecting" as const, stage: "waitingToRetry", reason: "appRestart",
    message: "could not recover remote hook credential", nextRetryAt: now + 5000 };
  assert.deepEqual(remoteConnectionPresentation(retry, now), {
    title: "Could not restore agent authentication", lines: ["Retrying in 5s"],
    outageDuration: null, refreshEveryMs: 1000,
  });
  assert.deepEqual(remoteConnectionPresentation({ ...retry, stage: "sessionEnded", sessionExists: false }, now), {
    title: "Session ended", lines: [], outageDuration: null, refreshEveryMs: null,
  });
  assert.deepEqual(remoteConnectionPresentation({ ...retry, state: "disconnected", stage: "sleeping" }, now), {
    title: "Sleeping", lines: ["Waiting for wake signal..."], outageDuration: null, refreshEveryMs: null,
  });
  const failed = remoteConnectionPresentation({ ...retry, state: "failed", stage: "needsAttention" }, now);
  assert.equal(failed.title, "Connection failed");
  assert.deepEqual(failed.lines, ["Could not restore agent authentication"]);
  assert.equal(failed.refreshEveryMs, null);
  assert.equal(remoteConnectionPresentation({ state: "checking", reason: "__proto__", stage: "constructor" }).title, "Checking connection");
});


test("hook delivery diagnostics retain last acknowledgment and reject invalid timestamps", () => {
  const connection = parseRemoteConnection({ state: "connected", hookHealth: "unavailable",
    hookLastDeliveredAt: 1720000000000, hookError: "Delivery unavailable" })!;
  assert.equal(connection.hookLastDeliveredAt, 1720000000000);
  assert.match(remoteConnectionDetails(connection), /Last hook delivered:/);
  assert.match(remoteConnectionDetails(connection), /Hook delivery: Delivery unavailable/);
  assert.equal(parseRemoteConnection({ state: "connected", hookLastDeliveredAt: -1 })?.hookLastDeliveredAt, undefined);
  assert.equal(parseRemoteConnection({ state: "connected", hookLastDeliveredAt: Infinity })?.hookLastDeliveredAt, undefined);
});


test("outage age uses loss time, never attachment time, and clamps clock skew", () => {
  const now = 2_000_000;
  const connection = { state: "reconnecting" as const, reason: "connectionLost", stage: "waitingToRetry",
    nextRetryAt: now + 9000, lastConnectedAt: now - 24 * 60_000, disconnectedAt: now - 32000 };
  assert.deepEqual(remoteConnectionPresentation(connection, now), {
    title: "Connection lost", lines: ["Retrying in 9s"], outageDuration: null, refreshEveryMs: 1000,
  });
  const active = { ...connection, stage: "checking", state: "checking" as const };
  assert.deepEqual(remoteConnectionPresentation(active, now).lines, ["Checking connection..."]);
  assert.equal(remoteConnectionPresentation(active, now).outageDuration, "Disconnected for 32s");
  assert.equal(remoteConnectionPresentation({ ...active, disconnectedAt: now + 500 }, now).outageDuration, "Disconnected for 0s");
  assert.equal(remoteConnectionPresentation({ ...active, disconnectedAt: now - 65000 }, now).outageDuration, "Disconnected for 1m 5s");
  assert.equal(remoteConnectionPresentation({ ...active, disconnectedAt: undefined }, now).outageDuration, null);
  assert.equal(remoteConnectionPresentation({ ...connection, state: "connected" }, now).outageDuration, null);
});

test("retry is available during backoff or failure, never during an active attempt or after session end", () => {
  assert.equal(remoteConnectionCanRetry({ state: "reconnecting", stage: "waitingToRetry" }), true);
  assert.equal(remoteConnectionCanRetry({ state: "failed", stage: "needsAttention" }), true);
  assert.equal(remoteConnectionCanRetry({ state: "disconnected" }), true);
  for (const state of ["connecting", "checking", "reconnecting", "connected"] as const) {
    assert.equal(remoteConnectionCanRetry({ state }), false);
  }
  assert.equal(remoteConnectionCanRetry({ state: "reconnecting", stage: "attaching", nextRetryAt: 1 }), false);
  assert.equal(remoteConnectionCanRetry({ state: "failed", stage: "sessionEnded" }), false);
  assert.equal(remoteConnectionCanRetry({ state: "failed", sessionExists: false }), false);
  assert.equal(remoteConnectionCanRetry({ state: "disconnected", stage: "sleeping" }), false);
  assert.equal(remoteConnectionCanRetry(null), false);
});

test("stale agent hooks require a restart even after a successful transport probe", () => {
  const connection = parseRemoteConnection({
    state: "connected", hookHealth: "healthy", hookRestartRequired: true,
  })!;
  assert.equal(remoteHooksNeedAttention(connection), true);
  assert.equal(remoteConnectionLabel(connection), "Connected · Restart agent");
  assert.match(remoteConnectionDetails(connection), /Restart the agent/);
  assert.doesNotMatch(remoteConnectionDetails(connection), /authentication verified/);
});
