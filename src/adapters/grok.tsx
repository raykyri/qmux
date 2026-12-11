import { adapterDefaults } from "./catalog";
import type { AgentUiAdapter } from ".";

export const GROK_ADAPTER_ID = "grok";

export const grokUiAdapter = adapterDefaults(GROK_ADAPTER_ID) satisfies AgentUiAdapter;
