import { adapterDefaults } from "./catalog";
import type { AgentUiAdapter } from ".";

export const ANTIGRAVITY_ADAPTER_ID = "antigravity";

export const antigravityUiAdapter = adapterDefaults(ANTIGRAVITY_ADAPTER_ID) satisfies AgentUiAdapter;
