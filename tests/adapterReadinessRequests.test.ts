import assert from "node:assert/strict";
import test from "node:test";
import { clearMocks, mockIPC } from "@tauri-apps/api/mocks";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";
import { useAdapterReadiness } from "../src/hooks/useAdapterReadiness";
import type { RuntimeConfig } from "../src/types";

test("overlapping probes share work and only the latest local check updates settings", async () => {
  const dom = new JSDOM('<div id="root"></div>', { url: "http://localhost" });
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  const pending: Array<(value: unknown) => void> = [];
  mockIPC((command) => {
    assert.equal(command, "probe_agent_adapters");
    return new Promise((resolve) => pending.push(resolve));
  });
  let probe!: ReturnType<typeof useAdapterReadiness>;
  function Harness() {
    const [config, setConfig] = useState<RuntimeConfig | null>({ adapters: [] } as RuntimeConfig);
    probe = useAdapterReadiness({
      enabled: true, setConfig, researchOpen: false, settingsOpen: false, remoteGroupId: "remote",
    });
    return config?.adapters[0]?.label ?? "initial";
  }
  try {
    await act(async () => root.render(createElement(Harness)));
    await act(async () => {
      void probe.refreshAdapterReadiness();
      void probe.refreshAdapterReadiness({ groupId: "remote" });
      void probe.refreshAdapterReadiness({ force: true });
      void probe.refreshAdapterReadiness({ force: true });
    });
    assert.equal(pending.length, 3);
    await act(async () => pending[1]([{ label: "remote" }]));
    assert.equal(probe.adapterProbeLoading, true);
    assert.equal(document.body.textContent, "initial");
    await act(async () => pending[2]([{ label: "fresh" }]));
    assert.equal(probe.adapterProbeLoading, false);
    await act(async () => pending[0]([{ label: "stale" }]));
    assert.equal(document.body.textContent, "fresh");
  } finally {
    await act(async () => root.unmount());
    clearMocks();
    dom.window.close();
  }
});
