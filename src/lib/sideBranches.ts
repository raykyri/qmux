import type { QmuxEvent, Turn } from "../types";

type SideBranchEventListener = (event: QmuxEvent) => void;
const sideBranchEventListeners = new Set<SideBranchEventListener>();

export function dispatchSideBranchEvent(event: QmuxEvent): void {
  for (const listener of sideBranchEventListeners) {
    listener(event);
  }
}

export function subscribeSideBranchEvents(
  listener: SideBranchEventListener,
): () => void {
  sideBranchEventListeners.add(listener);
  return () => {
    sideBranchEventListeners.delete(listener);
  };
}

export const DEFAULT_SIDE_BRANCH_MODEL = "gemini-4-neon";
export const GEMINI_AI_STUDIO_KEY_URL = "https://aistudio.google.com/apikey";
export const GEMINI_AI_STUDIO_BILLING_URL = "https://aistudio.google.com/app/billing";

export type SideBranchRole = "user" | "assistant";

export type SideBranchErrorKind =
  | "unconfigured"
  | "authRejected"
  | "paidTierRequired"
  | "rateLimited"
  | "modelNotFound"
  | "streamInterrupted"
  | "networkError"
  | "apiError";

export interface SideBranchError {
  kind: SideBranchErrorKind;
  message: string;
  retryAfterSec?: number | null;
  model?: string | null;
}

export interface SideBranchToolTrace {
  id: string;
  name: string;
  summary: string;
  durationMs: number;
  outputPreview: string;
  isError: boolean;
}

export interface SideBranchMessage {
  id: string;
  role: SideBranchRole;
  text: string;
  toolCalls: SideBranchToolTrace[];
  createdAtMs: number;
  error?: SideBranchError | null;
}

export interface ParentTranscriptTurn {
  role: string;
  text: string;
}

export interface SideBranch {
  id: string;
  scopeKey: string;
  parentBranchId?: string | null;
  anchorTurnKey: string;
  anchorTurnIndex: number;
  anchorQuote?: string | null;
  title: string;
  createdAtMs: number;
  updatedAtMs: number;
  prefixHash: string;
  messages: SideBranchMessage[];
}

export type GeminiKeySource = "keychain" | "env" | "none";

export interface GeminiConfigStatus {
  configured: boolean;
  source: GeminiKeySource;
  envVarName?: string | null;
  maskedHint?: string | null;
  model: string;
  lastAuthError?: string | null;
}

export interface GeminiTestResult {
  ok: boolean;
  model: string;
  latencyMs: number;
  error?: SideBranchError | null;
}

export interface CreateSideBranchRequest {
  scopeKey: string;
  paneId?: string | null;
  workspaceCwd?: string | null;
  parentBranchId?: string | null;
  anchorTurnKey: string;
  anchorTurnIndex: number;
  anchorQuote?: string | null;
  parentTurns: ParentTranscriptTurn[];
  prompt: string;
}

export interface SendSideBranchMessageRequest {
  scopeKey: string;
  paneId?: string | null;
  branchId: string;
  prompt: string;
}

export interface RetrySideBranchRequest {
  scopeKey: string;
  paneId?: string | null;
  branchId: string;
  messageId: string;
}

/**
 * Fallback display title when a branch title is empty.
 */
export function deriveFallbackBranchTitle(existingCount: number): string {
  return `Side ${existingCount + 1}`;
}

/**
 * Floating badges omit message counts unless a branch has more than 2 steps.
 */
export function formatSideBranchBadgeCount(branch: Pick<SideBranch, "messages">): string | null {
  const count = branch.messages.length;
  return count > 2 ? String(count) : null;
}

/**
 * Computes the ordered portal ancestry stack `[root, ..., leaf]` for a branch.
 */
export function getSideBranchAncestry(
  branches: readonly SideBranch[],
  leafId: string,
): SideBranch[] {
  const byId = new Map(branches.map((b) => [b.id, b]));
  const chain: SideBranch[] = [];
  const seen = new Set<string>();
  let current = byId.get(leafId);
  while (current && !seen.has(current.id)) {
    seen.add(current.id);
    chain.push(current);
    current = current.parentBranchId ? byId.get(current.parentBranchId) : undefined;
  }
  chain.reverse();
  return chain;
}

/**
 * Extracts a canonical plain-text snapshot of parent turns `0..=anchorTurnIndex`
 * for the backend's frozen L3 prefix layer.
 */
export function buildParentTurnsFromMain(
  turns: readonly Turn[],
  anchorTurnIndex: number,
): ParentTranscriptTurn[] {
  const end = Math.min(anchorTurnIndex + 1, turns.length);
  const out: ParentTranscriptTurn[] = [];
  for (let i = 0; i < end; i += 1) {
    const turn = turns[i];
    const parts: string[] = [];
    for (const block of turn.blocks) {
      if (block.type === "text" && block.text.trim()) {
        parts.push(block.text.trim());
      } else if (block.type === "toolUse") {
        parts.push(`[Tool ${block.name}] ${block.input}`);
      } else if (block.type === "toolResult") {
        const raw =
          typeof block.content === "string"
            ? block.content
            : block.content != null
              ? JSON.stringify(block.content)
              : "";
        if (raw.trim()) {
          parts.push(`[Tool result] ${raw.trim().slice(0, 1200)}`);
        }
      }
    }
    const text = parts.join("\n").trim();
    if (text) {
      out.push({
        role: turn.role === "assistant" ? "assistant" : "user",
        text,
      });
    }
  }
  return out;
}

/**
 * Builds canonical parent turns for a nested branch forked from a side branch.
 */
export function buildParentTurnsFromSideBranch(
  parentBranch: SideBranch,
  anchorMessageIndex: number,
): ParentTranscriptTurn[] {
  const end = Math.min(anchorMessageIndex + 1, parentBranch.messages.length);
  const out: ParentTranscriptTurn[] = [];
  for (let i = 0; i < end; i += 1) {
    const msg = parentBranch.messages[i];
    const text = msg.text.trim();
    if (text) {
      out.push({
        role: msg.role === "assistant" ? "assistant" : "user",
        text,
      });
    }
  }
  return out;
}

/**
 * Computes a stable persistence scope key for side branches on a pane.
 */
export function sideBranchScopeKeyForPane(options: {
  sessionId?: string | null;
  transcriptPath?: string | null;
  paneId: string;
}): string {
  const session = options.sessionId?.trim();
  if (session) return `session:${session}`;
  const path = options.transcriptPath?.trim();
  if (path) return `transcript:${path}`;
  return `pane:${options.paneId}`;
}

/**
 * Returns true when the same pane upgrades from a provisional scope (`pane:`
 * before SessionStart, or `transcript:` before sessionId attaches) to a more
 * durable scope, so existing branches should be migrated rather than stranded.
 * Never migrates between two distinct `session:` scopes (which means the user
 * switched to a different session via the History dropdown).
 */
export function shouldMigrateSideBranchScope(
  fromScopeKey: string | null | undefined,
  toScopeKey: string | null | undefined,
): boolean {
  if (!fromScopeKey || !toScopeKey || fromScopeKey === toScopeKey) {
    return false;
  }
  if (fromScopeKey.startsWith("pane:")) {
    return toScopeKey.startsWith("transcript:") || toScopeKey.startsWith("session:");
  }
  if (fromScopeKey.startsWith("transcript:")) {
    return toScopeKey.startsWith("session:");
  }
  return false;
}
