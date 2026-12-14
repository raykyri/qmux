import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement, useState } from "react";
import test from "node:test";
import {
  COMPLETION_SOUND_OPTIONS,
  DEFAULT_COMPLETION_SOUND,
} from "../src/lib/completionSounds";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../src/lib/settings";

const store = new Map<string, string>();
(globalThis as { localStorage?: unknown }).localStorage = {
  getItem: (key: string) => store.get(key) ?? null,
  setItem: (key: string, value: string) => store.set(key, value),
  removeItem: (key: string) => store.delete(key),
};

test("the shared completion sound catalog is curated and Default is the default", () => {
  assert.equal(DEFAULT_COMPLETION_SOUND, "default");
  assert.deepEqual(
    COMPLETION_SOUND_OPTIONS.map((option) => [
      option.id,
      option.label,
      option.bundledName ?? null,
      option.systemName,
      option.systemPath ?? null,
    ]),
    [
      ["none", "None", null, null, null],
      ["default", "Default", "success", null, null],
      ["confirmation", "Confirmation", "confirmation", null, null],
      ["chime", "Chime", "chime", null, null],
      ["boop", "Boop", "boop", null, null],
      [
        "messages",
        "Messages",
        null,
        null,
        "/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds/system/SentMessage.caf",
      ],
      [
        "apple-pay",
        "Apple Pay",
        null,
        null,
        "/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds/system/payment_success.aif",
      ],
      ["nokia", "Nokia", "nokia", null, null],
      ["metal-gear", "Metal Gear", "metal-gear", null, null],
      ["minecraft", "Minecraft", "minecraft", null, null],
      ["door", "Door", "door", null, null],
      ["light", "Light", "light", null, null],
      ["water", "Water", "water", null, null],
      ["warp", "Warp", "warp", null, null],
      ["switch", "Switch", "switch", null, null],
      ["digital", "Digital", "digital", null, null],
      ["power-up", "Power Up", "power-up", null, null],
      ["event", "Event", "event", null, null],
      ["drum", "Drum", "drum", null, null],
      ["quest", "Quest", "quest", null, null],
      ["impact", "Impact", "impact", null, null],
      ["pots", "Pots", "pots", null, null],
      ["bell", "Bell", "bell", null, null],
    ],
  );
});

test("completion sound settings round-trip and reject unknown ids", () => {
  store.clear();
  assert.equal(loadSettings().completionSound, "default");

  saveSettings({ ...DEFAULT_SETTINGS, completionSound: "digital" });
  assert.equal(loadSettings().completionSound, "digital");

  saveSettings({ ...DEFAULT_SETTINGS, completionSound: "none" });
  assert.equal(loadSettings().completionSound, "none");

  saveSettings({
    ...DEFAULT_SETTINGS,
    completionSound: "arbitrary-path" as unknown as typeof DEFAULT_SETTINGS.completionSound,
  });
  assert.equal(loadSettings().completionSound, "default");
});

test("changing the completion sound updates the selection and previews the new sound", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  Object.assign(globalThis, {
    window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true,
  });
  const { createRoot } = await import("react-dom/client");
  const { GeneralSettings } = await import("../src/domains/settings/components/GeneralSettings");
  const previews: string[] = [];
  function Harness() {
    const [settings, setSettings] = useState(DEFAULT_SETTINGS);
    return createElement(GeneralSettings, {
      settings, setSettings, notificationPermission: null, notificationPermissionBusy: false,
      testCompletionSound: async (sound) => { previews.push(sound); },
      enableNativeNotifications: async () => {},
      shortcutCapture: {
        showHideShortcutSetting: { captureActive: false },
        globalTaskLauncherSetting: { hotkey: null },
      } as React.ComponentProps<typeof GeneralSettings>["shortcutCapture"],
    });
  }
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(() => root.render(createElement(Harness)));
    const select = document.querySelector<HTMLSelectElement>("#settings-completion-sound")!;
    await act(() => {
      select.value = "digital";
      select.dispatchEvent(new dom.window.Event("change", { bubbles: true }));
    });
    assert.equal(select.value, "digital");
    assert.deepEqual(previews, ["digital"]);
  } finally {
    await act(() => root.unmount());
    dom.window.close();
  }
});
