import type { ComponentType } from "react";
import type { LauncherSelectOption } from "../components/LauncherSelect";
import { antigravityUiAdapter } from "./antigravity";
import { type AdapterId, isAdapterId } from "./catalog";
import { claudeUiAdapter } from "./claude";
import { codexUiAdapter } from "./codex";
import { cursorUiAdapter } from "./cursor";
import { devinUiAdapter } from "./devin";
import { fxUiAdapter } from "./fx";
import { grokUiAdapter } from "./grok";
import { museUiAdapter } from "./muse";
import { opencodeUiAdapter } from "./opencode";
import { piUiAdapter } from "./pi";
import type { AgentInfo, RuntimeConfig, Turn } from "../types";

export type AgentStatus = AgentInfo["status"];

export interface PermissionAction {
  id: string;
  label: string;
  input: string;
}

export interface ComposerPolicy {
  readonly readyStatuses: readonly AgentStatus[];
  readonly queueStatuses: readonly AgentStatus[];
  readonly steerStatuses: readonly AgentStatus[];
  readonly permissionActions: readonly PermissionAction[];
}

export interface LauncherOptionsProps {
  value: Record<string, unknown>;
  onChange: (next: Record<string, unknown>) => void;
  /** Runtime configuration for adapter-specific launcher options. */
  config: RuntimeConfig | null;
}

export interface AgentUiAdapter {
  id: AdapterId;
  label: string;
  LauncherOptions?: ComponentType<LauncherOptionsProps>;
  normalizeTurns?: (turns: Turn[]) => Turn[];
  researchEfforts?: (model: string) => LauncherSelectOption[];
  composerPolicy: ComposerPolicy;
  supportsFork: boolean;
  supportsForkAtMessage: boolean;
  canFork?: (agent: AgentInfo) => boolean;
}

const adaptersById = {
  claude: claudeUiAdapter,
  codex: codexUiAdapter,
  opencode: opencodeUiAdapter,
  grok: grokUiAdapter,
  muse: museUiAdapter,
  pi: piUiAdapter,
  cursor: cursorUiAdapter,
  devin: devinUiAdapter,
  antigravity: antigravityUiAdapter,
  fx: fxUiAdapter,
} satisfies { [Id in AdapterId]: AgentUiAdapter & { id: Id } };

export const agentUiAdapters: readonly AgentUiAdapter[] = Object.values(adaptersById);

export function findAgentUiAdapter(adapterId: string | null | undefined): AgentUiAdapter | null {
  return isAdapterId(adapterId) ? adaptersById[adapterId] : null;
}

export function getAgentUiAdapter(adapterId: string | null | undefined): AgentUiAdapter {
  return findAgentUiAdapter(adapterId) ?? claudeUiAdapter;
}
