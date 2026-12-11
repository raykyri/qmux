import catalog from "./catalog.json";
import type { ComposerPolicy } from ".";

export type AdapterId = keyof typeof catalog;

export function isAdapterId(value: string | null | undefined): value is AdapterId {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(catalog, value);
}

// History, titles, and thread graphs also run without React or a live backend.
// Rust checks these static labels and fork capabilities against its registry.
export function adapterDetails(id: string): { label: string; firstMessageTitle?: boolean } | undefined {
  return isAdapterId(id) ? catalog[id] : undefined;
}

/** Mirrors Rust's ComposerPolicy::STANDARD. Permission responses are opt-in:
 * most agents handle approvals exclusively in their terminal. */
export const standardComposerPolicy: ComposerPolicy = {
  readyStatuses: ["awaitingInput", "done", "idle"],
  queueStatuses: ["starting", "running", "awaitingPermission"],
  steerStatuses: ["starting", "running"],
  permissionActions: [],
};

export function adapterDefaults<Id extends AdapterId>(id: Id) {
  const { label, fork } = catalog[id];
  return {
    id,
    label,
    supportsFork: fork === "session" || fork === "message",
    supportsForkAtMessage: fork === "message",
    composerPolicy: standardComposerPolicy,
  };
}
