import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act, createElement, useState, type ComponentProps } from "react";
import test from "node:test";
import { DEFAULT_SETTINGS } from "../src/lib/settings";

test("denied notification hint links System Settings › Notifications", async () => {
  const dom = new JSDOM("<div id='root'></div>");
  const calls: string[] = [];
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    IS_REACT_ACT_ENVIRONMENT: true,
  });
  const internals = dom.window as unknown as {
    __TAURI_INTERNALS__: { invoke: (cmd: string) => Promise<void> };
  };
  internals.__TAURI_INTERNALS__ = {
    invoke: async (cmd: string) => {
      calls.push(cmd);
    },
  };
  const { createRoot } = await import("react-dom/client");
  const { GeneralSettings } = await import("../src/domains/settings/components/GeneralSettings");
  const shortcutCapture = {
    showHideShortcutSetting: { captureActive: false },
    globalTaskLauncherSetting: { hotkey: null },
  } as ComponentProps<typeof GeneralSettings>["shortcutCapture"];

  function Harness({
    status,
  }: {
    status: "Denied" | "Authorized" | "NotDetermined";
  }) {
    const [settings, setSettings] = useState(DEFAULT_SETTINGS);
    return createElement(GeneralSettings, {
      settings,
      setSettings,
      notificationPermission: { supported: true, status },
      notificationPermissionBusy: false,
      testCompletionSound: async () => {},
      enableNativeNotifications: async () => {},
      shortcutCapture,
    });
  }

  const root = createRoot(document.getElementById("root")!);
  try {
    await act(() => root.render(createElement(Harness, { status: "Denied" })));
    const link = document.querySelector("button.settings-hint-link");
    assert.ok(link instanceof dom.window.HTMLButtonElement);
    assert.equal(link.textContent, "System Settings › Notifications");
    assert.match(
      link.parentElement?.textContent ?? "",
      /Enable notifications for qmux in System Settings › Notifications\./,
    );
    await act(() => {
      link.click();
    });
    assert.deepEqual(calls, ["open_notification_settings"]);

    calls.length = 0;
    await act(() => root.render(createElement(Harness, { status: "Authorized" })));
    assert.equal(document.querySelector("button.settings-hint-link"), null);

    await act(() => root.render(createElement(Harness, { status: "NotDetermined" })));
    assert.equal(document.querySelector("button.settings-hint-link"), null);
    const enable = [...document.querySelectorAll("button")].find(
      (button) => button.textContent === "Enable",
    );
    assert.ok(enable);
  } finally {
    await act(() => root.unmount());
    dom.window.close();
  }
});
