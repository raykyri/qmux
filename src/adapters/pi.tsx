import { adapterDefaults } from "./catalog";
import type { AgentUiAdapter } from ".";

export const PI_ADAPTER_ID = "pi";

export const piUiAdapter = {
  ...adapterDefaults(PI_ADAPTER_ID),
  canFork: (agent) => Boolean(agent.transcriptPath && agent.nativeLeafId),
} satisfies AgentUiAdapter;
