import { adapterDefaults } from "./catalog";
import type { AgentUiAdapter } from ".";

export const OPENCODE_ADAPTER_ID = "opencode";

export const opencodeUiAdapter = adapterDefaults(OPENCODE_ADAPTER_ID) satisfies AgentUiAdapter;
